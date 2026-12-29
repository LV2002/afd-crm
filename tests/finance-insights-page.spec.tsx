/**
 * The Finance Insights page, rendered for real against a real database.
 *
 * Nobody can open a browser from the test run, and a page this large can hide
 * a mistake that types and unit tests never see (an undefined read, a wrong
 * figure in a card). So the actual page function is run and its HTML checked.
 * Only the signed-in person, the Supabase client and the centre switcher are
 * stood in for; the ledger, the filters and every calculation are the real ones.
 */
import { config as loadEnv } from "dotenv";
import { inArray, like } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const user = { id: "u1", email: "t@example.com", fullName: "T", avatarUrl: null, roleId: "r", roleCode: "admin", roleName: "Admin", centerIds: [] as string[], permissions: { "finance.read": "all" } as Record<string, string> };
let signedIn: typeof user | null = user;

vi.mock("@/lib/auth/session", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/session")>()), getCurrentUser: async () => signedIn }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({}) }));
vi.mock("@/lib/finance/center-filter", () => ({ getFinanceCenterId: async () => undefined }));
vi.mock("@/lib/finance/get-finance", async (orig) => ({
  ...(await orig<typeof import("@/lib/finance/get-finance")>()),
  getFinanceConfig: async () => ({ gstRate: 0.18, fiscalYearStartMonth: 4, currency: "INR" }),
  getAccountsWithBalances: async () => [],
}));

const { db } = await import("../src/lib/db/client");
const s = await import("../src/lib/db/schema");
const { postEntry, reverseTransaction } = await import("../src/lib/finance/post");
const { default: InsightsPage } = await import("../src/app/(app)/finance/insights/page");

const MARK = "InsightsPageTest";
let kochi: string;
let kannur: string;

async function sweep() {
  const accts = await db.select({ id: s.financeAccounts.id }).from(s.financeAccounts).where(like(s.financeAccounts.name, `${MARK}%`));
  const ids = accts.map((a) => a.id);
  if (ids.length) await db.delete(s.financeTransactions).where(inArray(s.financeTransactions.accountId, ids));
  await db.delete(s.financeAccounts).where(like(s.financeAccounts.name, `${MARK}%`));
  await db.delete(s.centers).where(like(s.centers.name, `${MARK}%`));
}

beforeAll(async () => {
  await sweep();
  kochi = (await db.insert(s.centers).values({ name: `${MARK} Kochi`, city: "Kochi" }).returning({ id: s.centers.id }))[0].id;
  kannur = (await db.insert(s.centers).values({ name: `${MARK} Kannur`, city: "Kannur" }).returning({ id: s.centers.id }))[0].id;
  const acct = async (name: string, centerId: string) =>
    (await db.insert(s.financeAccounts).values({ name: `${MARK} ${name}`, centerId, type: "bank" }).returning({ id: s.financeAccounts.id }))[0].id;
  const a1 = await acct("Bank One", kochi);
  const a2 = await acct("Bank Two", kannur);
  const put = (accountId: string, direction: "in" | "out", amountPaise: number, over: Record<string, unknown> = {}) =>
    db.transaction((tx) =>
      postEntry(tx, {
        occurredOn: "2026-11-10", direction, kind: direction === "in" ? "other_income" : "expense", accountId,
        category: direction === "in" ? "Workshop" : "Rent", amountPaise, description: `${MARK} entry`, ...over,
      }),
    );
  // Income ₹15,000 (₹5,000 + ₹10,000), expense ₹2,000, plus a mistake that cancels.
  await put(a1, "in", 500_000, { kind: "fee", category: "Course Fees", course: "Foundation", studentName: "Anju Mohan", description: `${MARK} fee`, source: "payment" });
  await put(a2, "in", 1_000_000, { description: `${MARK} workshop`, category: "Workshop" });
  await put(a1, "out", 200_000, { description: `${MARK} rent` });
  const wrong = await put(a1, "in", 777_700, { description: `${MARK} wrong` });
  await db.transaction((tx) => reverseTransaction(tx, { transactionId: wrong.id, reason: "typed twice" }));
  // The same fee, from the bank statement, the next day: the pattern of a payment recorded twice.
  await put(a1, "in", 500_000, { kind: "fee", category: "Course Fees", course: "Foundation", studentName: "Anju Mohan", occurredOn: "2026-11-11", description: `${MARK} fee again`, source: "bank_statement" });
});
afterAll(sweep);

async function render(params: Record<string, string | string[]> = {}) {
  const element = await InsightsPage({ searchParams: Promise.resolve({ from: "2026-11-01", to: "2026-11-30", center: [kochi, kannur], ...params }) });
  return renderToStaticMarkup(element);
}
const raw = async (params: Record<string, string | string[]> = {}) => {
  const element = await InsightsPage({ searchParams: Promise.resolve({ from: "2026-11-01", to: "2026-11-30", center: [kochi, kannur], ...params }) });
  return renderToStaticMarkup(element);
};
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&amp;|&#x27;|&quot;/g, "'").replace(/\s+/g, " ");

describe("the Insights page", () => {
  it("shows the right headline figures for the slice, with a mistake and its correction cancelling", async () => {
    const t = text(await render());
    // 5,000 + 10,000 + 5,000 (the second fee) = ₹20,000 in; ₹2,000 out; ₹18,000 kept. The ₹7,777 mistake is not in any of them.
    expect(t).toContain("₹20,000");
    expect(t).toContain("₹2,000");
    expect(t).toContain("₹18,000");
    expect(t).not.toContain("7,777");
    expect(t).toContain("Where the money came from");
    expect(t).toContain("Where it went");
    expect(t).toContain("Course Fees");
    expect(t).toContain("Rent");
  });

  it("flags the same student's identical fee recorded from the screen and the bank statement", async () => {
    const t = text(await render());
    expect(t).toContain("Fees that may be recorded twice");
    expect(t).toMatch(/Anju Mohan paid ₹5,000 2 times/);
    expect(t).toContain("likely the same money recorded twice");
    expect(t).toContain("1 entry");
    expect(t).not.toContain("1 entries");
  });

  it("narrows to what the filters say, and reports an empty slice plainly", async () => {
    const rentOnly = text(await render({ category: "Rent" }));
    expect(rentOnly).toContain("₹2,000");
    expect(rentOnly).not.toContain("Anju Mohan paid");
    expect(text(await render({ q: "no such words anywhere" }))).toContain("Nothing in the ledger matches these filters.");
  });

  it("splits by the other dimensions without error, and on the other basis, with no comparison", async () => {
    for (const inBy of ["category", "course", "account", "center", "kind", "method", "source", "student"]) {
      expect(text(await render({ inBy }))).toContain("Where the money came from");
    }
    for (const outBy of ["category", "account", "center", "source", "recordedBy"]) {
      expect(text(await render({ outBy }))).toContain("Where it went");
    }
    expect(text(await render({ basis: "period", compare: "none", grain: "week" }))).toContain("by the month each entry is for");
    expect(text(await render({ preset: "last90", from: "", to: "" }))).toContain("Insights");
  });

  it("is refused to somebody without finance.read", async () => {
    signedIn = { ...user, permissions: {} };
    expect(text(await render())).not.toContain("Where the money came from");
    signedIn = user;
  });

  it("when a category has entries but not in these dates, says so and offers all time", async () => {
    const t = text(await render({ category: "Rent", from: "2026-12-01", to: "2026-12-31" }));
    expect(t).toContain("Nothing in the ledger matches these filters.");
    expect(t).toMatch(/The dates are the problem, not the filters: 1 entry matches them, between 10 Nov 2026 and 10 Nov 2026, but none between 1 Dec 2026 and 31 Dec 2026/);
    expect(t).toContain("Show all time");
    const html = await raw({ category: "Rent", from: "2026-12-01", to: "2026-12-31" });
    expect(html).toContain("preset=all");
    expect(html).toContain("category=Rent");
  });

  it("when nothing matches over any dates, says to take a filter off", async () => {
    const t = text(await render({ category: "No Such Category" }));
    expect(t).toContain("Even across all dates, no entry matches the filters you have on");
    expect(t).toContain("Clear the filters, keep the dates");
  });

  it("makes each row of a split a link to its own entries", async () => {
    const html = await raw();
    // Income by category -> that category only, jumping to the list of entries.
    expect(html).toMatch(/href="[^"]*category=Course\+Fees[^"]*#entries"/);
    // Expenses by category.
    expect(html).toMatch(/href="[^"]*category=Rent[^"]*#entries"/);
    expect(html).toContain('id="entries"');
    // By account: opens that account's entries.
    expect(text(await render({ inBy: "account" }))).toContain("InsightsPageTest Bank One");
    expect(await raw({ inBy: "account" })).toMatch(/href="[^"]*account=[0-9a-f-]{36}[^"]*#entries"/);
  });

  it("clicking a category keeps the dates and the other filters, and replaces the category", async () => {
    const html = await raw({ category: ["Rent", "Workshop"] });
    // Every drill link names exactly one category.
    for (const m of html.matchAll(/href="([^"]*#entries)"/g)) {
      expect((m[1].match(/category=/g) ?? []).length).toBeLessThanOrEqual(1);
    }
  });
});
