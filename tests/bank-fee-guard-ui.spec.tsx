/**
 * The bank screen's new controls, and the student search that feeds them.
 * Real database for the search; the component is rendered as it first appears.
 */
import { config as loadEnv } from "dotenv";
import { eq, like } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const user = { id: "u1", email: "t@example.com", fullName: "T", avatarUrl: null, roleId: "r", roleCode: "accounts", roleName: "Accounts", centerIds: [] as string[], permissions: { "finance.record": "all", "payment.record": "all" } as Record<string, string> };
vi.mock("@/lib/auth/session", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/session")>()), getCurrentUser: async () => user }));

const { db } = await import("../src/lib/db/client");
const s = await import("../src/lib/db/schema");
const { searchEnrolments } = await import("../src/app/(app)/finance/bank/payee-actions");
const { LineDetails } = await import("../src/app/(app)/finance/bank/line-details");
const { recordPayment } = await import("../src/lib/enrolment/record-payment");

const MARK = "FeeGuardUiTest";
let centerId: string;
let enrolmentId: string;

async function sweep() {
  const ls = await db.select({ id: s.leads.id }).from(s.leads).where(like(s.leads.studentName, `${MARK}%`));
  for (const l of ls) {
    const es = await db.select({ id: s.enrolments.id }).from(s.enrolments).where(eq(s.enrolments.leadId, l.id));
    for (const e of es) {
      const ps = await db.select({ id: s.payments.id }).from(s.payments).where(eq(s.payments.enrolmentId, e.id));
      for (const p of ps) await db.delete(s.receipts).where(eq(s.receipts.paymentId, p.id));
      await db.delete(s.payments).where(eq(s.payments.enrolmentId, e.id));
    }
    await db.delete(s.enrolments).where(eq(s.enrolments.leadId, l.id));
  }
  await db.delete(s.students).where(like(s.students.fullName, `${MARK}%`));
  await db.delete(s.leads).where(like(s.leads.studentName, `${MARK}%`));
  await db.delete(s.centers).where(like(s.centers.name, `${MARK}%`));
}

beforeAll(async () => {
  await sweep();
  centerId = (await db.insert(s.centers).values({ name: `${MARK} centre`, city: "Kochi" }).returning({ id: s.centers.id }))[0].id;
  const [lead] = await db.insert(s.leads).values({ studentName: `${MARK} Anju`, primaryPhone: "+919847770001", centerId, interestedExams: ["NID"], examYear: "2027" }).returning({ id: s.leads.id });
  enrolmentId = (await db.insert(s.enrolments).values({ leadId: lead.id, course: "Foundation", centerId, mode: "offline", academicYear: "2026-27", totalFeePaise: 3_000_000, netFeePaise: 3_000_000, salesToAccountsAt: new Date() }).returning({ id: s.enrolments.id }))[0].id;
  await db.transaction((tx) => recordPayment(tx, { enrolmentId, amountPaise: 1_200_000, method: "upi", recordedBy: null }));
});
afterAll(sweep);

describe("the student search on the bank screen", () => {
  it("shows what the student has paid and what is still due, so a too-large credit can be seen coming", async () => {
    const [found] = await searchEnrolments(`${MARK} Anju`);
    expect(found.detail).toMatch(/fee ₹30,000 · paid ₹12,000 · due ₹18,000/);
    expect(found.duePaise).toBe(1_800_000);
  });
});

const line = { id: "L1", accountId: "a", occurredOn: "2026-11-05", particulars: "UPI-FEE", note: null, direction: "in", amountPaise: 500_000, dateGuessed: false } as never;
const html = (link: "enrolment" | "refund" | "student" | null, direction: "in" | "out" = "in") =>
  renderToStaticMarkup(
    <LineDetails
      line={{ ...(line as object), direction } as never}
      rule={link ? { label: "x", link, asksPeriod: false } : null}
      pickerKind={link === "enrolment" || link === "refund" ? "enrolment" : null}
      gateways={[{ id: "g1", name: "Clearing" }]}
    />,
  );

describe("the controls on a fee credit", () => {
  it("offers bank charges and the separate-payment confirmation for a fee credit", () => {
    const h = html("enrolment");
    expect(h).toContain('name="charge:L1"');
    expect(h).toContain('name="separate:L1"');
    expect(h).toContain("Split between several students");
    // The clearing account only appears once a charge is entered.
    expect(h).not.toContain('name="gateway:L1"');
  });
  it("offers neither for a refund, a money-out line, or any other category", () => {
    for (const h of [html("refund"), html("enrolment", "out"), html("student"), html(null)]) {
      expect(h).not.toContain('name="charge:L1"');
      expect(h).not.toContain('name="separate:L1"');
    }
  });
});
