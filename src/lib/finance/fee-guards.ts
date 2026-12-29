import { sql } from "drizzle-orm";

import type { DbExecutor } from "@/lib/db/client";
import { formatINR } from "@/lib/format/currency";

/**
 * Two checks before a bank credit is turned into a student's fee payment.
 *
 * Assigning a bank line to a student creates a NEW payment and receipt. It has
 * never asked whether that payment is already on the student's record, or
 * whether it would take them past what they owe. Both mistakes put money on a
 * student's account twice and are tedious to undo, so both are refused here,
 * inside the same transaction as the write, with a message that says what
 * looks wrong.
 *
 *  - **Over the fee: never allowed, no override.** If paid-so-far plus this
 *    credit is more than the admission's net fee, something is wrong (a
 *    duplicate, the wrong student, a fee or discount entered wrongly) and
 *    that has to be understood and fixed first.
 *  - **Looks already recorded: refused unless the person says it is separate.**
 *    A payment of the same amount within a week that no bank line is paired
 *    with is most likely this very line, recorded by hand first. Pairing it in
 *    Reconciliation is the right fix; the override exists because two genuine
 *    instalments of the same amount in one week do happen.
 */

export class FeeGuardError extends Error {
  constructor(
    message: string,
    readonly kind: "over" | "duplicate",
  ) {
    super(message);
    this.name = "FeeGuardError";
  }
}

/** Days either side of the bank line within which an equal, unpaired payment looks like the same money. */
export const SAME_PAYMENT_DAYS = 7;

export interface FeeStanding {
  studentName: string;
  netFeePaise: number;
  /** Credits less debits (reversals and refunds). */
  paidPaise: number;
}

export interface UnpairedPayment {
  paymentId: string;
  receiptNo: number | null;
  amountPaise: number;
  /** `YYYY-MM-DD`: the day the money moved, from its ledger entry when it has one. */
  on: string;
  txnNo: number | null;
}

const dayMs = 86_400_000;
const daysApart = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / dayMs;

/** How far past the fee this credit would take the student; 0 when it fits. */
export function overpaymentPaise(standing: Pick<FeeStanding, "netFeePaise" | "paidPaise">, creditPaise: number): number {
  return Math.max(0, standing.paidPaise + creditPaise - standing.netFeePaise);
}

/** Payments that look like the same money as a bank line: equal amount, close in date. */
export function lookAlikes(candidates: UnpairedPayment[], amountPaise: number, lineDate: string): UnpairedPayment[] {
  return candidates
    .filter((c) => c.amountPaise === amountPaise && daysApart(c.on, lineDate) <= SAME_PAYMENT_DAYS)
    .sort((a, b) => daysApart(a.on, lineDate) - daysApart(b.on, lineDate));
}

const describe = (p: UnpairedPayment) =>
  `${formatINR(p.amountPaise)} on ${p.on}${p.receiptNo ? ` (receipt #${p.receiptNo}${p.txnNo ? `, ledger entry #${p.txnNo}` : ""})` : ""}`;

export async function feeStanding(tx: DbExecutor, enrolmentId: string): Promise<FeeStanding | null> {
  const rows = await tx.execute<{ name: string | null; net: string | number; paid: string | number }>(sql`
    select coalesce(l.student_name, 'This student') as name,
           e.net_fee_paise as net,
           coalesce((select sum(case when p.direction = 'credit' then p.amount_paise else -p.amount_paise end)
                     from payments p where p.enrolment_id = e.id), 0) as paid
    from enrolments e
    join leads l on l.id = e.lead_id
    where e.id = ${enrolmentId}::uuid and e.deleted_at is null
  `);
  const r = [...rows][0];
  return r ? { studentName: r.name ?? "This student", netFeePaise: Number(r.net), paidPaise: Number(r.paid) } : null;
}

/**
 * Credits on this admission that no bank statement line is paired with and
 * that nobody has reversed: the ones a bank line could be a second copy of.
 */
export async function unpairedPayments(tx: DbExecutor, enrolmentId: string): Promise<UnpairedPayment[]> {
  const rows = await tx.execute<{ id: string; receipt_no: string | number | null; amount: string | number; on: string; txn_no: string | number | null }>(sql`
    select p.id, r.receipt_no, p.amount_paise as amount,
           coalesce(t.occurred_on, p.received_at::date)::text as "on", t.txn_no
    from payments p
    left join receipts r on r.payment_id = p.id
    left join finance_transactions t on t.payment_id = p.id and t.reverses_transaction_id is null
    where p.enrolment_id = ${enrolmentId}::uuid
      and p.direction = 'credit'
      and not exists (select 1 from payments d where d.reverses_payment_id = p.id)
      and not exists (select 1 from bank_matches m where m.transaction_id = t.id and m.active)
  `);
  return [...rows].map((r) => ({
    paymentId: r.id,
    receiptNo: r.receipt_no === null ? null : Number(r.receipt_no),
    amountPaise: Number(r.amount),
    on: r.on,
    txnNo: r.txn_no === null ? null : Number(r.txn_no),
  }));
}

/**
 * Throws a {@link FeeGuardError} when this credit should not be recorded.
 * Call it inside the transaction, immediately before `recordPayment`, so what
 * it reads includes everything an earlier line of the same batch just wrote.
 */
export async function guardFeeCredit(
  tx: DbExecutor,
  input: {
    enrolmentId: string;
    /** What will be recorded on the student's side (for a net-of-charges credit, the gross). */
    amountPaise: number;
    /** The statement line's date. */
    lineDate: string;
    /** The person said this is a separate payment, not one already recorded. */
    separateOk: boolean;
    /** How the message names the line, e.g. “UPI-123…” on 2026-11-05. */
    lineLabel: string;
  },
): Promise<void> {
  const standing = await feeStanding(tx, input.enrolmentId);
  if (!standing) throw new FeeGuardError(`${input.lineLabel}: that admission no longer exists.`, "over");

  const alike = lookAlikes(await unpairedPayments(tx, input.enrolmentId), input.amountPaise, input.lineDate);
  const excess = overpaymentPaise(standing, input.amountPaise);

  if (excess > 0) {
    const due = Math.max(0, standing.netFeePaise - standing.paidPaise);
    const hint = alike.length
      ? ` It looks like the payment already recorded as ${describe(alike[0])}: pair this line with that payment in Reconciliation instead.`
      : " Check whether this is a duplicate, whether the fee or discount on the admission is wrong, or whether it belongs to another student.";
    throw new FeeGuardError(
      `${input.lineLabel}: ${standing.studentName}'s fee is ${formatINR(standing.netFeePaise)} and ${formatINR(standing.paidPaise)} is already recorded, so ${formatINR(due)} is still due. This credit of ${formatINR(input.amountPaise)} would take it ${formatINR(excess)} over. Nothing was recorded.${hint}`,
      "over",
    );
  }

  if (alike.length && !input.separateOk) {
    throw new FeeGuardError(
      `${input.lineLabel}: ${standing.studentName} already has a payment of ${describe(alike[0])} that no bank line is paired with. This line is probably that payment: pair them in Reconciliation instead of recording it again. If it really is a separate payment, tick “This is a separate payment” on this line and apply again.`,
      "duplicate",
    );
  }
}
