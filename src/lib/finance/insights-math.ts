import { addDays, daysInclusive, monthEnd, monthStart, type Granularity } from "./insights-filter";
import type { LedgerFact } from "./insights-query";

/**
 * The arithmetic behind Finance Insights. No database in it.
 *
 * Two rules run through all of it, both inherited from the ledger:
 *
 *  - Totals are SIGNED sums. A reversal is a negative row, so a mistake and
 *    its correction cancel and every total agrees with the Monthly report.
 *  - Counts, averages, "largest" and the warning checks look only at LIVE
 *    entries: not a reversal row and not an entry that has been reversed. A
 *    fine entered by mistake and undone should not count as a payment, lift an
 *    average, or be offered as the biggest entry of the month.
 *
 * Everything is integer paise, so the sums are exact.
 */

export const isLive = (f: LedgerFact): boolean => !f.isReversal && !f.wasReversed;

const sum = (facts: LedgerFact[]) => facts.reduce((s, f) => s + f.amountPaise, 0);

export interface Delta {
  /** Current minus previous, in paise (or in points for a percentage). */
  abs: number;
  /** Relative change; null when there is nothing before to compare with. */
  pct: number | null;
}

export function delta(current: number, previous: number): Delta {
  return { abs: current - previous, pct: previous === 0 ? null : (current - previous) / Math.abs(previous) };
}

// ── Headline figures ────────────────────────────────────────────────────────

export interface Kpis {
  incomePaise: number;
  expensePaise: number;
  netPaise: number;
  /** Net as a share of income; null when there was no income. */
  marginPct: number | null;
  incomeCount: number;
  expenseCount: number;
  avgIncomePaise: number;
  avgExpensePaise: number;
  days: number;
  incomePerDayPaise: number;
  expensePerDayPaise: number;
  largestIncome: LedgerFact | null;
  largestExpense: LedgerFact | null;
}

export function kpis(facts: LedgerFact[], days: number): Kpis {
  const inc = facts.filter((f) => f.direction === "in");
  const exp = facts.filter((f) => f.direction === "out");
  const incomePaise = sum(inc);
  const expensePaise = sum(exp);
  const liveIn = inc.filter(isLive);
  const liveOut = exp.filter(isLive);
  const biggest = (rows: LedgerFact[]) => rows.reduce<LedgerFact | null>((m, f) => (!m || f.amountPaise > m.amountPaise ? f : m), null);
  const d = Math.max(1, days);
  return {
    incomePaise,
    expensePaise,
    netPaise: incomePaise - expensePaise,
    marginPct: incomePaise > 0 ? (incomePaise - expensePaise) / incomePaise : null,
    incomeCount: liveIn.length,
    expenseCount: liveOut.length,
    avgIncomePaise: liveIn.length ? Math.round(sum(liveIn) / liveIn.length) : 0,
    avgExpensePaise: liveOut.length ? Math.round(sum(liveOut) / liveOut.length) : 0,
    days: d,
    incomePerDayPaise: Math.round(incomePaise / d),
    expensePerDayPaise: Math.round(expensePaise / d),
    largestIncome: biggest(liveIn),
    largestExpense: biggest(liveOut),
  };
}

/** Months of spending the cash on hand would cover at this period's rate; null when nothing was spent. */
export function runwayMonths(cashPaise: number, expensePerDayPaise: number): number | null {
  if (expensePerDayPaise <= 0) return null;
  return cashPaise / (expensePerDayPaise * 30);
}

// ── Over time ───────────────────────────────────────────────────────────────

export interface Bucket {
  /** First day of the bucket (or `YYYY-MM-01` for a month). */
  key: string;
  incomePaise: number;
  expensePaise: number;
  netPaise: number;
  /** Running net from the start of the range. */
  cumulativePaise: number;
}

/** The Monday on or before a date. */
export function weekStart(iso: string): string {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return addDays(iso, -((dow + 6) % 7));
}

function bucketKey(iso: string, grain: Granularity): string {
  return grain === "day" ? iso : grain === "week" ? weekStart(iso) : monthStart(iso);
}

