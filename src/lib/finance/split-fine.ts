import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { DbExecutor } from "@/lib/db/client";
import { bankMatches, bankStatementLines, financeEntryStudents, students } from "@/lib/db/schema";

import { postEntry } from "./post";

/**
 * One bank credit that is really several students' late-fee fines.
 *
 * The bank shows one line, so the books get one entry for the whole amount
 * (the line and the entry pair one to one, which reconciliation depends on),
 * and `finance_entry_students` records how much each student owed. The
 * amounts must add up to the line to the paisa: a rupee not assigned to
 * somebody is a rupee somebody will chase later, so it is refused here.
 *
 * Unlike a fee split there is no clearing account and no receipt: a fine has
 * no fee record, it is only tagged to the student.
 */

export interface FineShare {
  studentId: string;
  amountPaise: number;
}

/** What is left to assign (positive), or over-assigned (negative). Zero means it adds up. */
export function fineShortfall(shares: FineShare[], linePaise: number): number {
  return linePaise - shares.reduce((s, a) => s + a.amountPaise, 0);
}

/** "Anju, Rahul" — or "Anju, Rahul +2 more" — as the ledger's student label. */
export function fineLabel(names: string[]): string {
  const shown = names.slice(0, 2).join(", ");
  return names.length > 2 ? `${shown} +${names.length - 2} more` : shown;
}

export async function splitFineLine(
  tx: DbExecutor,
  input: {
    line: typeof bankStatementLines.$inferSelect;
    shares: FineShare[];
    category: string;
    centerId?: string | null;
    userId: string | null;
  },
): Promise<{ transactionId: string }> {
  const { line, shares } = input;
  if (line.direction !== "in") throw new Error("Only money coming in can be split between students.");
  if (shares.length < 2) throw new Error("Add at least two students to split between, or tag the whole line to one student.");
  if (shares.some((s) => !Number.isInteger(s.amountPaise) || s.amountPaise <= 0)) throw new Error("Every student needs an amount above zero.");
  if (new Set(shares.map((s) => s.studentId)).size !== shares.length) throw new Error("A student is listed twice. Add their amounts together.");

  const off = fineShortfall(shares, line.amountPaise);
  if (off !== 0) {
    const rupees = (Math.abs(off) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 });
    throw new Error(
      off > 0
        ? `₹${rupees} of what the bank received is not yet assigned to a student.`
        : `The students' amounts come to ₹${rupees} more than the bank received.`,
    );
  }

  const found = await tx
    .select({ id: students.id, fullName: students.fullName })
    .from(students)
    .where(and(inArray(students.id, shares.map((s) => s.studentId)), isNull(students.deletedAt)));
  const byId = new Map(found.map((s) => [s.id, s.fullName]));
  const missing = shares.find((s) => !byId.has(s.studentId));
  if (missing) throw new Error("A student chosen no longer exists.");

  const [claimed] = await tx
    .update(bankStatementLines)
    .set({ status: "posted", resolvedBy: input.userId, resolvedAt: sql`now()` })
    .where(and(eq(bankStatementLines.id, line.id), eq(bankStatementLines.status, "pending")))
    .returning({ id: bankStatementLines.id });
  if (!claimed) throw new Error("That line was just dealt with by somebody else.");

  const names = shares.map((s) => byId.get(s.studentId)!);
  const narration = line.note ? `${line.particulars} — ${line.note}` : line.particulars;
  const posted = await postEntry(tx, {
    occurredOn: line.occurredOn,
    direction: "in",
    kind: "other_income",
    accountId: line.accountId,
    category: input.category,
    amountPaise: line.amountPaise,
    description: narration,
    studentId: null,
    studentName: fineLabel(names),
    centerId: input.centerId ?? null,
    recordedBy: input.userId,
    source: "bank_statement",
  });

  await tx.insert(financeEntryStudents).values(
    shares.map((s) => ({
      transactionId: posted.id,
      studentId: s.studentId,
      studentName: byId.get(s.studentId)!,
      amountPaise: s.amountPaise,
    })),
  );
  await tx.update(bankStatementLines).set({ transactionId: posted.id }).where(eq(bankStatementLines.id, line.id));
  await tx.insert(bankMatches).values({
    bankLineId: line.id,
    transactionId: posted.id,
    centerId: line.centerId,
    method: "categorised",
    matchedBy: input.userId,
    note: `Split between ${shares.length} students`,
  });
  return { transactionId: posted.id };
}
