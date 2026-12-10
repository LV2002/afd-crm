import "server-only";

import { sql } from "drizzle-orm";

import { db } from "@/lib/db/client";

/**
 * What each student has been charged in fines (late fees and the like).
 *
 * A fine is money IN that is tagged to a student and is not a fee: it has no
 * payment or admission behind it. It reaches a student two ways, both read
 * here:
 *
 *   - an entry tagged to one student (`finance_transactions.student_id`)
 *   - an entry that was split between several (`finance_entry_students`, one
 *     row per student's share, from a single bank credit)
 *
 * An entry that has been reversed, and the reversal itself, count for
 * nothing: a fine entered by mistake and corrected leaves the student owing
 * nothing. Runs on the direct connection with the centre filter applied here;
 * the caller checks `finance.read` and passes the centres that person may see
 * (`null` meaning all of them), like the Reconciliation page does.
 */

export interface FineRow {
  transactionId: string;
  txnNo: number;
  occurredOn: string;
  category: string;
  description: string;
  studentId: string | null;
  studentName: string;
  /** This student's part. For an entry split between several, the others' shares are not included. */
  amountPaise: number;
  /** True when this is one student's share of a credit that was split. */
  split: boolean;
}

export interface FineFilter {
  /** The centres this person may see; null for all. */
  centerIds: string[] | null;
  /** One centre chosen on the switcher. */
  centerId?: string;
  studentId?: string;
  from?: string;
  to?: string;
  category?: string;
}

type Row = Record<string, unknown>;

export async function getFineRows(filter: FineFilter): Promise<FineRow[]> {
  const scope = filter.centerId
    ? sql`and t.center_id = ${filter.centerId}::uuid`
    : filter.centerIds
      ? filter.centerIds.length
        ? sql`and t.center_id in (${sql.join(filter.centerIds.map((c) => sql`${c}::uuid`), sql`, `)})`
        : sql`and false`
      : sql``;
  const dates = sql`${filter.from ? sql`and t.occurred_on >= ${filter.from}::date` : sql``} ${filter.to ? sql`and t.occurred_on <= ${filter.to}::date` : sql``}`;
  const category = filter.category ? sql`and t.category = ${filter.category}` : sql``;
  const live = sql`
    t.direction = 'in'
    and t.reverses_transaction_id is null
    and not exists (select 1 from finance_transactions r where r.reverses_transaction_id = t.id)
  `;

  const rows = await db.execute<Row>(sql`
    select * from (
      select t.id, t.txn_no, t.occurred_on::text as occurred_on, t.category, t.description,
             t.student_id, t.student_name, t.amount_paise, false as split
      from finance_transactions t
      where t.student_id is not null and t.payment_id is null and t.enrolment_id is null
        and ${live} ${scope} ${dates} ${category}
        ${filter.studentId ? sql`and t.student_id = ${filter.studentId}::uuid` : sql``}
      union all
      select t.id, t.txn_no, t.occurred_on::text, t.category, t.description,
             s.student_id, s.student_name, s.amount_paise, true
      from finance_entry_students s
      join finance_transactions t on t.id = s.transaction_id
      where ${live} ${scope} ${dates} ${category}
        ${filter.studentId ? sql`and s.student_id = ${filter.studentId}::uuid` : sql``}
    ) x
    order by x.occurred_on desc, x.txn_no desc, x.student_name
  `);

  return [...rows].map((r) => ({
    transactionId: String(r.id),
    txnNo: Number(r.txn_no),
    occurredOn: String(r.occurred_on),
    category: String(r.category),
    description: String(r.description),
    studentId: (r.student_id as string | null) ?? null,
    studentName: String(r.student_name ?? ""),
    amountPaise: Number(r.amount_paise),
    split: r.split === true,
  }));
}

export interface StudentFineTotal {
  studentId: string | null;
  studentName: string;
  count: number;
  totalPaise: number;
  lastOn: string;
  entries: FineRow[];
}

/** One line per student, biggest total first. */
export function totalsByStudent(rows: FineRow[]): StudentFineTotal[] {
  const by = new Map<string, StudentFineTotal>();
  for (const r of rows) {
    const key = r.studentId ?? `name:${r.studentName}`;
    const t = by.get(key) ?? { studentId: r.studentId, studentName: r.studentName, count: 0, totalPaise: 0, lastOn: r.occurredOn, entries: [] };
    t.count += 1;
    t.totalPaise += r.amountPaise;
    if (r.occurredOn > t.lastOn) t.lastOn = r.occurredOn;
    t.entries.push(r);
    by.set(key, t);
  }
  return [...by.values()].sort((a, b) => b.totalPaise - a.totalPaise || a.studentName.localeCompare(b.studentName));
}

/** The categories fines have been filed under, for the page's filter. */
export async function fineCategories(centerIds: string[] | null): Promise<string[]> {
  const rows = await getFineRows({ centerIds });
  return [...new Set(rows.map((r) => r.category))].sort();
}