export function series(
  facts: LedgerFact[],
  range: { from: string; to: string },
  grain: Granularity,
  basis: "cash" | "period",
): Bucket[] {
  const keys: string[] = [];
  let cursor = bucketKey(range.from, grain);
  const stop = range.to;
  while (cursor <= stop) {
    keys.push(cursor);
    cursor = grain === "day" ? addDays(cursor, 1) : grain === "week" ? addDays(cursor, 7) : monthStart(addDays(monthEnd(cursor), 1));
  }
  const map = new Map(keys.map((k) => [k, { key: k, incomePaise: 0, expensePaise: 0, netPaise: 0, cumulativePaise: 0 }]));
  for (const f of facts) {
    // An entry that says which month it is for belongs to that month, whatever day it moved.
    const key = basis === "period" ? `${f.month}-01` : bucketKey(f.date, grain);
    const b = map.get(key);
    if (!b) continue;
    if (f.direction === "in") b.incomePaise += f.amountPaise;
    else b.expensePaise += f.amountPaise;
  }
  let running = 0;
  return keys.map((k) => {
    const b = map.get(k)!;
    b.netPaise = b.incomePaise - b.expensePaise;
    running += b.netPaise;
    b.cumulativePaise = running;
    return b;
  });
}

// ── Where it came from, where it went ───────────────────────────────────────

export type Dimension = "category" | "course" | "account" | "center" | "kind" | "source" | "method" | "student" | "recordedBy";

export const SOURCE_LABEL: Record<string, string> = {
  bank_statement: "Bank statement",
  payment: "Fee payment screen",
  history: "Entered for the record",
  manual: "Typed in by hand",
};
export const METHOD_LABEL: Record<string, string> = {
  upi: "UPI",
  neft: "NEFT / IMPS",
  cheque: "Cheque",
  card: "Card",
  cash: "Cash",
  other: "Other",
};
export const KIND_LABEL: Record<string, string> = {
  fee: "Student fees",
  other_income: "Other income",
  expense: "Expense",
};

interface Keyed {
  key: string;
  label: string;
}

function keyOf(f: LedgerFact, dim: Dimension): Keyed {
  const none = (label: string): Keyed => ({ key: "∅", label });
  switch (dim) {
    case "category":
      return { key: f.category, label: f.category };
    case "course":
      return f.course ? { key: f.course, label: f.course } : none("Not a course fee");
    case "account":
      return { key: f.accountId, label: f.accountName };
    case "center":
      return { key: f.centerId, label: f.centerName };
    case "kind":
      return { key: f.kind, label: KIND_LABEL[f.kind] ?? f.kind };
    case "source": {
      const s = f.source ?? "manual";
      return { key: s, label: SOURCE_LABEL[s] ?? s };
    }
    case "method":
      return f.method ? { key: f.method, label: METHOD_LABEL[f.method] ?? f.method } : none("Not a fee payment");
    case "student":
      return f.studentId
        ? { key: f.studentId, label: f.studentName ?? "Unnamed student" }
        : f.studentName
          ? { key: `name:${f.studentName}`, label: f.studentName }
          : none("Not tagged to a student");
    case "recordedBy":
      return f.recordedBy ? { key: f.recordedBy, label: f.recordedBy } : none("System / import");
  }
}

export interface BreakdownRow {
  key: string;
  label: string;
  amountPaise: number;
  /** Share of this direction's total. */
  share: number;
  count: number;
  avgPaise: number;
  previousPaise: number;
  change: Delta;
}

export function breakdown(
  facts: LedgerFact[],
  direction: "in" | "out",
  dim: Dimension,
  previous: LedgerFact[] = [],
): BreakdownRow[] {
  const cur = new Map<string, { label: string; amount: number; live: number; liveSum: number }>();
  for (const f of facts) {
    if (f.direction !== direction) continue;
    const { key, label } = keyOf(f, dim);
    const e = cur.get(key) ?? { label, amount: 0, live: 0, liveSum: 0 };
    e.amount += f.amountPaise;
    if (isLive(f)) {
      e.live += 1;
      e.liveSum += f.amountPaise;
    }
    cur.set(key, e);
  }
  const prev = new Map<string, { label: string; amount: number }>();
  for (const f of previous) {
    if (f.direction !== direction) continue;
    const { key, label } = keyOf(f, dim);
    const e = prev.get(key) ?? { label, amount: 0 };
    e.amount += f.amountPaise;
    prev.set(key, e);
  }
  const total = [...cur.values()].reduce((s, e) => s + e.amount, 0);
  const keys = new Set([...cur.keys(), ...prev.keys()]);
  return [...keys]
    .map((key): BreakdownRow => {
      const c = cur.get(key);
      const p = prev.get(key);
      const amount = c?.amount ?? 0;
      return {
        key,
        label: c?.label ?? p?.label ?? key,
        amountPaise: amount,
        share: total !== 0 ? amount / total : 0,
        count: c?.live ?? 0,
        avgPaise: c && c.live ? Math.round(c.liveSum / c.live) : 0,
        previousPaise: p?.amount ?? 0,
        change: delta(amount, p?.amount ?? 0),
      };
    })
    .filter((r) => r.amountPaise !== 0 || r.previousPaise !== 0)
    .sort((a, b) => b.amountPaise - a.amountPaise || a.label.localeCompare(b.label));
}

