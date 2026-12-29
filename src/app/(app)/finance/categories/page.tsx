import Link from "next/link";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { can, getCurrentUser, scopeFor } from "@/lib/auth/session";
import { categoryStatement, getCategoryTotals, type CategoryTotal } from "@/lib/finance/category-ledger";
import { getFinanceCenterId } from "@/lib/finance/center-filter";
import { enrolmentIdsForPayments, getAccountsWithBalances, getFinanceConfig, getLedgerEntries } from "@/lib/finance/get-finance";
import { isIsoDate, PRESETS, presetRange, type PresetId } from "@/lib/finance/insights-filter";
import { formatINR } from "@/lib/format/currency";
import { formatDateIST } from "@/lib/format/date";
import { createClient } from "@/lib/supabase/server";
import { cn } from "@/lib/utils";

import { FeeEntryActions } from "../fee-entry-actions";
import { EntryActions } from "../transactions/entry-actions";

export const dynamic = "force-dynamic";

type SearchParams = Record<string, string | string[] | undefined>;
const one = (p: SearchParams, k: string) => {
  const v = p[k];
  return (Array.isArray(v) ? v[0] : v) ?? "";
};
const day = (iso: string) => formatDateIST(`${iso}T06:00:00Z`, "d MMM yyyy");

/**
 * One category's statement, the way the Account ledger gives an account's:
 * pick a category from the list and see every entry filed under it, oldest
 * first, with a running total.
 *
 * The list shows only categories that have money in the chosen dates, income
 * and expense kept apart (the same name can exist on both sides). It opens on
 * all time, so a category is never "empty" just because of a date default.
 */
