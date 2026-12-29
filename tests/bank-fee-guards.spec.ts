/**
 * Assigning a bank credit to a student's fee: the checks, and charges taken off
 * on the way. Real database. A student's "paid" is credits less debits against
 * the admission's net fee.
 */
import { config as loadEnv } from "dotenv";
import { and, eq, like, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const { db } = await import("../src/lib/db/client");
const s = await import("../src/lib/db/schema");
const { saveStatementLines } = await import("../src/lib/finance/bank-ledger");
const { answerKey, categoriseWithLinks } = await import("../src/lib/finance/categorise-links");
const { ruleFromMetadata } = await import("../src/lib/finance/category-links");
const { lookAlikes, overpaymentPaise, SAME_PAYMENT_DAYS } = await import("../src/lib/finance/fee-guards");
const { matchManually } = await import("../src/lib/finance/reconcile");
const { recordPayment } = await import("../src/lib/enrolment/record-payment");
const { reversePayment } = await import("../src/lib/enrolment/reverse-payment");
const { createTestUsers } = await import("./helpers/fixture-users");

const MARK = "FeeGuardTest";
const FEE = 3_000_000; // ₹30,000
let userId: string;
let cleanupUsers: (() => Promise<void>) | undefined;
let centerId: string;
let bank: string;
let clearing: string;
const enrol: string[] = [];

const actor = () => ({
  id: userId, email: "t@example.com", fullName: "T", avatarUrl: null, roleId: "r", roleCode: "accounts", roleName: "Accounts",
  centerIds: [centerId], permissions: { "finance.record": "all", "payment.record": "all" } as Record<string, "all">,
});
const rule = ruleFromMetadata("Course Fees", { links: "enrolment" });
let n = 0;
const fp = () => `guard-${Date.now()}-${++n}-`.padEnd(64, "0");
async function line(amountPaise: number, over: Record<string, unknown> = {}) {
  const fingerprint = fp();
  await saveStatementLines(db, {
    accountId: bank, centerId, importedBy: null,
    lines: [{ occurredOn: "2026-11-05", particulars: `UPI-${n}-FEE`, direction: "in", amountPaise, balancePaise: null, note: null, dateGuessed: false, fingerprint, ...over }],
  });
  const [row] = await db.select().from(s.bankStatementLines).where(eq(s.bankStatementLines.fingerprint, fingerprint));
  return row;
}
const assign = (l: Awaited<ReturnType<typeof line>>[], e: string) =>
  categoriseWithLinks({
    lines: l, direction: "in", choice: "Course Fees", rule, actor: actor(),
    answers: Object.fromEntries(l.map((x) => [answerKey("enrolment", x.id), e])),
  });
const withAnswers = (l: Awaited<ReturnType<typeof line>>, e: string, extra: Record<string, string>) =>
  categoriseWithLinks({
    lines: [l], direction: "in", choice: "Course Fees", rule, actor: actor(),
    answers: { [answerKey("enrolment", l.id)]: e, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [answerKey(k as "charge", l.id), v])) },
    bankChargeCategory: "Bank Charges",
  });
const balance = async (accountId: string) =>
  Number((await db.execute<{ b: string }>(sql`select coalesce(sum(case when direction in ('in','transfer_in') then amount_paise else -amount_paise end),0) as b from finance_transactions where account_id = ${accountId}::uuid`))[0].b);
const paid = async (enrolmentId: string) =>
  Number((await db.execute<{ p: string }>(sql`select coalesce(sum(case when direction='credit' then amount_paise else -amount_paise end),0) as p from payments where enrolment_id = ${enrolmentId}::uuid`))[0].p);
const pending = async (l: { id: string }) => (await db.select().from(s.bankStatementLines).where(eq(s.bankStatementLines.id, l.id)))[0].status;

async function newStudent(tag: string, fee = FEE) {
  const [lead] = await db.insert(s.leads).values({ studentName: `${MARK} ${tag}`, primaryPhone: `+91984${String(Date.now() % 10_000_000).padStart(7, "0")}`, centerId, interestedExams: ["NID"], examYear: "2027" }).returning({ id: s.leads.id });
  const [e] = await db.insert(s.enrolments).values({ leadId: lead.id, course: "Foundation", centerId, mode: "offline", academicYear: "2026-27", totalFeePaise: fee, netFeePaise: fee, salesToAccountsAt: new Date() }).returning({ id: s.enrolments.id });
  enrol.push(e.id);
  return e.id;
}
const byHand = (enrolmentId: string, amountPaise: number, day = "2026-11-04") =>
  db.transaction((tx) => recordPayment(tx, { enrolmentId, amountPaise, method: "upi", recordedBy: userId, accountId: bank, receivedAt: new Date(`${day}T12:00:00+05:30`) }));

