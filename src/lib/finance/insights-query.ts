import "server-only";

import { sql, type SQL } from "drizzle-orm";

import { db } from "@/lib/db/client";

import type { InsightsFilter } from "./insights-filter";

/**
 * The ledger, read for analysis.
 *
 * One flat list of "facts" (an entry with the names already attached), which
 * the pure functions in `insights-math.ts` then slice every way the page
 * needs. Runs on the direct connection with the centre limit applied here,
 * like the Reconciliation page: the layout has already required `finance.read`
 * and the caller passes the centres that person may see (`null` for all).
 *
 * Transfers between our own accounts are never read: they are the same money
 * in another drawer, and counting them would inflate both income and expense.
 */

export interface LedgerFact {
  id: string;
  txnNo: number;
  /** The day the money moved. */
  date: string;
  /** `YYYY-MM` this entry counts in: the month it is FOR when it says one, else the month it moved. */
  month: string;
  direction: "in" | "out";
  kind: "fee" | "other_income" | "expense";
  accountId: string;
  accountName: string;
  accountType: string;
  centerId: string;
  centerName: string;
  category: string;
  /** Signed: a reversal is negative, so a mistake and its correction cancel in every total. */
  amountPaise: number;
  description: string;
  reference: string | null;
  studentId: string | null;
  studentName: string | null;
  enrolmentId: string | null;
  course: string | null;
  /** Which screen made it: bank_statement, payment, history, or null for one typed in. */
  source: string | null;
  /** How a fee was paid, when it is a fee. */
  method: string | null;
  recordedBy: string | null;
  /** True for the row that undoes another. */
  isReversal: boolean;
  /** True when another row has undone this one. */
  wasReversed: boolean;
  /** For an entry in a bank account: whether a statement line is paired with it. Null elsewhere. */
  bankMatched: boolean | null;
}

export interface InsightsScope {
  /** The centres this person may see; null for all of them. */
  centerIds: string[] | null;
  /** The one chosen on the Finance centre switcher, if any. */
  centerId?: string;
}

/** A safety stop, not a target: a year of this institute's ledger is a few thousand rows. */
export const FACT_LIMIT = 200_000;

const list = (values: string[]): SQL => sql.join(values.map((v) => sql`${v}`), sql`, `);
const uuids = (values: string[]): SQL => sql.join(values.map((v) => sql`${v}::uuid`), sql`, `);

function where(filter: InsightsFilter, scope: InsightsScope, range: { from: string; to: string }): SQL {
  const parts: SQL[] = [sql`t.direction in ('in', 'out')`];

  // The centre limit: what the person may see, then the switcher, then the filter.
  if (scope.centerIds) parts.push(scope.centerIds.length ? sql`t.center_id in (${uuids(scope.centerIds)})` : sql`false`);
  if (scope.centerId) parts.push(sql`t.center_id = ${scope.centerId}::uuid`);
  if (filter.centerIds.length) parts.push(sql`t.center_id in (${uuids(filter.centerIds)})`);

  // The date: when the money moved, or the month the entry is for.
  if (filter.basis === "period") {
    parts.push(sql`coalesce(t.period, to_char(t.occurred_on, 'YYYY-MM')) between ${range.from.slice(0, 7)} and ${range.to.slice(0, 7)}`);
  } else {
    parts.push(sql`t.occurred_on between ${range.from}::date and ${range.to}::date`);
  }

  if (filter.accountIds.length) parts.push(sql`t.account_id in (${uuids(filter.accountIds)})`);
  if (filter.categories.length) parts.push(sql`t.category in (${list(filter.categories)})`);
  if (filter.kinds.length) parts.push(sql`t.kind::text in (${list(filter.kinds)})`);
  if (filter.courses.length) parts.push(sql`t.course in (${list(filter.courses)})`);
  if (filter.sources.length) {
    // "manual" stands for an entry with no source, which is one typed in by hand.
    parts.push(sql`coalesce(t.source, 'manual') in (${list(filter.sources)})`);
  }
  if (filter.methods.length) parts.push(sql`p.method::text in (${list(filter.methods)})`);
  if (filter.q) {
    const like = `%${filter.q.replace(/[%_\\]/g, "\\$&")}%`;
    parts.push(sql`(t.description ilike ${like} or t.reference ilike ${like} or t.student_name ilike ${like})`);
  }
  if (filter.minPaise !== null) parts.push(sql`abs(t.amount_paise) >= ${filter.minPaise}`);
  if (filter.maxPaise !== null) parts.push(sql`abs(t.amount_paise) <= ${filter.maxPaise}`);

  return sql.join(parts, sql` and `);
}

type Row = Record<string, unknown>;

