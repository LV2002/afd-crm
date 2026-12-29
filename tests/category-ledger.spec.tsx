/**
 * The Category ledger: a category's statement with a running total, and the
 * list of categories to switch between. Real database; only the signed-in
 * person and the Supabase reads (which need a live project) are stood in for.
 */
import { config as loadEnv } from "dotenv";
import { inArray, like, sql } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const user = { id: "u1", email: "t@example.com", fullName: "T", avatarUrl: null, roleId: "r", roleCode: "admin", roleName: "Admin", centerIds: [] as string[], permissions: { "finance.read": "all" } as Record<string, string> };
vi.mock("@/lib/auth/session", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/session")>()), getCurrentUser: async () => user }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({}) }));

let centerIds: string[] = [];
vi.mock("@/lib/finance/center-filter", () => ({ getFinanceCenterId: async () => undefined }));
vi.mock("@/lib/finance/get-finance", async (orig) => {
  const actual = await orig<typeof import("@/lib/finance/get-finance")>();
  const { db } = await import("../src/lib/db/client");
  return {
    ...actual,
    getFinanceConfig: async () => ({ gstRate: 0.18, fiscalYearStartMonth: 4, currency: "INR" }),
    getAccountsWithBalances: async () => [],
    enrolmentIdsForPayments: async () => new Map(),
    // Stands in for the Supabase read: the same rows, the same filters, straight from the ledger.
    getLedgerEntries: async (_s: unknown, f: { category?: string; from?: string; to?: string }) => {
      const rows = await db.execute(sql`
        select id, txn_no, occurred_on::text as occurred_on, direction::text as direction, kind::text as kind, account_id, center_id,
               category, amount_paise, description, reference, student_name, course, payment_id, transfer_group_id,
               reverses_transaction_id, created_at::text as created_at
        from finance_transactions t
        where t.center_id in (${sql.join(centerIds.map((c) => sql`${c}::uuid`), sql`, `)})
          ${f.category ? sql`and t.category = ${f.category}` : sql``}
          ${f.from ? sql`and t.occurred_on >= ${f.from}::date` : sql``}
          ${f.to ? sql`and t.occurred_on <= ${f.to}::date` : sql``}
        order by t.occurred_on, t.created_at, t.txn_no`);
      return [...rows].map((r) => ({ ...r, txn_no: Number(r.txn_no), amount_paise: Number(r.amount_paise) }));
    },
  };
});

const { db } = await import("../src/lib/db/client");
const s = await import("../src/lib/db/schema");
const { postEntry, postTransfer, reverseTransaction } = await import("../src/lib/finance/post");
const { categoryStatement, getCategoryTotals } = await import("../src/lib/finance/category-ledger");
const { default: CategoryLedgerPage } = await import("../src/app/(app)/finance/categories/page");

const MARK = "CategoryLedgerTest";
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
  centerIds = [kochi, kannur];
  const acct = async (name: string, centerId: string) =>
    (await db.insert(s.financeAccounts).values({ name: `${MARK} ${name}`, centerId, type: "bank" }).returning({ id: s.financeAccounts.id }))[0].id;
  const a1 = await acct("Bank One", kochi);
  const a2 = await acct("Bank Two", kannur);
  const put = (accountId: string, direction: "in" | "out", amountPaise: number, occurredOn: string, category: string, description: string) =>
    db.transaction((tx) => postEntry(tx, { occurredOn, direction, kind: direction === "in" ? "other_income" : "expense", accountId, category, amountPaise, description }));
  // Rent: three entries over two months, one entered wrongly and reversed.
  await put(a1, "out", 4_000_000, "2026-10-03", "CLRent", `${MARK} rent october`);
  await put(a1, "out", 4_000_000, "2026-11-03", "CLRent", `${MARK} rent november`);
  const wrong = await put(a2, "out", 999_900, "2026-11-04", "CLRent", `${MARK} rent wrong`);
  await db.transaction((tx) => reverseTransaction(tx, { transactionId: wrong.id, reason: "typed twice" }));
  await put(a2, "out", 150_000, "2026-11-20", "CLPower", `${MARK} electricity`);
  // Income in a category that shares its name with an expense one.
  await put(a1, "in", 700_000, "2026-11-12", "CLRent", `${MARK} sublet income`);
  await put(a1, "in", 2_500_000, "2026-11-15", "CLWorkshop", `${MARK} workshop`);
  await db.transaction((tx) => postTransfer(tx, { occurredOn: "2026-11-16", fromAccountId: a1, toAccountId: a2, amountPaise: 123_000, description: `${MARK} move` }));
});
afterAll(sweep);