export default async function CategoryLedgerPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const user = await getCurrentUser();
  const supabase = await createClient();
  const [centerId, config] = await Promise.all([getFinanceCenterId(supabase), getFinanceConfig(supabase)]);

  const today = formatDateIST(new Date(), "yyyy-MM-dd");
  const presetParam = one(params, "preset");
  const explicit = isIsoDate(one(params, "from")) && isIsoDate(one(params, "to"));
  const preset: PresetId | null = explicit ? null : (PRESETS.find((p) => p.id === presetParam)?.id ?? "all");
  const range = explicit
    ? { from: one(params, "from") <= one(params, "to") ? one(params, "from") : one(params, "to"), to: one(params, "from") <= one(params, "to") ? one(params, "to") : one(params, "from") }
    : presetRange(preset!, today, config.fiscalYearStartMonth);

  const scope = {
    centerIds: user && scopeFor(user, "finance.read") === "all" ? null : (user?.centerIds ?? []),
    centerId,
  };
  const totals = await getCategoryTotals(range, scope);
  const expense = totals.filter((t) => t.direction === "out");
  const income = totals.filter((t) => t.direction === "in");

  const wantedCategory = one(params, "cat");
  const wantedDir = one(params, "dir") === "in" ? "in" : "out";
  const selected: CategoryTotal | undefined =
    totals.find((t) => t.category === wantedCategory && t.direction === wantedDir) ?? (wantedCategory ? totals.find((t) => t.category === wantedCategory) : undefined) ?? expense[0] ?? income[0];

  const href = (change: Record<string, string | null>) => {
    const q = new URLSearchParams();
    if (preset && preset !== "all") q.set("preset", preset);
    if (explicit) {
      q.set("from", range.from);
      q.set("to", range.to);
    }
    if (selected) {
      q.set("cat", selected.category);
      q.set("dir", selected.direction);
    }
    for (const [k, v] of Object.entries(change)) {
      if (v === null) q.delete(k);
      else q.set(k, v);
    }
    const qs = q.toString();
    return `/finance/categories${qs ? `?${qs}` : ""}`;
  };
  const pick = (t: CategoryTotal) => href({ cat: t.category, dir: t.direction });

  const accounts = await getAccountsWithBalances(supabase, { includeInactive: true, centerId });
  const accountName = new Map(accounts.map((a) => [a.id, a.name]));

  const entries = selected
    ? (await getLedgerEntries(supabase, { category: selected.category, from: range.from, to: range.to, centerId })).filter((e) => e.direction === selected.direction)
    : [];
  const statement = categoryStatement(entries);
  const newestFirst = one(params, "order") === "new";
  const shown = newestFirst ? [...statement.rows].reverse() : statement.rows;

  const canManage = Boolean(user && can(user, "finance.manage"));
  const canRefund = Boolean(user && can(user, "payment.refund"));
  const paymentToEnrolment = await enrolmentIdsForPayments(supabase, entries.flatMap((e) => (e.payment_id ? [e.payment_id] : [])));
  const totalOfSide = (selected?.direction === "in" ? income : expense).reduce((s, t) => s + t.totalPaise, 0);

  const List = ({ title, rows, tone }: { title: string; rows: CategoryTotal[]; tone: "in" | "out" }) => (
    <div className="flex flex-col gap-1">
      <h3 className="px-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>
      {rows.length === 0 && <p className="px-2 text-sm text-muted-foreground">None in these dates.</p>}
      {rows.map((t) => {
        const active = selected && t.category === selected.category && t.direction === selected.direction;
        return (
          <Link
            key={`${t.direction}|${t.category}`}
            href={pick(t)}
            scroll={false}
            className={cn("flex items-baseline justify-between gap-3 rounded-md px-2 py-1.5 text-sm", active ? "bg-secondary font-medium" : "text-muted-foreground hover:bg-accent/50")}
          >
            <span className="min-w-0 truncate">{t.category}</span>
            <span className={cn("shrink-0 tabular-nums", active && (tone === "in" ? "text-green-700 dark:text-green-400" : "text-foreground"))}>
              {formatINR(t.totalPaise)}
              <span className="ml-1 text-xs font-normal text-muted-foreground">· {t.count}</span>
            </span>
          </Link>
        );
      })}
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      <form method="get" className="flex flex-wrap items-end gap-2">
        {selected && <input type="hidden" name="cat" value={selected.category} />}
        {selected && <input type="hidden" name="dir" value={selected.direction} />}
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick ranges">
          {PRESETS.filter((p) => ["month", "lastmonth", "quarter", "fy", "lastfy", "all"].includes(p.id)).map((p) => (
            <Link
              key={p.id}
              href={href({ preset: p.id === "all" ? null : p.id, from: null, to: null })}
              scroll={false}
              className={cn("rounded-full border px-3 py-1 text-xs hover:bg-accent/50", preset === p.id && "border-foreground bg-accent font-medium")}
            >
              {p.label}
            </Link>
          ))}
        </div>
        <label className="flex items-center gap-1 text-xs text-muted-foreground">
          From
          <input type="date" name="from" defaultValue={explicit ? range.from : ""} className="h-8 rounded-md border bg-background px-2 text-sm text-foreground" />
        </label>
        <label className="flex items-center gap-1 text-xs text-muted-foreground">
          To
          <input type="date" name="to" defaultValue={explicit ? range.to : ""} className="h-8 rounded-md border bg-background px-2 text-sm text-foreground" />
        </label>
        <button type="submit" className="h-8 rounded-md border px-3 text-sm hover:bg-accent/50">
          Apply
        </button>
        <span className="text-xs text-muted-foreground">
          {preset === "all" ? "All time" : `${day(range.from)} to ${day(range.to)}`}
        </span>
      </form>

      {totals.length === 0 ? (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
          Nothing was recorded in these dates.{" "}
          {preset !== "all" && (
            <Link href="/finance/categories" className="underline">
              Show all time
            </Link>
          )}
        </p>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[19rem_1fr]">
          <nav className="flex flex-col gap-4 lg:max-h-[75vh] lg:overflow-auto" aria-label="Categories">
            <List title="Expenses" rows={expense} tone="out" />
            <List title="Income" rows={income} tone="in" />
          </nav>

          <div className="flex min-w-0 flex-col gap-4">
            {selected && (
              <>
                <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1 rounded-lg border p-4 text-sm">
                  <span className="text-base font-semibold">{selected.category}</span>
                  <span>
                    <span className="text-muted-foreground">{selected.direction === "in" ? "Received " : "Spent "}</span>
                    <span className="font-semibold">{formatINR(statement.totalPaise)}</span>
                    {totalOfSide > 0 && <span className="ml-1 text-xs text-muted-foreground">({((statement.totalPaise / totalOfSide) * 100).toFixed(1)}% of all {selected.direction === "in" ? "income" : "expenses"})</span>}
                  </span>
                  <span>
                    <span className="text-muted-foreground">Entries </span>
                    <span className="font-semibold">{statement.count}</span>
                  </span>
                  <span>
                    <span className="text-muted-foreground">Average </span>
                    <span className="font-semibold">{formatINR(statement.avgPaise)}</span>
                  </span>
                  {statement.largest && (
                    <span>
                      <span className="text-muted-foreground">Largest </span>
                      <span className="font-semibold">{formatINR(statement.largest.amount_paise)}</span>
                    </span>
                  )}
                  {statement.first && statement.last && (
                    <span className="text-xs text-muted-foreground">
                      {day(statement.first)} to {day(statement.last)}
                    </span>
                  )}
                </div>

                {statement.byMonth.length > 1 && (
                  <div className="flex flex-wrap gap-2 text-xs">
                    {statement.byMonth.map((m) => (
                      <span key={m.month} className="rounded-md border px-2 py-1">
                        <span className="text-muted-foreground">{formatDateIST(`${m.month}-15T06:00:00Z`, "MMM yy")} </span>
                        <span className="font-medium tabular-nums">{formatINR(m.totalPaise)}</span>
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex gap-2 text-xs">
                  <span className="text-muted-foreground">Order:</span>
                  <Link href={href({ order: null })} scroll={false} className={cn(!newestFirst ? "font-semibold" : "underline")}>
                    Oldest first
                  </Link>
                  <Link href={href({ order: "new" })} scroll={false} className={cn(newestFirst ? "font-semibold" : "underline")}>
                    Newest first
                  </Link>
                </div>

                {statement.rows.length === 0 ? (
                  <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">Nothing under this category in these dates.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-16">#</TableHead>
                          <TableHead>Date</TableHead>
                          <TableHead>Description</TableHead>
                          <TableHead>Account</TableHead>
                          <TableHead className="text-right">{selected.direction === "in" ? "Received" : "Spent"}</TableHead>
                          <TableHead className="text-right">Running total</TableHead>
                          {(canManage || canRefund) && <TableHead />}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {shown.map(({ entry, runningPaise, reversed, isReversal }) => (
                          <TableRow key={entry.id} className={reversed ? "opacity-50" : undefined}>
                            <TableCell className="text-muted-foreground">{entry.txn_no}</TableCell>
                            <TableCell className="whitespace-nowrap">{day(entry.occurred_on)}</TableCell>
                            <TableCell className={reversed ? "line-through" : undefined}>
                              {entry.student_name ? `${entry.student_name} · ` : ""}
                              {entry.description}
                              {entry.reference && <span className="ml-2 text-xs text-muted-foreground">{entry.reference}</span>}
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{accountName.get(entry.account_id) ?? ""}</TableCell>
                            <TableCell className="text-right tabular-nums">{formatINR(entry.amount_paise)}</TableCell>
                            <TableCell className="text-right font-semibold tabular-nums">{formatINR(runningPaise)}</TableCell>
                            {(canManage || canRefund) && (
                              <TableCell className="text-right">
                                {!reversed && !isReversal && entry.kind !== "fee" && canManage && (
                                  <EntryActions transactionId={entry.id} txnNo={entry.txn_no} accounts={accounts.map((a) => ({ id: a.id, name: a.name }))} />
                                )}
                                {!reversed && !isReversal && entry.kind === "fee" && entry.direction === "in" && canRefund && entry.payment_id && paymentToEnrolment.get(entry.payment_id) && (
                                  <FeeEntryActions
                                    enrolmentId={paymentToEnrolment.get(entry.payment_id)!}
                                    paymentId={entry.payment_id}
                                    txnNo={entry.txn_no}
                                    accounts={accounts.map((a) => ({ id: a.id, name: a.name }))}
                                  />
                                )}
                              </TableCell>
                            )}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
                <p className="text-xs text-muted-foreground">A struck-through row has been reversed. Its mirror entry is in the list too, and the pair nets to zero.</p>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
