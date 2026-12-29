import Link from "next/link";

import { AccessDenied } from "@/components/layout/access-denied";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { can, getCurrentUser, scopeFor } from "@/lib/auth/session";
import { getFinanceCenterId } from "@/lib/finance/center-filter";
import { getAccountsWithBalances, getFinanceConfig } from "@/lib/finance/get-finance";
import {
  activeFilterCount,
  comparisonRange,
  daysInclusive,
  filterQuery,
  monthEnd,
  monthStart,
  parseInsightsFilter,
  resolveGranularity,
  type InsightsFilter,
} from "@/lib/finance/insights-filter";
import {
  breakdown,
  concentration,
  delta,
  kpis,
  monthPartPattern,
  movers,
  newAndQuiet,
  outliers,
  possibleDoubleFees,
  runwayMonths,
  series,
  SOURCE_LABEL,
  topEntries,
  unreconciled,
  weekdayPattern,
  type BreakdownRow,
  type Delta,
  type Dimension,
  type PatternRow,
} from "@/lib/finance/insights-math";
import { getFacts, getFilterOptions, getReach, type LedgerFact, type Reach } from "@/lib/finance/insights-query";
import { formatINR } from "@/lib/format/currency";
import { formatDateIST } from "@/lib/format/date";
import { createClient } from "@/lib/supabase/server";
import { cn } from "@/lib/utils";

import { InsightsFilters } from "./insights-filters";
import { TrendChart } from "./trend-chart";

export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;

const IN_DIMS: Array<{ id: Dimension; label: string }> = [
  { id: "category", label: "Category" },
  { id: "course", label: "Course" },
  { id: "account", label: "Account" },
  { id: "center", label: "Centre" },
  { id: "kind", label: "Kind" },
  { id: "method", label: "How paid" },
  { id: "source", label: "How entered" },
  { id: "student", label: "Student" },
];
const OUT_DIMS: Array<{ id: Dimension; label: string }> = [
  { id: "category", label: "Category" },
  { id: "account", label: "Account" },
  { id: "center", label: "Centre" },
  { id: "source", label: "How entered" },
  { id: "recordedBy", label: "Entered by" },
];

const entries = (n: number) => `${n} ${n === 1 ? "entry" : "entries"}`;
/** The filter a click on a row of a split should apply, so a category (or account, or course) opens its own entries. */
const DRILL: Partial<Record<Dimension, string>> = {
  category: "category",
  course: "course",
  account: "account",
  center: "center",
  kind: "kind",
  source: "source",
  method: "method",
  student: "q",
};
const pct = (x: number, digits = 0) => `${(x * 100).toFixed(digits)}%`;
const one = (p: SearchParams, k: string) => {
  const v = p[k];
  return (Array.isArray(v) ? v[0] : v) ?? "";
};
const day = (iso: string) => formatDateIST(`${iso}T06:00:00Z`, "d MMM yyyy");

/** Change against the comparison period, coloured by whether that direction is good news. */
function Change({ d, good, hasCompare }: { d: Delta; good: "up" | "down"; hasCompare: boolean }) {
  if (!hasCompare) return null;
  if (d.abs === 0) return <span className="text-xs text-muted-foreground">no change</span>;
  const up = d.abs > 0;
  const fine = (up && good === "up") || (!up && good === "down");
  return (
    <span className={cn("text-xs font-medium", fine ? "text-green-700 dark:text-green-400" : "text-red-700 dark:text-red-400")}>
      {up ? "▲" : "▼"} {formatINR(Math.abs(d.abs))}
      {d.pct !== null && ` (${pct(Math.abs(d.pct))})`}
    </span>
  );
}

function Stat({ label, value, children, note }: { label: string; value: string; children?: React.ReactNode; note?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg border p-4">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-2xl font-semibold tabular-nums">{value}</span>
      {children}
      {note && <span className="text-xs text-muted-foreground">{note}</span>}
    </div>
  );
}

function Tabs({ dims, current, href }: { dims: Array<{ id: Dimension; label: string }>; current: Dimension; href: (d: Dimension) => string }) {
  return (
    <div className="flex flex-wrap gap-1" role="tablist">
      {dims.map((d) => (
        <Link
          key={d.id}
          href={href(d.id)}
          scroll={false}
          className={cn("rounded-full border px-2.5 py-0.5 text-xs hover:bg-accent/50", current === d.id && "border-foreground bg-accent font-medium")}
        >
          {d.label}
        </Link>
      ))}
    </div>
  );
}