export async function getFacts(
  filter: InsightsFilter,
  scope: InsightsScope,
  range: { from: string; to: string } = { from: filter.from, to: filter.to },
): Promise<{ facts: LedgerFact[]; truncated: boolean }> {
  const rows = await db.execute<Row>(sql`
    select t.id, t.txn_no, t.occurred_on::text as date,
           coalesce(t.period, to_char(t.occurred_on, 'YYYY-MM')) as month,
           t.direction::text as direction, t.kind::text as kind,
           t.account_id, a.name as account_name, a.type::text as account_type,
           t.center_id, c.name as center_name, t.category, t.amount_paise,
           t.description, t.reference, t.student_id, t.student_name, t.enrolment_id, t.course,
           t.source, p.method::text as method, pr.full_name as recorded_by,
           (t.reverses_transaction_id is not null) as is_reversal,
           exists (select 1 from finance_transactions r where r.reverses_transaction_id = t.id) as was_reversed,
           case when a.type = 'bank'
                then exists (select 1 from bank_matches m where m.transaction_id = t.id and m.active)
           end as bank_matched
    from finance_transactions t
    join finance_accounts a on a.id = t.account_id
    join centers c on c.id = t.center_id
    left join payments p on p.id = t.payment_id
    left join profiles pr on pr.id = t.recorded_by
    where ${where(filter, scope, range)}
    order by t.occurred_on desc, t.txn_no desc
    limit ${FACT_LIMIT + 1}
  `);

  const all = [...rows];
  const truncated = all.length > FACT_LIMIT;
  const facts = all.slice(0, FACT_LIMIT).map((r): LedgerFact => ({
    id: String(r.id),
    txnNo: Number(r.txn_no),
    date: String(r.date),
    month: String(r.month),
    direction: r.direction === "in" ? "in" : "out",
    kind: r.kind === "fee" ? "fee" : r.kind === "other_income" ? "other_income" : "expense",
    accountId: String(r.account_id),
    accountName: String(r.account_name),
    accountType: String(r.account_type),
    centerId: String(r.center_id),
    centerName: String(r.center_name),
    category: String(r.category),
    amountPaise: Number(r.amount_paise),
    description: String(r.description),
    reference: (r.reference as string | null) ?? null,
    studentId: (r.student_id as string | null) ?? null,
    studentName: (r.student_name as string | null) ?? null,
    enrolmentId: (r.enrolment_id as string | null) ?? null,
    course: (r.course as string | null) ?? null,
    source: (r.source as string | null) ?? null,
    method: (r.method as string | null) ?? null,
    recordedBy: (r.recorded_by as string | null) ?? null,
    isReversal: r.is_reversal === true,
    wasReversed: r.was_reversed === true,
    bankMatched: r.bank_matched === null || r.bank_matched === undefined ? null : r.bank_matched === true,
  }));
  return { facts, truncated };
}

export interface FilterOptions {
  centers: Array<{ id: string; name: string }>;
  accounts: Array<{ id: string; name: string; centerId: string }>;
  categories: string[];
  courses: string[];
  sources: string[];
  methods: string[];
}

/** What the filter form offers: only values that actually occur, within what this person may see. */
export async function getFilterOptions(scope: InsightsScope): Promise<FilterOptions> {
  const centerLimit = scope.centerIds
    ? scope.centerIds.length
      ? sql`and t.center_id in (${uuids(scope.centerIds)})`
      : sql`and false`
    : sql``;
  const centreRows = await db.execute<Row>(sql`
    select distinct c.id, c.name from finance_transactions t join centers c on c.id = t.center_id
    where t.direction in ('in','out') ${centerLimit} order by c.name`);
  const accountRows = await db.execute<Row>(sql`
    select distinct a.id, a.name, a.center_id from finance_transactions t join finance_accounts a on a.id = t.account_id
    where t.direction in ('in','out') ${centerLimit} order by a.name`);
  const valueRows = await db.execute<Row>(sql`
    select 'category' as k, t.category as v from finance_transactions t where t.direction in ('in','out') ${centerLimit} group by 2
    union all select 'course', t.course from finance_transactions t where t.direction in ('in','out') and t.course is not null ${centerLimit} group by 2
    union all select 'source', coalesce(t.source, 'manual') from finance_transactions t where t.direction in ('in','out') ${centerLimit} group by 2
    union all select 'method', p.method::text from finance_transactions t join payments p on p.id = t.payment_id where t.direction in ('in','out') ${centerLimit} group by 2`);

  const values = (k: string) =>
    [...valueRows].filter((r) => r.k === k && r.v).map((r) => String(r.v)).sort((a, b) => a.localeCompare(b));
  return {
    centers: [...centreRows].map((r) => ({ id: String(r.id), name: String(r.name) })),
    accounts: [...accountRows].map((r) => ({ id: String(r.id), name: String(r.name), centerId: String(r.center_id) })),
    categories: values("category"),
    courses: values("course"),
    sources: values("source"),
    methods: values("method"),
  };
}

export interface Reach {
  count: number;
  /** `YYYY-MM-DD` of the earliest and latest entry the filters match, over all time. */
  first: string | null;
  last: string | null;
}

/**
 * How many entries the filters match if the dates are ignored, and over what
 * span. Used to explain an empty page: "nothing between these dates, but this
 * category has 14 entries from March to October" is an answer, where "nothing
 * matches" is not.
 */
export async function getReach(filter: InsightsFilter, scope: InsightsScope): Promise<Reach> {
  const everything = { from: "2000-01-01", to: "2100-12-31" };
  const rows = await db.execute<Row>(sql`
    select count(*) as n, min(t.occurred_on)::text as first, max(t.occurred_on)::text as last
    from finance_transactions t
    join finance_accounts a on a.id = t.account_id
    left join payments p on p.id = t.payment_id
    where ${where(filter, scope, everything)}
      and t.reverses_transaction_id is null
      and not exists (select 1 from finance_transactions r where r.reverses_transaction_id = t.id)
  `);
  const r = [...rows][0];
  return { count: Number(r?.n ?? 0), first: (r?.first as string | null) ?? null, last: (r?.last as string | null) ?? null };
}
