import { sql } from "drizzle-orm";

import { db } from "@/lib/db/client";

import type { LedgerRow } from "./get-finance";
import type { InsightsScope } from "./insights-query";

/**
 * A category's statement, the way the Account ledger gives an account's: every
 * entry filed under it, oldest first, with a running total.
 *
 * Totals are SIGNED sums, so a mistake and its reversal cancel and the figure
 * agrees with the Monthly report. Counts, averages and "largest" look at live
 * entries only (not a reversal row, not an entry that has been reversed).
 */

export interface CategoryTotal {
  direction: "in" | "out";
  category: string;
  totalPaise: number;
  /** Entries that are neither a reversal nor reversed. */
  count: number;
  lastOn: string;
}

type Row = Record<string, unknown>;

/** Every category with money in the period, income and expense apart: the list the ledger switches between. */
export async function getCategoryTotals(range: { from: string; to: string }, scope: InsightsScope): Promise<CategoryTotal[]> {
  const centerLimit = scope.centerIds
    ? scope.centerIds.length
      ? sql`and t.center_id in (${sql.join(scope.centerIds.map((c) => sql`${c}::uuid`), sql`, `)})`
      : sql`and false`
    : sql``;
  const chosen = scope.centerId ? sql`and t.center_id = ${scope.centerId}::uuid` : sql``;
  const rows = await db.execute<Row>(sql`
    select t.direction::text as direction, t.category, sum(t.amount_paise) as total,
           count(*) filter (where t.reverses_transaction_id is null
                              and not exists (select 1 from finance_transactions r where r.reverses_transaction_id = t.id)) as n,
           max(t.occurred_on)::text as last_on
    from finance_transactions t
    where t.direction in ('in', 'out')
      and t.occurred_on between ${range.from}::date and ${range.to}::date
      ${centerLimit} ${chosen}
    group by 1, 2
    order by 3 desc
  `);
  return [...rows].map((r) => ({
    direction: r.direction === "in" ? "in" : "out",
    category: String(r.category),
    totalPaise: Number(r.total),
    count: Number(r.n),
    lastOn: String(r.last_on),
  }));
}

export interface StatementRow {
  entry: LedgerRow;
  /** Running total down the statement: signed, so a reversal takes it back. */
  runningPaise: number;
  reversed: boolean;
  isReversal: boolean;
}

export interface MonthSubtotal {
  month: string;
  totalPaise: number;
  count: number;
}

export interface CategoryStatement {
  rows: StatementRow[];
  totalPaise: number;
  count: number;
  avgPaise: number;
  largest: LedgerRow | null;
  first: string | null;
  last: string | null;
  byMonth: MonthSubtotal[];
}

/** Builds the statement from entries already limited to one category and direction, in any order. */
export function categoryStatement(entries: LedgerRow[]): CategoryStatement {
  const sorted = [...entries].sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || a.created_at.localeCompare(b.created_at) || a.txn_no - b.txn_no);
  const reversedIds = new Set(sorted.flatMap((e) => (e.reverses_transaction_id ? [e.reverses_transaction_id] : [])));
  let running = 0;
  const rows = sorted.map((entry): StatementRow => {
    running += entry.amount_paise;
    return { entry, runningPaise: running, reversed: reversedIds.has(entry.id), isReversal: Boolean(entry.reverses_transaction_id) };
  });
  const live = rows.filter((r) => !r.reversed && !r.isReversal);
  const liveTotal = live.reduce((s, r) => s + r.entry.amount_paise, 0);

  const months = new Map<string, MonthSubtotal>();
  for (const r of rows) {
    const month = r.entry.occurred_on.slice(0, 7);
    const m = months.get(month) ?? { month, totalPaise: 0, count: 0 };
    m.totalPaise += r.entry.amount_paise;
    if (!r.reversed && !r.isReversal) m.count += 1;
    months.set(month, m);
  }

  return {
    rows,
    totalPaise: running,
    count: live.length,
    avgPaise: live.length ? Math.round(liveTotal / live.length) : 0,
    largest: live.reduce<LedgerRow | null>((m, r) => (!m || r.entry.amount_paise > m.amount_paise ? r.entry : m), null),
    first: sorted[0]?.occurred_on ?? null,
    last: sorted[sorted.length - 1]?.occurred_on ?? null,
    byMonth: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
  };
}
