/**
 * The ledger as Finance Insights reads it, against a real database.
 */
import { config as loadEnv } from "dotenv";
import { inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const { db } = await import("../src/lib/db/client");
const s = await import("../src/lib/db/schema");
const { postEntry, postTransfer, reverseTransaction } = await import("../src/lib/finance/post");
const { getFacts, getFilterOptions } = await import("../src/lib/finance/insights-query");
const { parseInsightsFilter } = await import("../src/lib/finance/insights-filter");

const MARK = "InsightsTest";
let c1: string;
let c2: string;
let bankA: string;
let cashA: string;
let bankB: string;

const base = (over: Record<string, string | string[]> = {}) =>
  parseInsightsFilter({ from: "2026-11-01", to: "2026-11-30", ...over }, "2026-12-29", 4);

async function sweep() {
  const accts = await db.select({ id: s.financeAccounts.id }).from(s.financeAccounts).where(like(s.financeAccounts.name, `${MARK}%`));
  const ids = accts.map((a) => a.id);
  if (ids.length) {
    const t = await db.select({ id: s.financeTransactions.id }).from(s.financeTransactions).where(inArray(s.financeTransactions.accountId, ids));
    const tids = t.map((x) => x.id);
    if (tids.length) await db.delete(s.bankMatches).where(inArray(s.bankMatches.transactionId, tids));
    await db.delete(s.financeTransactions).where(inArray(s.financeTransactions.accountId, ids));
  }
  await db.delete(s.financeAccounts).where(like(s.financeAccounts.name, `${MARK}%`));
  await db.delete(s.centers).where(like(s.centers.name, `${MARK}%`));
}

beforeAll(async () => {
  await sweep();
  c1 = (await db.insert(s.centers).values({ name: `${MARK} Kochi`, city: "Kochi" }).returning({ id: s.centers.id }))[0].id;
  c2 = (await db.insert(s.centers).values({ name: `${MARK} Kannur`, city: "Kannur" }).returning({ id: s.centers.id }))[0].id;
  const acct = async (name: string, type: "bank" | "cash", centerId: string) =>
    (await db.insert(s.financeAccounts).values({ name: `${MARK} ${name}`, centerId, type }).returning({ id: s.financeAccounts.id }))[0].id;
  bankA = await acct("Bank A", "bank", c1);
  cashA = await acct("Cash A", "cash", c1);
  bankB = await acct("Bank B", "bank", c2);

  const put = (accountId: string, direction: "in" | "out", amountPaise: number, over: Record<string, unknown> = {}) =>
    db.transaction((tx) =>
      postEntry(tx, {
        occurredOn: "2026-11-10", direction, kind: direction === "in" ? "other_income" : "expense", accountId,
        category: direction === "in" ? "Workshop" : "Rent", amountPaise, description: `${MARK} entry`, ...over,
      }),
    );
  await put(bankA, "in", 500_000, { kind: "fee", category: "Course Fees", course: "Foundation", description: `${MARK} fee anju`, studentName: "Anju" });
  await put(bankA, "out", 200_000, { description: `${MARK} rent` });
  await put(cashA, "in", 100_000, { description: `${MARK} workshop cash`, source: "history" });
  await put(bankB, "in", 900_000, { description: `${MARK} kannur fee`, kind: "fee", category: "Course Fees" });
  await put(bankA, "in", 70_000, { occurredOn: "2026-12-02", period: "2026-11", description: `${MARK} for november` });
  await put(bankA, "in", 40_000, { occurredOn: "2026-10-31", description: `${MARK} too early` });
  // A transfer between our own accounts: never income or expense.
  await db.transaction((tx) => postTransfer(tx, { occurredOn: "2026-11-11", fromAccountId: bankA, toAccountId: cashA, amountPaise: 123_456, description: `${MARK} move` }));
  // A mistake and its correction.
  const wrong = await put(bankA, "in", 88_000, { description: `${MARK} wrong` });
  await db.transaction((tx) => reverseTransaction(tx, { transactionId: wrong.id, reason: "typed twice" }));
});
afterAll(sweep);

// By account, not description: the ledger writes its own description on a reversal row.
const mine = (facts: Awaited<ReturnType<typeof getFacts>>["facts"]) => facts.filter((f) => f.accountName.startsWith(MARK));

describe("what Insights reads from the ledger", () => {
  it("reads in and out entries for the dates, never a transfer", async () => {
    const { facts } = await getFacts(base(), { centerIds: null });
    const rows = mine(facts);
    expect(rows.some((r) => r.description.endsWith("move"))).toBe(false);
    expect(rows.filter((r) => !r.isReversal).map((r) => r.description.replace(`${MARK} `, "")).sort()).toEqual(
      ["fee anju", "kannur fee", "rent", "workshop cash", "wrong"].sort(),
    );
    expect(rows.filter((r) => r.isReversal)).toHaveLength(1);
    // The dates are inclusive and the early / late entries are outside them.
    expect(rows.some((r) => r.description.endsWith("too early") || r.description.endsWith("for november"))).toBe(false);
  });

  it("marks a mistake and its correction, and signs the correction negative", async () => {
    const rows = mine((await getFacts(base(), { centerIds: null })).facts);
    const original = rows.find((r) => r.description.endsWith("wrong"))!;
    const reversal = rows.find((r) => r.isReversal)!;
    expect(original).toMatchObject({ wasReversed: true, amountPaise: 88_000 });
    expect(reversal).toMatchObject({ isReversal: true, amountPaise: -88_000 });
  });

  it("attaches names, the fee's course, how it was entered, and whether a bank entry is confirmed", async () => {
    const rows = mine((await getFacts(base(), { centerIds: null })).facts);
    const fee = rows.find((r) => r.description.endsWith("fee anju"))!;
    expect(fee).toMatchObject({ accountName: `${MARK} Bank A`, centerName: `${MARK} Kochi`, course: "Foundation", studentName: "Anju", accountType: "bank", bankMatched: false, source: null });
    expect(rows.find((r) => r.description.endsWith("workshop cash"))).toMatchObject({ bankMatched: null, source: "history" });
  });

  it("limits to the centres a person may see, then to the chosen centre", async () => {
    const kochiOnly = mine((await getFacts(base(), { centerIds: [c1] })).facts);
    expect(kochiOnly.some((r) => r.description.endsWith("kannur fee"))).toBe(false);
    expect(kochiOnly.length).toBeGreaterThan(0);
    expect(mine((await getFacts(base(), { centerIds: [] })).facts)).toEqual([]);
    const chosen = mine((await getFacts(base(), { centerIds: null, centerId: c2 })).facts);
    expect(chosen.map((r) => r.description)).toEqual([`${MARK} kannur fee`]);
    // A filter cannot reach past what the person may see.
    expect(mine((await getFacts(base({ center: c2 }), { centerIds: [c1] })).facts)).toEqual([]);
  });

  it("filters by account, category, kind, course, how it was entered, amount and words", async () => {
    const scope = { centerIds: null };
    const names = async (over: Record<string, string | string[]>) =>
      mine((await getFacts(base(over), scope)).facts).filter((r) => !r.isReversal && !r.wasReversed).map((r) => r.description.replace(`${MARK} `, "")).sort();
    expect(await names({ account: cashA })).toEqual(["workshop cash"]);
    expect(await names({ category: "Rent" })).toEqual(["rent"]);
    expect(await names({ kind: "fee" })).toEqual(["fee anju", "kannur fee"]);
    expect(await names({ course: "Foundation" })).toEqual(["fee anju"]);
    expect(await names({ source: "history" })).toEqual(["workshop cash"]);
    expect(await names({ source: "manual", account: bankB })).toEqual(["kannur fee"]);
    expect(await names({ min: "5000", max: "5000" })).toEqual(["fee anju"]);
    expect(await names({ q: "KANNUR" })).toEqual(["kannur fee"]);
    expect(await names({ q: "anju" })).toEqual(["fee anju"]);
  });

  it("on the 'month it is for' basis, counts an entry in the month it names", async () => {
    const f = base({ basis: "period" });
    const rows = mine((await getFacts(f, { centerIds: null })).facts);
    const nov = rows.find((r) => r.description.endsWith("for november"))!;
    expect(nov).toMatchObject({ date: "2026-12-02", month: "2026-11" });
    // The one that moved on 31 October is for October, so it is out of a November view on either basis.
    expect(rows.some((r) => r.description.endsWith("too early"))).toBe(false);
  });

  it("offers only values that occur, within what the person may see", async () => {
    const all = await getFilterOptions({ centerIds: null });
    expect(all.categories).toEqual(expect.arrayContaining(["Course Fees", "Rent", "Workshop"]));
    expect(all.accounts.map((a) => a.name)).toEqual(expect.arrayContaining([`${MARK} Bank A`, `${MARK} Bank B`]));
    const kochi = await getFilterOptions({ centerIds: [c1] });
    expect(kochi.accounts.map((a) => a.name)).not.toContain(`${MARK} Bank B`);
    expect(kochi.centers.map((c) => c.id)).toEqual([c1]);
    expect((await getFilterOptions({ centerIds: [] })).centers).toEqual([]);
  });
});
