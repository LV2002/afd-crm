"use server";

import { and, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { writeAuditLog } from "@/lib/audit/log";
import { can, getCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db/client";
import { bankStatementLines, financeAccounts } from "@/lib/db/schema";
import { createClient } from "@/lib/supabase/server";

import { centersServedBy } from "./account-centers";
import { assertAccountInScope } from "./account-scope";
import { parseBankStatement, type ParsedStatement, type StatementLine } from "./bank-statement";
import { parseBankPdf } from "./bank-statement-pdf";
import { looksLikeXls, xlsToCsv, XlsReadError } from "./bank-statement-xls";
import { autoMatchAccount } from "./reconcile";
import { checkContinuity, chronological } from "./bank-continuity";
import { SKIP_REASONS } from "./bank-constants";
import { getFinanceCategories } from "./get-finance";
import { resolveBankLines, saveStatementLines } from "./bank-ledger";
import { ruleFromMetadata, type CategoryRule } from "./category-links";
import { categoriseWithLinks, commentFor } from "./categorise-links";
import { addComment } from "./comments";
import { moveLinesToAccount } from "./move-money";

/**
 * Bank statement import and categorising.
 *
 * Two steps, and the file is only ever present for the first one. `preview`
 * reads the upload in memory and answers "what would this add?"; it saves
 * nothing. `importLines` then receives the lines (not the file) and saves
 * the new ones. Neither writes the upload anywhere — not Storage, not disk,
 * not the database — which is what Leon asked for twice over: no space to
 * keep statements, and a statement is a security risk to hold.
 */

const MAX_FILE_BYTES = 3 * 1024 * 1024;
const MAX_LINES = 5000;

export interface ImportPreview {
  accountId: string;
  fileName: string;
  /** Lines not seen before. These are what "Import" will save. */
  fresh: StatementLine[];
  alreadyHave: number;
  skipped: Array<{ row: number; reason: string }>;
  mismatchRows: number[];
  guessedDates: number;
  from: string | null;
  to: string | null;
  inPaise: number;
  outPaise: number;
  /** Set when there is a stretch with no statement between the last import and this file. */
  gapWarning: string | null;
  /** Set when the file does not fit the statements already imported. Blocks the import. */
  continuityError: string | null;
  /** Whether this person may import despite that (admins reviewing a bank correction). */
  canOverride: boolean;
}

export interface PreviewState {
  error?: string;
  preview?: ImportPreview;
}

export interface BankFormState {
  error?: string;
  success?: string;
}

function revalidateBank(): void {
  revalidatePath("/finance");
  revalidatePath("/finance/bank");
  revalidatePath("/finance/transactions");
  revalidatePath("/finance/ledger");
  revalidatePath("/finance/reports");
}

export async function previewStatement(
  _prev: PreviewState,
  formData: FormData,
): Promise<PreviewState> {
  const accountId = String(formData.get("accountId") ?? "");
  if (!accountId) return { error: "Pick which bank account this statement is for." };

  const scope = await assertAccountInScope(accountId, "finance.record");
  if (!scope.ok) return { error: scope.error };
  // Supplying the bank's side is a separate permission from keeping the
  // books, so the person recording entries cannot also supply the
  // statement they will be checked against.
  const importer = await getCurrentUser();
  if (!importer || !can(importer, "bank.import")) {
    return { error: "Uploading bank statements is limited to people with that permission." };
  }

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Choose the statement file." };
  if (file.size > MAX_FILE_BYTES) return { error: "That file is over 3 MB — export a shorter period." };
  if (/\.xlsx$/i.test(file.name)) {
    return {
      error: "Newer Excel (.xlsx) files aren't read yet. Upload the statement as .xls, PDF or CSV — in Excel use File → Save As → CSV.",
    };
  }

  // Read straight into memory. The File object lives only in this request,
  // and the password is used once to open it and goes no further.
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isPdf = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
  let parsed: ParsedStatement;
  if (isPdf) {
    parsed = await parseBankPdf(bytes, String(formData.get("password") ?? ""));
  } else if (looksLikeXls(bytes)) {
    try {
      parsed = parseBankStatement(xlsToCsv(bytes));
    } catch (error) {
      if (error instanceof XlsReadError) return { error: error.message };
      throw error;
    }
  } else {
    parsed = parseBankStatement(new TextDecoder().decode(bytes));
  }
  if (parsed.error) return { error: parsed.error };
  if (parsed.lines.length === 0) return { error: "No transactions were found in that file." };
  if (parsed.lines.length > MAX_LINES) {
    return { error: `That's ${parsed.lines.length} lines — please upload at most ${MAX_LINES} at a time.` };
  }

  const known = new Set(await existingFingerprints(accountId, parsed.lines.map((l) => l.fingerprint)));
  const ordered = chronological(parsed.lines).map((l, i) => ({ ...l, seq: i }));
  const fresh = ordered.filter((l) => !known.has(l.fingerprint));
  const continuityError = await checkContinuity(db, accountId, ordered);
  const dates = parsed.lines.map((l) => l.occurredOn).sort();

  // A month with no statement is a month nobody checked. Say so rather than
  // letting two statements with a hole between them look complete.
  const [latest] = await db
    .select({ last: sql<string | null>`max(${bankStatementLines.occurredOn})::text` })
    .from(bankStatementLines)
    .where(eq(bankStatementLines.accountId, accountId));
  let gapWarning: string | null = null;
  if (latest?.last && dates[0] && Date.parse(dates[0]) - Date.parse(latest.last) > 7 * 86_400_000) {
    gapWarning = `The last statement imported for this account ends on ${latest.last}, and this one starts on ${dates[0]}. Nothing between those dates has been checked. Upload the missing statement too.`;
  }

  return {
    preview: {
      accountId,
      fileName: file.name,
      fresh,
      alreadyHave: parsed.lines.length - fresh.length,
      skipped: parsed.skipped,
      mismatchRows: parsed.mismatchRows,
      guessedDates: fresh.filter((l) => l.dateGuessed).length,
      from: dates[0] ?? null,
      to: dates.at(-1) ?? null,
      inPaise: fresh.filter((l) => l.direction === "in").reduce((s, l) => s + l.amountPaise, 0),
      outPaise: fresh.filter((l) => l.direction === "out").reduce((s, l) => s + l.amountPaise, 0),
      gapWarning,
      continuityError,
      canOverride: can(importer, "bank.reconcile"),
    },
  };
}

async function existingFingerprints(accountId: string, fingerprints: string[]): Promise<string[]> {
  const found: string[] = [];
  // Chunked so a long statement doesn't build an enormous IN list.
  for (let i = 0; i < fingerprints.length; i += 500) {
    const rows = await db
      .select({ fingerprint: bankStatementLines.fingerprint })
      .from(bankStatementLines)
      .where(
        and(
          eq(bankStatementLines.accountId, accountId),
          inArray(bankStatementLines.fingerprint, fingerprints.slice(i, i + 500)),
        ),
      );
    found.push(...rows.map((r) => r.fingerprint));
  }
  return found;
}

const lineSchema = z.object({
  occurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  particulars: z.string().min(1).max(1000),
  direction: z.enum(["in", "out"]),
  amountPaise: z.number().int().positive(),
  balancePaise: z.number().int().nullable(),
  note: z.string().max(2000).nullable(),
  dateGuessed: z.boolean(),
  seq: z.number().int().nonnegative().optional(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});

const importSchema = z.object({
  accountId: z.string().uuid(),
  lines: z.array(lineSchema).min(1).max(MAX_LINES),
});

export async function importLines(
  _prev: BankFormState,
  formData: FormData,
): Promise<BankFormState> {
  let payload: unknown;
  try {
    payload = JSON.parse(String(formData.get("payload") ?? ""));
  } catch {
    return { error: "That preview has expired — upload the file again." };
  }
  const parsed = importSchema.safeParse(payload);
  if (!parsed.success) return { error: "That preview has expired — upload the file again." };

  const scope = await assertAccountInScope(parsed.data.accountId, "finance.record");
  if (!scope.ok) return { error: scope.error };
  const user = await getCurrentUser();
  if (!user || !can(user, "bank.import")) {
    return { error: "Uploading bank statements is limited to people with that permission." };
  }

  // Checked again here: the lines arrive from the browser, so nothing the
  // preview said can be taken on trust. Only a reviewer may import past it.
  const continuityError = await checkContinuity(db, parsed.data.accountId, parsed.data.lines);
  if (continuityError && !(formData.get("override") === "1" && can(user, "bank.reconcile"))) {
    return { error: continuityError };
  }

  const inserted = await saveStatementLines(db, {
    accountId: parsed.data.accountId,
    centerId: scope.centerId,
    importedBy: user?.id ?? null,
    lines: parsed.data.lines,
  });
  // Pair what can be paired straight away; the rest is listed under
  // Reconciliation for somebody to look at.
  const paired = await autoMatchAccount(db, parsed.data.accountId);

  const supabase = await createClient();
  await writeAuditLog(supabase, {
    actorId: user!.id,
    action: "finance.bank_import",
    entityType: "bank_statement_lines",
    entityId: parsed.data.accountId,
    after: {
      offered: parsed.data.lines.length,
      saved: inserted,
      autoMatched: paired,
      overridden: Boolean(continuityError),
    },
  });

  revalidateBank();
  const dupes = parsed.data.lines.length - inserted;
  return {
    success:
      `${inserted} new transaction${inserted === 1 ? "" : "s"} added; ${paired} paired automatically with entries already in the books.` +
      (dupes > 0 ? ` ${dupes} were already there.` : ""),
  };
}

const resolveSchema = z.object({
  ids: z.array(z.string().uuid()).min(1, "Tick at least one transaction.").max(1000),
  // Either a category label to post under, or a skip reason key.
  choice: z.string().trim().min(1, "Pick a category."),
});

/**
 * Categorises the chosen lines, all credits or all debits at once.
 *
 * Posting a line appends to the ledger and flips the line to `posted` in the
 * same transaction. The flip is conditional on the line still being
 * `pending`, so a second accountant clicking the same line a moment later
 * posts nothing rather than counting the money twice.
 */
/** The per-line answers the form sends, keyed `kind:lineId`. */
function lineAnswers(formData: FormData): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const [key, value] of formData.entries()) {
    if (/^(enrolment|student|payslip|period|comment|split|gateway|gatewayFee|charge|separate):/.test(key) && typeof value === "string") answers[key] = value;
  }
  return answers;
}

/** Writes each line's comment onto the entry the line produced. */
async function attachComments(lineIds: string[], answers: Record<string, string>, userId: string | null): Promise<void> {
  const rows = await db.select({ id: bankStatementLines.id, transactionId: bankStatementLines.transactionId }).from(bankStatementLines).where(inArray(bankStatementLines.id, lineIds));
  for (const row of rows) {
    const text = commentFor(answers, row.id);
    if (text && row.transactionId) await addComment(db, { transactionId: row.transactionId, body: text, userId });
  }
}

export async function categoriseLines(
  _prev: BankFormState,
  formData: FormData,
): Promise<BankFormState> {
  const parsed = resolveSchema.safeParse({
    ids: formData.getAll("ids").map(String),
    choice: String(formData.get("choice") ?? ""),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check the form." };

  const lines = await db
    .select()
    .from(bankStatementLines)
    .where(
      and(inArray(bankStatementLines.id, parsed.data.ids), eq(bankStatementLines.status, "pending")),
    );
  if (lines.length === 0) return { error: "Those were already dealt with." };

  const directions = new Set(lines.map((l) => l.direction));
  if (directions.size > 1) {
    return { error: "Credits and debits can't be categorised together — tick one kind at a time." };
  }
  const direction = lines[0].direction === "in" ? "in" : "out";

  for (const accountId of new Set(lines.map((l) => l.accountId))) {
    const scope = await assertAccountInScope(accountId, "finance.record");
    if (!scope.ok) return { error: scope.error };
  }

  const skipRequested = parsed.data.choice.startsWith("skip:");
  const actor = await getCurrentUser();
  // Setting a line aside means accepting that it has no entry in the books.
  // That is a review decision, not a bookkeeping one.
  if (skipRequested && (!actor || !can(actor, "bank.reconcile"))) {
    return { error: "Only someone who reviews bank transactions can set a line aside." };
  }

  const skipReason = parsed.data.choice.startsWith("skip:")
    ? SKIP_REASONS[parsed.data.choice.slice(5)]
    : null;
  if (parsed.data.choice.startsWith("skip:") && !skipReason) return { error: "Pick a category." };

  const supabase = await createClient();
  const user = await getCurrentUser();

  // Moving money to or from another of our own accounts (a bank account, a
  // payment gateway, a director account): not income or expense.
  if (parsed.data.choice.startsWith("move:")) {
    if (!user) return { error: "You need to be signed in." };
    const otherId = parsed.data.choice.slice(5);
    const scope = await assertAccountInScope(otherId, "finance.record");
    if (!scope.ok) return { error: scope.error };
    const [other] = await db.select({ name: financeAccounts.name }).from(financeAccounts).where(eq(financeAccounts.id, otherId));
    let moved: number;
    try {
      moved = await db.transaction((tx) => moveLinesToAccount(tx, { lines, otherAccountId: otherId, userId: user.id }));
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Could not record the move." };
    }
    await attachComments(lines.map((l) => l.id), lineAnswers(formData), user.id);
    await writeAuditLog(supabase, {
      actorId: user.id,
      action: "finance.bank_move",
      entityType: "bank_statement_lines",
      entityId: lines[0].id,
      after: { count: moved, otherAccountId: otherId },
    });
    revalidateBank();
    return { success: `${moved} recorded as ${direction === "in" ? "from" : "to"} ${other?.name ?? "that account"}.` };
  }

  // For an account that serves several centres: which centre this money is
  // for. It must be one the account serves; blank means its main centre.
  const wantedCenter = String(formData.get("centerId") ?? "").trim() || null;
  if (wantedCenter) {
    for (const accountId of new Set(lines.map((l) => l.accountId))) {
      const [account] = await db.select({ centerId: financeAccounts.centerId }).from(financeAccounts).where(eq(financeAccounts.id, accountId));
      const served = account ? await centersServedBy(db, accountId, account.centerId) : [];
      if (!served.includes(wantedCenter)) return { error: "One of those accounts is not set up for that centre." };
    }
  }

  let rule: CategoryRule = { label: parsed.data.choice, link: null, asksPeriod: false };
  if (!skipReason) {
    const categories = await getFinanceCategories(supabase);
    const options = direction === "in" ? categories.income : categories.expense;
    const picked = options.find((c) => c.label === parsed.data.choice);
    if (!picked) {
      return { error: `"${parsed.data.choice}" isn't a ${direction === "in" ? "income" : "expense"} category.` };
    }
    rule = ruleFromMetadata(picked.label, picked.metadata);
  }

  // A category can ask whose money this is (a student's fee, a salary) or
  // which month it is for. Those answers arrive per line, as `kind:lineId`.
  let done: number;
  if (!skipReason && (rule.link || rule.asksPeriod)) {
    if (!user) return { error: "You need to be signed in." };
    const answers = lineAnswers(formData);
    const expenseCategories = (await getFinanceCategories(supabase)).expense;
    const charge = expenseCategories.find((c) => c.value === "gateway_fees")?.label;
    const bankCharge = expenseCategories.find((c) => c.value === "bank_charges")?.label;
    const result = await categoriseWithLinks({
      lines, direction, choice: parsed.data.choice, rule, actor: user, answers, centerId: wantedCenter, chargeCategory: charge, bankChargeCategory: bankCharge,
    });
    if (!result.ok) return { error: result.error };
    done = result.done;
  } else {
    done = await db.transaction((tx) =>
      resolveBankLines(tx, {
        lines,
        direction,
        choice: parsed.data.choice,
        skipReason,
        userId: user?.id ?? null,
        centerId: wantedCenter,
      }),
    );
  }

  if (!skipReason) await attachComments(lines.map((l) => l.id), lineAnswers(formData), user?.id ?? null);

  await writeAuditLog(supabase, {
    actorId: user!.id,
    action: skipReason ? "finance.bank_skip" : "finance.bank_categorise",
    entityType: "bank_statement_lines",
    entityId: lines[0].id,
    after: { count: done, choice: skipReason ?? parsed.data.choice, linked: rule.link },
  });

  revalidateBank();
  return {
    success: skipReason
      ? `${done} set aside — ${skipReason}.`
      : `${done} recorded under ${parsed.data.choice}.`,
  };
}