/** The biggest swings against the comparison period, up and down. Needs a comparison to mean anything. */
export function movers(rows: BreakdownRow[], n = 5): { up: BreakdownRow[]; down: BreakdownRow[] } {
  const moved = rows.filter((r) => r.change.abs !== 0);
  return {
    up: moved.filter((r) => r.change.abs > 0).sort((a, b) => b.change.abs - a.change.abs).slice(0, n),
    down: moved.filter((r) => r.change.abs < 0).sort((a, b) => a.change.abs - b.change.abs).slice(0, n),
  };
}

/** How much of the total the largest one and the largest three carry: the "what if we lost it" number. */
export function concentration(rows: BreakdownRow[]): { top1: number; top3: number } {
  const positive = rows.filter((r) => r.amountPaise > 0).sort((a, b) => b.amountPaise - a.amountPaise);
  const total = positive.reduce((s, r) => s + r.amountPaise, 0);
  if (total === 0) return { top1: 0, top3: 0 };
  return { top1: positive[0].amountPaise / total, top3: positive.slice(0, 3).reduce((s, r) => s + r.amountPaise, 0) / total };
}

// ── When money moves ────────────────────────────────────────────────────────

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

export interface PatternRow {
  label: string;
  amountPaise: number;
  count: number;
}

export function weekdayPattern(facts: LedgerFact[], direction: "in" | "out"): PatternRow[] {
  const rows = WEEKDAYS.map((label) => ({ label: label as string, amountPaise: 0, count: 0 }));
  for (const f of facts) {
    if (f.direction !== direction) continue;
    const i = (new Date(`${f.date}T00:00:00Z`).getUTCDay() + 6) % 7;
    rows[i].amountPaise += f.amountPaise;
    if (isLive(f)) rows[i].count += 1;
  }
  return rows;
}

const MONTH_PARTS = [
  { label: "1st to 5th", to: 5 },
  { label: "6th to 10th", to: 10 },
  { label: "11th to 15th", to: 15 },
  { label: "16th to 20th", to: 20 },
  { label: "21st to 25th", to: 25 },
  { label: "26th to month end", to: 31 },
];

/** Which part of the month money tends to move: fees cluster after the 1st, rent and salaries before the 5th. */
export function monthPartPattern(facts: LedgerFact[], direction: "in" | "out"): PatternRow[] {
  const rows = MONTH_PARTS.map((p) => ({ label: p.label, amountPaise: 0, count: 0 }));
  for (const f of facts) {
    if (f.direction !== direction) continue;
    const day = Number(f.date.slice(8, 10));
    const i = MONTH_PARTS.findIndex((p) => day <= p.to);
    rows[i].amountPaise += f.amountPaise;
    if (isLive(f)) rows[i].count += 1;
  }
  return rows;
}

// ── Biggest entries ─────────────────────────────────────────────────────────

export function topEntries(facts: LedgerFact[], direction: "in" | "out", n = 10): LedgerFact[] {
  return facts
    .filter((f) => f.direction === direction && isLive(f))
    .sort((a, b) => b.amountPaise - a.amountPaise || b.txnNo - a.txnNo)
    .slice(0, n);
}

// ── Things worth a second look ──────────────────────────────────────────────

export interface DoubleFee {
  who: string;
  amountPaise: number;
  entries: Array<{ id: string; txnNo: number; date: string; source: string; accountName: string }>;
  /** One came from a bank statement and one from the fee screen: the pattern of recording the same money twice. */
  mixedSources: boolean;
}

/** Days within which two equal fees for one student look like one payment recorded twice. */
export const DOUBLE_FEE_DAYS = 7;

/**
 * The same student paying the same amount twice within a week. Often that is
 * a genuine second instalment; when one entry came from a bank statement and
 * the other from the fee screen, it is far more likely one payment recorded
 * twice, which is why those are listed first.
 */
