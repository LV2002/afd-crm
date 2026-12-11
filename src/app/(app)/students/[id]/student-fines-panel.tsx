import Link from "next/link";

import type { SessionUser } from "@/lib/auth/session";
import { scopeFor } from "@/lib/auth/session";
import { getFineRows } from "@/lib/finance/student-fines";
import { formatINR } from "@/lib/format/currency";
import { formatDateIST } from "@/lib/format/date";

/**
 * This student's fines (late fees and the like), from the ledger. Shown only
 * to people who may read finance, limited to the centres they can see, and
 * left out entirely when there is nothing to show.
 */
export async function StudentFinesPanel({ studentId, user }: { studentId: string; user: SessionUser }) {
  const scope = scopeFor(user, "finance.read");
  if (!scope) return null;
  const rows = await getFineRows({ centerIds: scope === "all" ? null : user.centerIds, studentId });
  if (rows.length === 0) return null;
  const total = rows.reduce((s, r) => s + r.amountPaise, 0);

  return (
    <div className="flex max-w-2xl flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-lg font-semibold">Fines</h2>
        <span className="text-sm text-muted-foreground">
          {rows.length} · total <span className="font-semibold text-foreground">{formatINR(total)}</span>
        </span>
      </div>
      <ul className="flex flex-col divide-y rounded-md border text-sm">
        {rows.map((r) => (
          <li key={`${r.transactionId}-${r.studentId}`} className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-2">
            <span>
              {formatDateIST(r.occurredOn, "d MMM yyyy")} · {r.category}
              {r.split && <span className="text-xs text-muted-foreground"> · their share of one bank credit</span>}
            </span>
            <span className="tabular-nums">{formatINR(r.amountPaise)}</span>
          </li>
        ))}
      </ul>
      <Link href={`/finance/fines?q=${encodeURIComponent(rows[0].studentName)}`} className="w-fit text-xs underline">
        See in Finance → Fines
      </Link>
    </div>
  );
}