describe("a category's statement", () => {
  const row = (id: string, on: string, amount: number, over: Record<string, unknown> = {}) =>
    ({ id, txn_no: Number(id.replace(/\D/g, "")), occurred_on: on, direction: "out", kind: "expense", account_id: "a", center_id: "c", category: "Rent", amount_paise: amount, description: id, reference: null, student_name: null, course: null, payment_id: null, transfer_group_id: null, reverses_transaction_id: null, created_at: `${on}T00:00:00Z`, ...over }) as never;

  it("puts entries oldest first with a running total, whatever order they arrive in", () => {
    const st = categoryStatement([row("e3", "2026-11-03", 300), row("e1", "2026-09-01", 100), row("e2", "2026-10-02", 200)]);
    expect(st.rows.map((r) => [r.entry.id, r.runningPaise])).toEqual([["e1", 100], ["e2", 300], ["e3", 600]]);
    expect(st).toMatchObject({ totalPaise: 600, count: 3, avgPaise: 200, first: "2026-09-01", last: "2026-11-03" });
    expect(st.largest?.amount_paise).toBe(300);
    expect(st.byMonth.map((m) => [m.month, m.totalPaise])).toEqual([["2026-09", 100], ["2026-10", 200], ["2026-11", 300]]);
  });

  it("lets a reversal take the running total back, and leaves the pair out of the count and the average", () => {
    const st = categoryStatement([row("e1", "2026-11-01", 500), row("e2", "2026-11-02", 900), row("e3", "2026-11-03", -900, { reverses_transaction_id: "e2" })]);
    expect(st.rows.map((r) => r.runningPaise)).toEqual([500, 1400, 500]);
    expect(st.rows.map((r) => [r.reversed, r.isReversal])).toEqual([[false, false], [true, false], [false, true]]);
    expect(st).toMatchObject({ totalPaise: 500, count: 1, avgPaise: 500 });
    expect(st.largest?.amount_paise).toBe(500);
  });

  it("is empty and harmless with no entries", () => {
    expect(categoryStatement([])).toMatchObject({ rows: [], totalPaise: 0, count: 0, avgPaise: 0, largest: null, first: null, last: null, byMonth: [] });
  });
});

describe("the list of categories", () => {
  const mine = async (scope: { centerIds: string[] | null; centerId?: string }, range = { from: "2026-01-01", to: "2026-12-31" }) =>
    (await getCategoryTotals(range, scope)).filter((t) => t.category.startsWith("CL"));

  it("totals each category per side, signed, never counting a transfer, biggest first", async () => {
    const t = await mine({ centerIds: null });
    const get = (dir: string, cat: string) => t.find((x) => x.direction === dir && x.category === cat);
    // 40,000 + 40,000 + (9,999 - 9,999 reversed) = 80,000, and only the three live entries count.
    expect(get("out", "CLRent")).toMatchObject({ totalPaise: 8_000_000, count: 2 });
    expect(get("in", "CLRent")).toMatchObject({ totalPaise: 700_000, count: 1 });
    expect(get("in", "CLWorkshop")).toMatchObject({ totalPaise: 2_500_000, count: 1 });
    expect(t.some((x) => x.category.includes("Transfer"))).toBe(false);
    const amounts = t.map((x) => x.totalPaise);
    expect(amounts).toEqual([...amounts].sort((a, b) => b - a));
  });

  it("honours the dates and the centres a person may see", async () => {
    const nov = await mine({ centerIds: null }, { from: "2026-11-01", to: "2026-11-30" });
    expect(nov.find((x) => x.direction === "out" && x.category === "CLRent")?.totalPaise).toBe(4_000_000);
    expect((await mine({ centerIds: [kochi] })).some((x) => x.category === "CLPower")).toBe(false);
    expect(await mine({ centerIds: [] })).toEqual([]);
    expect((await mine({ centerIds: null, centerId: kannur })).map((x) => x.category).sort()).toEqual(["CLPower", "CLRent"]);
  });
});

const render = async (params: Record<string, string> = {}) =>
  renderToStaticMarkup(await CategoryLedgerPage({ searchParams: Promise.resolve(params) }));
const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/&amp;|&#x27;|&quot;/g, "'").replace(/\s+/g, " ");

describe("the Category ledger page", () => {
  it("lists categories with their totals and opens the biggest expense by default", async () => {
    const t = text(await render());
    expect(t).toContain("Expenses");
    expect(t).toContain("Income");
    expect(t).toContain("CLRent");
    expect(t).toContain("CLWorkshop");
  });

  it("shows one category's entries oldest first with a running total, and the reversed one struck through", async () => {
    const html = await render({ cat: "CLRent", dir: "out" });
    const t = text(html);
    expect(t).toContain("CategoryLedgerTest rent october");
    expect(t).toContain("CategoryLedgerTest rent november");
    expect(t.indexOf("rent october")).toBeLessThan(t.indexOf("rent november"));
    // ₹40,000, then ₹80,000; the wrong ₹9,999 takes it to ₹89,999 and its reversal brings it back to ₹80,000.
    expect(t).toMatch(/Running total.*₹40,000.*₹80,000.*₹89,999.*₹80,000/);
    expect(t).toContain("Reversal of #");
    expect(t).toContain("Spent");
    expect(html).toContain("line-through");
    // The income entry of the same name is not in the expense statement.
    expect(t).not.toContain("sublet income");
  });

  it("keeps income and expense of the same name apart", async () => {
    const t = text(await render({ cat: "CLRent", dir: "in" }));
    expect(t).toContain("sublet income");
    expect(t).toContain("Received");
    expect(t).not.toContain("rent october");
  });

  it("lists every category as a link that switches to it, keeping the dates", async () => {
    const html = await render({ from: "2026-11-01", to: "2026-11-30", cat: "CLRent", dir: "out" });
    expect(html).toMatch(/href="[^"]*cat=CLWorkshop[^"]*dir=in[^"]*"/);
    expect(html).toMatch(/href="[^"]*from=2026-11-01[^"]*to=2026-11-30[^"]*"/);
  });

  it("can show newest first, and says plainly when the dates hold nothing", async () => {
    const t = text(await render({ cat: "CLRent", dir: "out", order: "new" }));
    expect(t.indexOf("rent november")).toBeLessThan(t.indexOf("rent october"));
    const empty = text(await render({ from: "2020-01-01", to: "2020-01-31" }));
    expect(empty).toContain("Nothing was recorded in these dates.");
    expect(empty).toContain("Show all time");
  });
});