function BarRows({ rows, tone, hasCompare, good, limit = 12, drill }: { rows: BreakdownRow[]; tone: "in" | "out"; hasCompare: boolean; good: "up" | "down"; limit?: number; drill?: (row: BreakdownRow) => string | null }) {
  const shown = rows.filter((r) => r.amountPaise !== 0).slice(0, limit);
  const rest = rows.filter((r) => r.amountPaise !== 0).slice(limit);
  const max = Math.max(1, ...shown.map((r) => Math.abs(r.amountPaise)));
  if (shown.length === 0) return <p className="text-sm text-muted-foreground">Nothing in this period.</p>;
  return (
    <div className="flex flex-col gap-2">
      {shown.map((r) => (
        <div key={r.key} className="flex flex-col gap-0.5">
          <div className="flex items-baseline justify-between gap-3 text-sm">
            {drill?.(r) ? (
              <Link href={drill(r)!} className="min-w-0 truncate underline-offset-2 hover:underline" title={`Show the entries for ${r.label}`}>
                {r.label}
              </Link>
            ) : (
              <span className="min-w-0 truncate" title={r.label}>
                {r.label}
              </span>
            )}
            <span className="shrink-0 tabular-nums">
              <span className="font-medium">{formatINR(r.amountPaise)}</span>
              <span className="ml-2 text-xs text-muted-foreground">{pct(r.share, r.share < 0.1 ? 1 : 0)}</span>
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div className={cn("h-full rounded-full", tone === "in" ? "bg-green-600" : "bg-red-600")} style={{ width: `${Math.max(2, (Math.abs(r.amountPaise) / max) * 100)}%` }} />
          </div>
          <div className="flex justify-between gap-3 text-xs text-muted-foreground">
            <span>
              {r.count} {r.count === 1 ? "entry" : "entries"}
              {r.count > 0 && ` · avg ${formatINR(r.avgPaise)}`}
            </span>
            <Change d={r.change} good={good} hasCompare={hasCompare} />
          </div>
        </div>
      ))}
      {rest.length > 0 && (
        <p className="text-xs text-muted-foreground">
          + {rest.length} more, {formatINR(rest.reduce((s, r) => s + r.amountPaise, 0))} together
        </p>
      )}
    </div>
  );
}

function Pattern({ rows, tone }: { rows: PatternRow[]; tone: "in" | "out" }) {
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.amountPaise)));
  return (
    <div className="flex flex-col gap-1.5">
      {rows.map((r) => (
        <div key={r.label} className="grid grid-cols-[7.5rem_1fr_6rem] items-center gap-2 text-xs">
          <span className="text-muted-foreground">{r.label}</span>
          <div className="h-2 overflow-hidden rounded-full bg-muted">
            <div className={cn("h-full rounded-full", tone === "in" ? "bg-green-600" : "bg-red-600")} style={{ width: `${(Math.abs(r.amountPaise) / max) * 100}%` }} />
          </div>
          <span className="text-right tabular-nums">{formatINR(r.amountPaise)}</span>
        </div>
      ))}
    </div>
  );
}

