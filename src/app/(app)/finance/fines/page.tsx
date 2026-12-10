import Link from "next/link";

import { AccessDenied } from "@/components/layout/access-denied";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { can, getCurrentUser, scopeFor } from "@/lib/auth/session";
import { getFinanceCenterId } from "@/lib/finance/center-filter";
import { fineCategories, getFineRows, totalsByStudent } from "@/lib/finance/student-fines";
import { formatINR } from "@/lib/format/currency";
import { formatDateIST } from "@/lib/format/date";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

/**
 * Fines by student: who has been charged what in late fees and the like.
 *
 * Built from the ledger, so it can never disagree with the books: an entry
 * tagged to one student, or a bank credit split between several, counts once
 * for each student's share; a reversed entry counts for nothing.
 */
export default async function FinanceFinesPage({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string; category?: string; q?: string }>;
}) {
  const user = await getCurrentUser();
  if (!user || !can(user, "finance.read")) return <AccessDenied />;
  const { from, to, category, q } = await searchParams;
  const scope = scopeFor(user, "finance.read");
  const centerIds = scope === "all" ? null : user.centerIds;
  const supabase = await createClient();
  const centerId = await getFinanceCenterId(supabase);

  const iso = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
  const [rows, categories] = await Promise.all([
    getFineRows({ centerIds, centerId, from: iso(from), to: iso(to), category: category || undefined }),
    fineCategories(centerIds),
  ]);
  const needle = (q ?? "").trim().toLowerCase();
  const totals = totalsByStudent(rows).filter((t) => !needle || t.studentName.toLowerCase().includes(needle));
  const grand = totals.reduce((s, t) => s + t.totalPaise, 0);

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-lg font-semibold">Fines by student</h2>
        <p className="text-sm text-muted-foreground">
          Late fees and other charges tagged to a student, from the ledger. A bank credit split between students counts once for each
          student&apos;s share; an entry that was reversed counts for nothing. Fee payments are not included.
        </p>
      </div>

      <form method="get" className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          From
          <input type="date" name="from" defaultValue={from} className="h-9 rounded-md border bg-background px-2 text-sm text-foreground" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          To
          <input type="date" name="to" defaultValue={to} className="h-9 rounded-md border bg-background px-2 text-sm text-foreground" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Category
          <select name="category" defaultValue={category ?? ""} className="h-9 rounded-md border bg-background px-2 text-sm text-foreground">
            <option value="">All</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Student
          <input name="q" defaultValue={q} placeholder="Name…" className="h-9 w-48 rounded-md border bg-background px-3 text-sm text-foreground" />
        </label>
        <button type="submit" className="h-9 rounded-md border px-3 text-sm hover:bg-accent/50">
          Filter
        </button>
      </form>

      {totals.length === 0 ? (
        <p className="text-sm text-muted-foreground">No fines recorded{from || to || category || needle ? " for these filters" : " yet"}.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Student</TableHead>
              <TableHead className="text-right">Fines</TableHead>
              <TableHead>Last</TableHead>
              <TableHead className="text-right">Total</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {totals.map((t) => (
              <TableRow key={t.studentId ?? t.studentName}>
                <TableCell className="align-top">
                  {t.studentId ? (
                    <Link href={`/students/${t.studentId}`} className="font-medium hover:underline">
                      {t.studentName}
                    </Link>
                  ) : (
                    <span className="font-medium">{t.studentName}</span>
                  )}
                  <details className="mt-1 text-xs text-muted-foreground">
                    <summary className="cursor-pointer">Show entries</summary>
                    <ul className="mt-1 flex flex-col gap-0.5">
                      {t.entries.map((e) => (
                        <li key={`${e.transactionId}-${e.studentId}`}>
                          {formatDateIST(e.occurredOn, "d MMM yyyy")} · {e.category} · {formatINR(e.amountPaise)}
                          {e.split && " (their share of one bank credit)"} · entry #{e.txnNo}
                        </li>
                      ))}
                    </ul>
                  </details>
                </TableCell>
                <TableCell className="text-right align-top tabular-nums">{t.count}</TableCell>
                <TableCell className="whitespace-nowrap align-top">{formatDateIST(t.lastOn, "d MMM yyyy")}</TableCell>
                <TableCell className="text-right align-top font-medium tabular-nums">{formatINR(t.totalPaise)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
          <TableFooter>
            <TableRow>
              <TableCell colSpan={3}>
                {totals.length} student{totals.length === 1 ? "" : "s"}
              </TableCell>
              <TableCell className="text-right font-semibold tabular-nums">{formatINR(grand)}</TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      )}
    </div>
  );
}