export function possibleDoubleFees(facts: LedgerFact[]): DoubleFee[] {
  const groups = new Map<string, LedgerFact[]>();
  for (const f of facts) {
    if (f.kind !== "fee" || f.direction !== "in" || !isLive(f)) continue;
    const who = f.enrolmentId ?? f.studentId ?? (f.studentName ? `name:${f.studentName}` : null);
    if (!who) continue;
    const key = `${who}|${f.amountPaise}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const out: DoubleFee[] = [];
  for (const rows of groups.values()) {
    const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date) || a.txnNo - b.txnNo);
    // Chains of entries each within the window of the next.
    let chain: LedgerFact[] = [];
    const flush = () => {
      if (chain.length > 1) {
        const sources = new Set(chain.map((c) => c.source ?? "manual"));
        out.push({
          who: chain[0].studentName ?? "Unnamed student",
          amountPaise: chain[0].amountPaise,
          entries: chain.map((c) => ({ id: c.id, txnNo: c.txnNo, date: c.date, source: c.source ?? "manual", accountName: c.accountName })),
          mixedSources: sources.size > 1,
        });
      }
      chain = [];
    };
    for (const f of sorted) {
      if (chain.length && daysInclusive(chain[chain.length - 1].date, f.date) - 1 > DOUBLE_FEE_DAYS) flush();
      chain.push(f);
    }
    flush();
  }
  return out.sort((a, b) => Number(b.mixedSources) - Number(a.mixedSources) || b.amountPaise - a.amountPaise);
}

export interface Outlier {
  fact: LedgerFact;
  /** The category's usual (median) amount, to say how unusual this one is. */
  medianPaise: number;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/**
 * Entries far above what their category usually looks like: beyond the upper
 * "far out" fence (third quartile plus three times the spread of the middle
 * half) AND at least four times the median, in a category with at least six
 * entries. Both tests, so a category that is naturally uneven does not flag
 * every month.
 *
 * Deliberately NOT "more than three standard deviations over the mean": with
 * fewer than eleven entries that can never happen, because one huge entry
 * inflates the standard deviation enough to hide itself.
 */
export function outliers(facts: LedgerFact[], n = 6): Outlier[] {
  const byCat = new Map<string, LedgerFact[]>();
  for (const f of facts.filter(isLive)) byCat.set(`${f.direction}|${f.category}`, [...(byCat.get(`${f.direction}|${f.category}`) ?? []), f]);
  const found: Outlier[] = [];
  for (const rows of byCat.values()) {
    if (rows.length < 6) continue;
    const sorted = rows.map((r) => r.amountPaise).sort((a, b) => a - b);
    const q1 = sorted[Math.floor((sorted.length - 1) * 0.25)];
    const q3 = sorted[Math.ceil((sorted.length - 1) * 0.75)];
    const fence = q3 + 3 * (q3 - q1);
    const med = median(sorted);
    for (const r of rows) {
      if (r.amountPaise > fence && r.amountPaise >= 4 * med) found.push({ fact: r, medianPaise: med });
    }
  }
  return found.sort((a, b) => b.fact.amountPaise - a.fact.amountPaise).slice(0, n);
}

/** Categories that have money now and had none before ("new"), and the reverse ("gone quiet"). */
export function newAndQuiet(rows: BreakdownRow[]): { added: BreakdownRow[]; quiet: BreakdownRow[] } {
  return {
    added: rows.filter((r) => r.amountPaise > 0 && r.previousPaise === 0).sort((a, b) => b.amountPaise - a.amountPaise),
    quiet: rows.filter((r) => r.amountPaise === 0 && r.previousPaise > 0).sort((a, b) => b.previousPaise - a.previousPaise),
  };
}

export interface Unreconciled {
  count: number;
  amountPaise: number;
  totalCount: number;
  totalPaise: number;
  /** Share of bank-account money, by amount, with no statement line paired yet. */
  sharePct: number;
}

/** Of what sits in bank accounts, how much no bank statement line has confirmed. */
export function unreconciled(facts: LedgerFact[]): Unreconciled {
  const bank = facts.filter((f) => f.bankMatched !== null && isLive(f));
  const open = bank.filter((f) => f.bankMatched === false);
  const totalPaise = bank.reduce((s, f) => s + Math.abs(f.amountPaise), 0);
  const amountPaise = open.reduce((s, f) => s + Math.abs(f.amountPaise), 0);
  return { count: open.length, amountPaise, totalCount: bank.length, totalPaise, sharePct: totalPaise ? amountPaise / totalPaise : 0 };
}