function Section({ id, title, hint, children }: { id?: string; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section id={id} className="flex scroll-mt-4 flex-col gap-3 rounded-lg border p-4">
      <div>
        <h2 className="text-sm font-semibold">{title}</h2>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

const how = (f: LedgerFact) => SOURCE_LABEL[f.source ?? "manual"] ?? f.source ?? "";

export default async function FinanceInsightsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const user = await getCurrentUser();
  if (!user || !can(user, "finance.read")) return <AccessDenied />;
  const params = await searchParams;

  const supabase = await createClient();
  const [selectedCenter, config] = await Promise.all([getFinanceCenterId(supabase), getFinanceConfig(supabase)]);
  const today = formatDateIST(new Date(), "yyyy-MM-dd");
  const filter: InsightsFilter = parseInsightsFilter(params, today, config.fiscalYearStartMonth);
  const scope = { centerIds: scopeFor(user, "finance.read") === "all" ? null : user.centerIds, centerId: selectedCenter };

  const compareRange = comparisonRange(filter);
  const grain = resolveGranularity(filter);
  const span = filter.basis === "period" ? { from: monthStart(filter.from), to: monthEnd(filter.to) } : { from: filter.from, to: filter.to };
  const days = daysInclusive(span.from, span.to);

  const [current, previous, options, accounts] = await Promise.all([
    getFacts(filter, scope),
    compareRange ? getFacts(filter, scope, compareRange) : Promise.resolve({ facts: [] as LedgerFact[], truncated: false }),
    getFilterOptions(scope),
    getAccountsWithBalances(supabase, { centerId: selectedCenter }),
  ]);
  const facts = current.facts;
  const prev = previous.facts;
  // Nothing in these dates: find out whether the filters match anything at all, and when.
  const reach: Reach | null = facts.length === 0 ? await getReach(filter, scope) : null;
  const hasCompare = compareRange !== null;
  const prevDays = compareRange ? daysInclusive(compareRange.from, compareRange.to) : 1;

  const k = kpis(facts, days);
  const pk = kpis(prev, prevDays);
  const buckets = series(facts, span, grain, filter.basis);
  const bucketLabel = (key: string) => formatDateIST(`${key}T06:00:00Z`, grain === "month" ? "MMM yy" : "d MMM");

  // Cash on hand: money in bank and cash accounts now, within what was filtered to.
  const cashAccounts = accounts.filter((a) => ["bank", "cash", "petty_cash"].includes(a.type) && (filter.accountIds.length === 0 || filter.accountIds.includes(a.id)));
  const cashPaise = cashAccounts.reduce((s, a) => s + a.balancePaise, 0);
  const runway = runwayMonths(cashPaise, k.expensePerDayPaise);

  const inBy = (IN_DIMS.find((d) => d.id === one(params, "inBy"))?.id ?? "category") as Dimension;
  const outBy = (OUT_DIMS.find((d) => d.id === one(params, "outBy"))?.id ?? "category") as Dimension;
  const incomeRows = breakdown(facts, "in", inBy, prev);
  const expenseRows = breakdown(facts, "out", outBy, prev);
  const incomeByCategory = inBy === "category" ? incomeRows : breakdown(facts, "in", "category", prev);
  const expenseByCategory = outBy === "category" ? expenseRows : breakdown(facts, "out", "category", prev);
  const incomeMovers = movers(incomeByCategory);
  const expenseMovers = movers(expenseByCategory);
  const incomeQuiet = newAndQuiet(incomeByCategory);
  const expenseQuiet = newAndQuiet(expenseByCategory);
  const conc = concentration(incomeByCategory);
  const payers = breakdown(facts, "in", "student").filter((r) => r.key !== "∅").slice(0, 10);

  const doubles = possibleDoubleFees(facts);
  const odd = outliers(facts);
  const open = unreconciled(facts);

  /** Opens the entries behind one row of a split: this filter set to just that value, jumping to the list. */
  const drillFor = (dim: Dimension) => (row: BreakdownRow) => {
    const param = DRILL[dim];
    if (!param || row.key === "∅") return null;
    return `/finance/insights${filterQuery(filter, { inBy: inBy === "category" ? null : inBy, outBy: outBy === "category" ? null : outBy, [param]: dim === "student" ? row.label : row.key })}#entries`;
  };
  const link = (change: Record<string, string | null>) => `/finance/insights${filterQuery(filter, { inBy: inBy === "category" ? null : inBy, outBy: outBy === "category" ? null : outBy, ...change })}`;

  const sortKey = one(params, "sort");
  const live = facts.filter((f) => !f.isReversal && !f.wasReversed);
  const sorted = [...live].sort((a, b) =>
    sortKey === "amount" ? b.amountPaise - a.amountPaise : sortKey === "amount_asc" ? a.amountPaise - b.amountPaise : sortKey === "date_asc" ? a.date.localeCompare(b.date) || a.txnNo - b.txnNo : b.date.localeCompare(a.date) || b.txnNo - a.txnNo,
  );
  const PAGE = 100;
  const page = Math.max(1, Number(one(params, "page")) || 1);
  const pageRows = sorted.slice((page - 1) * PAGE, page * PAGE);
  const lastPage = Math.max(1, Math.ceil(sorted.length / PAGE));

  const rangeText = `${day(span.from)} to ${day(span.to)}${filter.basis === "period" ? " (by the month each entry is for)" : ""}`;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h2 className="text-lg font-semibold">Insights</h2>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Where the money came from and where it went, for any slice of the ledger. Built from the same entries as the Monthly report, so the totals agree.
          Transfers between your own accounts are left out; a mistake and its correction cancel.
        </p>
      </div>

      <InsightsFilters filter={filter} options={options} />

      <p className="text-sm">
        <span className="font-medium">{rangeText}</span>
        {hasCompare && compareRange && (
          <span className="text-muted-foreground">
            {" "}
            · compared with {day(compareRange.from)} to {day(compareRange.to)}
          </span>
        )}
      </p>

      {(current.truncated || previous.truncated) && (
        <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">There are more entries than can be analysed at once, so these figures are incomplete. Narrow the dates or add a filter.</p>
      )}

      {facts.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed p-8 text-center text-sm">
          <p className="font-medium">Nothing in the ledger matches these filters.</p>
          {reach && reach.count > 0 ? (
            <p className="max-w-xl text-muted-foreground">
              The dates are the problem, not the filters: {reach.count.toLocaleString("en-IN")} {reach.count === 1 ? "entry matches" : "entries match"} them, between {day(reach.first!)} and {day(reach.last!)}, but none
              between {day(span.from)} and {day(span.to)}.{" "}
              <Link href={`/finance/insights${filterQuery(filter, { preset: "all", from: null, to: null })}`} className="font-medium text-foreground underline">
                Show all time
              </Link>
            </p>
          ) : activeFilterCount(filter) > 0 ? (
            <p className="max-w-xl text-muted-foreground">
              Even across all dates, no entry matches the filters you have on. Try taking one off, or check the spelling of the words you searched for.{" "}
              <Link href={`/finance/insights${filterQuery({ ...filter, categories: [], accountIds: [], kinds: [], courses: [], sources: [], methods: [], centerIds: [], q: "", minPaise: null, maxPaise: null })}`} className="font-medium text-foreground underline">
                Clear the filters, keep the dates
              </Link>
            </p>
          ) : (
            <p className="max-w-xl text-muted-foreground">There are no entries in these dates.</p>
          )}
        </div>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Income" value={formatINR(k.incomePaise)} note={`${entries(k.incomeCount)} · avg ${formatINR(k.avgIncomePaise)}`}>
              <Change d={delta(k.incomePaise, pk.incomePaise)} good="up" hasCompare={hasCompare} />
            </Stat>
            <Stat label="Expenses" value={formatINR(k.expensePaise)} note={`${entries(k.expenseCount)} · avg ${formatINR(k.avgExpensePaise)}`}>
              <Change d={delta(k.expensePaise, pk.expensePaise)} good="down" hasCompare={hasCompare} />
            </Stat>
            <Stat label="Net (income − expenses)" value={formatINR(k.netPaise)} note={k.marginPct === null ? "No income in this period" : `${pct(k.marginPct, 1)} of income is kept`}>
              <Change d={delta(k.netPaise, pk.netPaise)} good="up" hasCompare={hasCompare} />
            </Stat>
            <Stat
              label="Cash on hand now"
              value={formatINR(cashPaise)}
              note={runway === null ? "Nothing was spent in this period" : `${runway.toFixed(1)} months of spending at this period's rate`}
            />
            <Stat label="Income per day" value={formatINR(k.incomePerDayPaise)} note={`over ${k.days} days`}>
              <Change d={delta(k.incomePerDayPaise, pk.incomePerDayPaise)} good="up" hasCompare={hasCompare} />
            </Stat>
            <Stat label="Spending per day" value={formatINR(k.expensePerDayPaise)} note="the burn rate">
              <Change d={delta(k.expensePerDayPaise, pk.expensePerDayPaise)} good="down" hasCompare={hasCompare} />
            </Stat>
            <Stat label="Largest income" value={k.largestIncome ? formatINR(k.largestIncome.amountPaise) : "—"} note={k.largestIncome ? `${k.largestIncome.studentName ?? k.largestIncome.category} · ${day(k.largestIncome.date)}` : undefined} />
            <Stat label="Largest expense" value={k.largestExpense ? formatINR(k.largestExpense.amountPaise) : "—"} note={k.largestExpense ? `${k.largestExpense.category} · ${day(k.largestExpense.date)}` : undefined} />
          </div>

          <Section title="Over time" hint={`Per ${grain}. Bars are money in and out; the line is what was left.`}>
            <TrendChart points={buckets.map((b) => ({ label: bucketLabel(b.key), income: b.incomePaise, expense: b.expensePaise, net: b.netPaise }))} />
          </Section>

          <div className="grid gap-6 lg:grid-cols-2">
            <Section title="Where the money came from" hint={`${formatINR(k.incomePaise)} in. Split by:`}>
              <Tabs dims={IN_DIMS} current={inBy} href={(d) => link({ inBy: d === "category" ? null : d })} />
              <BarRows rows={incomeRows} tone="in" hasCompare={hasCompare} good="up" drill={drillFor(inBy)} />
              {incomeByCategory.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  Concentration: the largest category is {pct(conc.top1)} of income and the top three are {pct(conc.top3)}.
                  {conc.top1 > 0.7 && " Income depends heavily on one source."}
                </p>
              )}
            </Section>
            <Section title="Where it went" hint={`${formatINR(k.expensePaise)} out. Split by:`}>
              <Tabs dims={OUT_DIMS} current={outBy} href={(d) => link({ outBy: d === "category" ? null : d })} />
              <BarRows rows={expenseRows} tone="out" hasCompare={hasCompare} good="down" drill={drillFor(outBy)} />
            </Section>
          </div>

          {hasCompare && (
            <Section title="What changed" hint="The biggest swings by category against the comparison period.">
              <div className="grid gap-6 md:grid-cols-2">
                {(
                  [
                    ["Income", incomeMovers, incomeQuiet, "up"],
                    ["Expenses", expenseMovers, expenseQuiet, "down"],
                  ] as const
                ).map(([title, m, q, good]) => (
                  <div key={title} className="flex flex-col gap-2 text-sm">
                    <h3 className="font-medium">{title}</h3>
                    {m.up.length === 0 && m.down.length === 0 && <p className="text-muted-foreground">No change by category.</p>}
                    {[...m.up.map((r) => ({ r, up: true })), ...m.down.map((r) => ({ r, up: false }))].map(({ r, up }) => (
                      <div key={`${up}-${r.key}`} className="flex items-baseline justify-between gap-3">
                        <span className="truncate">{r.label}</span>
                        <span className="shrink-0 text-xs">
                          <span className="text-muted-foreground">
                            {formatINR(r.previousPaise)} → {formatINR(r.amountPaise)}{" "}
                          </span>
                          <Change d={r.change} good={good} hasCompare />
                        </span>
                      </div>
                    ))}
                    {q.added.length > 0 && <p className="text-xs text-muted-foreground">New this period: {q.added.map((r) => r.label).join(", ")}.</p>}
                    {q.quiet.length > 0 && <p className="text-xs text-muted-foreground">Nothing this period, but there was before: {q.quiet.map((r) => r.label).join(", ")}.</p>}
                  </div>
                ))}
              </div>
            </Section>
          )}

          <div className="grid gap-6 lg:grid-cols-2">
            <Section title="When money arrives" hint="By weekday and by part of the month, for cash planning.">
              <Pattern rows={weekdayPattern(facts, "in")} tone="in" />
              <hr />
              <Pattern rows={monthPartPattern(facts, "in")} tone="in" />
            </Section>
            <Section title="When money leaves">
              <Pattern rows={weekdayPattern(facts, "out")} tone="out" />
              <hr />
              <Pattern rows={monthPartPattern(facts, "out")} tone="out" />
            </Section>
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <Section title="Biggest payers" hint="Students by total paid in this period.">
              {payers.length === 0 ? (
                <p className="text-sm text-muted-foreground">No payments tagged to a student.</p>
              ) : (
                <ol className="flex flex-col gap-1 text-sm">
                  {payers.map((r, i) => (
                    <li key={r.key} className="flex justify-between gap-3">
                      <span className="truncate">
                        {i + 1}. {r.label}
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {formatINR(r.amountPaise)} <span className="text-xs text-muted-foreground">({r.count})</span>
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </Section>
            <Section title="Biggest single entries">
              <div className="flex flex-col gap-4 text-sm">
                {(["in", "out"] as const).map((dir) => (
                  <div key={dir} className="flex flex-col gap-1">
                    <h3 className="text-xs font-medium text-muted-foreground">{dir === "in" ? "Money in" : "Money out"}</h3>
                    {topEntries(facts, dir, 5).map((f) => (
                      <div key={f.id} className="flex justify-between gap-3">
                        <span className="truncate" title={f.description}>
                          {day(f.date)} · {f.studentName ?? f.category}
                        </span>
                        <span className="shrink-0 tabular-nums">{formatINR(f.amountPaise)}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </Section>
          </div>

          <Section title="Worth checking" hint="Things the numbers suggest looking at. They are prompts, not verdicts.">
            <div className="flex flex-col gap-4 text-sm">
              <div>
                <h3 className="font-medium">Fees that may be recorded twice</h3>
                {doubles.length === 0 ? (
                  <p className="text-muted-foreground">No student paid the same amount twice within a week.</p>
                ) : (
                  <ul className="mt-1 flex flex-col gap-2">
                    {doubles.slice(0, 8).map((d) => (
                      <li key={d.entries.map((e) => e.id).join()} className="rounded-md border p-2">
                        <span className="font-medium">{d.who}</span> paid {formatINR(d.amountPaise)} {d.entries.length} times:{" "}
                        {d.entries.map((e) => `#${e.txnNo} on ${day(e.date)} (${SOURCE_LABEL[e.source] ?? e.source}, ${e.accountName})`).join("; ")}.
                        {d.mixedSources && <span className="ml-1 font-medium text-red-700 dark:text-red-400">One came from a bank statement and one from the fee screen: likely the same money recorded twice. Reverse the second on the Transactions page, then pair the bank line with the first one in Reconciliation.</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <h3 className="font-medium">Unusually large entries</h3>
                {odd.length === 0 ? (
                  <p className="text-muted-foreground">Nothing stands out against its category&apos;s usual size.</p>
                ) : (
                  <ul className="mt-1 flex flex-col gap-1">
                    {odd.map((o) => (
                      <li key={o.fact.id}>
                        #{o.fact.txnNo} · {day(o.fact.date)} · {o.fact.category}: <span className="font-medium">{formatINR(o.fact.amountPaise)}</span>, where the usual is about {formatINR(o.medianPaise)}.
                        <span className="text-muted-foreground"> {o.fact.description.slice(0, 80)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <h3 className="font-medium">Not yet confirmed by the bank</h3>
                {open.totalCount === 0 ? (
                  <p className="text-muted-foreground">No bank-account entries in this slice.</p>
                ) : open.count === 0 ? (
                  <p className="text-muted-foreground">Every bank entry here has a statement line paired with it.</p>
                ) : (
                  <p>
                    {open.count} of {open.totalCount} bank entries, {formatINR(open.amountPaise)} ({pct(open.sharePct, 1)} of the money), have no statement line paired yet.{" "}
                    <Link href="/finance/reconcile" className="underline">
                      Open Reconciliation
                    </Link>
                  </p>
                )}
              </div>
            </div>
          </Section>

          <Section id="entries" title={`The entries behind these figures (${sorted.length.toLocaleString("en-IN")})`} hint="Reversed entries and their corrections are left out here; they cancel in the totals above.">
            <div className="flex flex-wrap gap-1 text-xs">
              <span className="text-muted-foreground">Sort:</span>
              {[
                ["date", "Newest"],
                ["date_asc", "Oldest"],
                ["amount", "Largest"],
                ["amount_asc", "Smallest"],
              ].map(([id, label]) => (
                <Link key={id} href={link({ sort: id === "date" ? null : id, page: null })} scroll={false} className={cn("underline", (sortKey || "date") === id && "font-semibold no-underline")}>
                  {label}
                </Link>
              ))}
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>#</TableHead>
                  <TableHead>Category</TableHead>
                  <TableHead>Details</TableHead>
                  <TableHead>Account</TableHead>
                  <TableHead>How</TableHead>
                  <TableHead className="text-right">In</TableHead>
                  <TableHead className="text-right">Out</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pageRows.map((f) => (
                  <TableRow key={f.id}>
                    <TableCell className="whitespace-nowrap">{day(f.date)}</TableCell>
                    <TableCell className="tabular-nums">{f.txnNo}</TableCell>
                    <TableCell>{f.category}</TableCell>
                    <TableCell className="max-w-xs truncate" title={f.description}>
                      {f.studentName ? `${f.studentName} · ` : ""}
                      {f.description}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs">{f.accountName}</TableCell>
                    <TableCell className="whitespace-nowrap text-xs">{how(f)}</TableCell>
                    <TableCell className="text-right tabular-nums text-green-700 dark:text-green-400">{f.direction === "in" ? formatINR(f.amountPaise) : ""}</TableCell>
                    <TableCell className="text-right tabular-nums">{f.direction === "out" ? formatINR(f.amountPaise) : ""}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {lastPage > 1 && (
              <div className="flex items-center gap-3 text-sm">
                {page > 1 && (
                  <Link href={link({ sort: sortKey || null, page: String(page - 1) })} className="underline">
                    ← Previous
                  </Link>
                )}
                <span className="text-muted-foreground">
                  Page {page} of {lastPage}
                </span>
                {page < lastPage && (
                  <Link href={link({ sort: sortKey || null, page: String(page + 1) })} className="underline">
                    Next →
                  </Link>
                )}
              </div>
            )}
          </Section>
        </>
      )}
    </div>
  );
}