async function sweep() {
  const accts = await db.select({ id: s.financeAccounts.id }).from(s.financeAccounts).where(like(s.financeAccounts.name, `${MARK}%`));
  for (const a of accts) {
    await db.delete(s.bankMatches).where(eq(s.bankMatches.centerId, centerId ?? a.id));
    await db.delete(s.bankStatementLines).where(eq(s.bankStatementLines.accountId, a.id));
    await db.delete(s.financeTransactions).where(eq(s.financeTransactions.accountId, a.id));
  }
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
  await db.delete(s.financeAccounts).where(like(s.financeAccounts.name, `${MARK}%`));
  await db.delete(s.centers).where(like(s.centers.name, `${MARK}%`));
}

beforeAll(async () => {
  await sweep();
  const users = await createTestUsers(["accounts"]);
  cleanupUsers = users.cleanup;
  userId = users.ids[0];
  centerId = (await db.insert(s.centers).values({ name: `${MARK} centre`, city: "Kochi" }).returning({ id: s.centers.id }))[0].id;
  const acct = async (name: string, type: "bank" | "gateway") =>
    (await db.insert(s.financeAccounts).values({ name: `${MARK} ${name}`, centerId, type }).returning({ id: s.financeAccounts.id }))[0].id;
  bank = await acct("Bank", "bank");
  clearing = await acct("Clearing", "gateway");
});
afterAll(async () => {
  await sweep();
  await cleanupUsers?.();
});

describe("the arithmetic", () => {
  it("works out how far past the fee a credit would go", () => {
    expect(overpaymentPaise({ netFeePaise: 100, paidPaise: 60 }, 40)).toBe(0);
    expect(overpaymentPaise({ netFeePaise: 100, paidPaise: 60 }, 41)).toBe(1);
    expect(overpaymentPaise({ netFeePaise: 100, paidPaise: 150 }, 10)).toBe(60);
  });
  it("finds a payment of the same amount within the window, nearest first, and nothing else", () => {
    const p = (id: string, amountPaise: number, on: string) => ({ paymentId: id, receiptNo: 1, amountPaise, on, txnNo: 1 });
    const found = lookAlikes([p("far", 500, "2026-11-20"), p("near", 500, "2026-11-04"), p("other", 600, "2026-11-05"), p("edge", 500, "2026-11-12")], 500, "2026-11-05");
    expect(found.map((x) => x.paymentId)).toEqual(["near", "edge"]);
    expect(SAME_PAYMENT_DAYS).toBe(7);
  });
});

describe("a credit that would take the student past their fee", () => {
  it("is refused, says what is owed, records nothing and leaves the line waiting", async () => {
    const e = await newStudent("over");
    await byHand(e, 2_500_000, "2026-10-01"); // ₹25,000 of ₹30,000 already recorded
    const l = await line(600_000); // ₹6,000 > ₹5,000 still due
    const before = await balance(bank);
    const r = await assign([l], e);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/fee is ₹30,000.*₹25,000 is already recorded.*₹5,000 is still due.*₹1,000 over/);
    expect(await paid(e)).toBe(2_500_000);
    expect(await balance(bank)).toBe(before);
    expect(await pending(l)).toBe("pending");
  });

  it("accepts exactly the balance, and then refuses anything more", async () => {
    const e = await newStudent("exact");
    await byHand(e, 2_500_000, "2026-10-01");
    expect(await assign([await line(500_000)], e)).toEqual({ ok: true, done: 1 });
    expect(await paid(e)).toBe(FEE);
    const more = await assign([await line(100_000)], e);
    expect(more.ok).toBe(false);
  });

  it("counts a refunded or reversed payment as no longer paid, so the room comes back", async () => {
    const e = await newStudent("reversed");
    const first = await byHand(e, FEE, "2026-10-01");
    expect((await assign([await line(FEE)], e)).ok).toBe(false);
    await db.transaction((tx) => reversePayment(tx, { paymentId: first.paymentId, reason: "typed twice", kind: "reversal", recordedBy: userId }));
    expect(await assign([await line(FEE)], e)).toEqual({ ok: true, done: 1 });
  });

  it("adds up the lines of one batch, so two that fit alone but not together are refused whole", async () => {
    const e = await newStudent("batch");
    const a = await line(2_000_000, { particulars: "UPI-BATCH-A" });
    const b = await line(2_000_000, { particulars: "UPI-BATCH-B" });
    const r = await assign([a, b], e);
    expect(r.ok).toBe(false);
    expect(await paid(e)).toBe(0);
    expect(await pending(a)).toBe("pending");
    expect(await pending(b)).toBe("pending");
  });
});

describe("a credit that looks like a payment already typed in", () => {
  it("is refused, points to Reconciliation, and says how to override", async () => {
    const e = await newStudent("dup");
    await byHand(e, 1_000_000, "2026-11-04");
    const l = await line(1_000_000); // bank line dated 5 Nov, amount equal, no pairing yet
    const r = await assign([l], e);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/already has a payment of ₹10,000 on 2026-11-04 \(receipt #\d+.*\) that no bank line is paired with.*Reconciliation.*separate payment/);
    expect(await paid(e)).toBe(1_000_000);
    expect(await pending(l)).toBe("pending");
  });

  it("is allowed when the person says it is a separate payment", async () => {
    const e = await newStudent("dup-ok");
    await byHand(e, 1_000_000, "2026-11-04");
    const l = await line(1_000_000);
    const r = await categoriseWithLinks({
      lines: [l], direction: "in", choice: "Course Fees", rule, actor: actor(),
      answers: { [answerKey("enrolment", l.id)]: e, [answerKey("separate", l.id)]: "on" },
    });
    expect(r).toEqual({ ok: true, done: 1 });
    expect(await paid(e)).toBe(2_000_000);
  });

  it("is not raised once the earlier payment is paired with its own bank line", async () => {
    const e = await newStudent("dup-paired");
    const first = await byHand(e, 1_000_000, "2026-11-04");
    const firstLine = await line(1_000_000, { particulars: "UPI-FIRST" });
    expect(await matchManually(db, { bankLineId: firstLine.id, transactionId: first.financeTransactionId!, userId })).toEqual({ ok: true });
    expect(await assign([await line(1_000_000, { particulars: "UPI-SECOND" })], e)).toEqual({ ok: true, done: 1 });
  });

  it("is not raised for a different amount, a date weeks apart, or a payment that was reversed", async () => {
    const e = await newStudent("dup-not");
    await byHand(e, 1_000_000, "2026-11-04");
    expect((await assign([await line(900_000, { particulars: "UPI-DIFF" })], e)).ok).toBe(true);
    const far = await newStudent("dup-far");
    await byHand(far, 1_000_000, "2026-09-01");
    expect((await assign([await line(1_000_000, { particulars: "UPI-FAR" })], far)).ok).toBe(true);
    const undone = await newStudent("dup-undone");
    const p = await byHand(undone, 1_000_000, "2026-11-04");
    await db.transaction((tx) => reversePayment(tx, { paymentId: p.paymentId, reason: "typed twice", kind: "reversal", recordedBy: userId }));
    expect((await assign([await line(1_000_000, { particulars: "UPI-UNDONE" })], undone)).ok).toBe(true);
  });
});

describe("charges taken off a credit on the way to the bank", () => {
  it("credits the student with what THEY paid, banks only what arrived, and records the charge as an expense", async () => {
    const e = await newStudent("charge");
    const l = await line(1_995_000, { particulars: "NEFT-FEE-NET" }); // ₹19,950 arrived; ₹50 was taken off
    const bankBefore = await balance(bank);
    const r = await withAnswers(l, e, { charge: "50", gateway: clearing });
    expect(r).toEqual({ ok: true, done: 1 });

    // The student's ledger matches what they paid, so nothing shows as owing for the ₹50.
    expect(await paid(e)).toBe(2_000_000);
    // The bank got exactly what the statement says; the clearing account nets to nothing.
    expect(await balance(bank)).toBe(bankBefore + 1_995_000);
    expect(await balance(clearing)).toBe(0);
    // The charge is an expense, in its own category.
    const charge = await db.select().from(s.financeTransactions).where(and(eq(s.financeTransactions.accountId, clearing), eq(s.financeTransactions.direction, "out"), eq(s.financeTransactions.category, "Bank Charges")));
    expect(charge.map((c) => c.amountPaise)).toEqual([5_000]);
    // The statement line is paired with the one entry the bank shows.
    const [match] = await db.select().from(s.bankMatches).where(and(eq(s.bankMatches.bankLineId, l.id), eq(s.bankMatches.active, true)));
    expect(match.method).toBe("categorised");
    expect(match.note).toMatch(/net of ₹50 charges/);
  });

  it("still refuses when the gross (arrived plus charges) is more than the fee", async () => {
    const e = await newStudent("charge-over");
    await byHand(e, 2_990_000, "2026-10-01"); // ₹100 due
    const l = await line(9_800, { particulars: "NEFT-OVER" }); // ₹98 + ₹5 charge = ₹103 > ₹100
    const r = await withAnswers(l, e, { charge: "5", gateway: clearing });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/₹3 over/);
    expect(await pending(l)).toBe("pending");
  });

  it("needs a clearing account and a student, and says so", async () => {
    const e = await newStudent("charge-missing");
    const l = await line(100_000, { particulars: "NEFT-MISSING" });
    const noAccount = await withAnswers(l, e, { charge: "5" });
    expect(noAccount.ok).toBe(false);
    if (!noAccount.ok) expect(noAccount.error).toMatch(/Choose the clearing account/);
    const notABank = await withAnswers(l, e, { charge: "5", gateway: bank });
    expect(notABank.ok).toBe(false);
    if (!notABank.ok) expect(notABank.error).toMatch(/gateway account/);
    expect(await pending(l)).toBe("pending");
  });

  it("changes nothing when no charge is entered: the plain path is untouched", async () => {
    const e = await newStudent("no-charge");
    expect(await assign([await line(200_000, { particulars: "UPI-PLAIN" })], e)).toEqual({ ok: true, done: 1 });
    expect(await paid(e)).toBe(200_000);
  });
});
