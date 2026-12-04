import { and, gte, inArray, sql } from "drizzle-orm";

import { db, type DbExecutor } from "@/lib/db/client";
import { whatsappChatRules, whatsappTemplateSends } from "@/lib/db/schema";
import { normalizePhone } from "@/lib/identity/normalize-phone";

/**
 * One template message per number.
 *
 * Every template message costs money, and the same person turns up in several
 * places: a lead, a database list, a second database list, a student record.
 * Each of those is a different row, but they are one phone, and one phone
 * should get a given message once.
 *
 * A ledger (`whatsapp_template_sends`) records each template sent, by E.164
 * number and template name, whichever record or screen it was sent from. A
 * broadcast or an automation asks it before sending: "has this number already
 * had this template within the last N days?" (N is on Chats → Auto replies &
 * rules; 0 turns the check off). The answer is by NUMBER, never by record id —
 * that is the whole point.
 *
 * Transactional messages (fee reminders, a counsellor's own reply) are not
 * subject to it: they are not "the same message twice", they are one message
 * about something that happened.
 */

export const DEFAULT_REPEAT_WINDOW_DAYS = 90;

export async function repeatWindowDays(tx: DbExecutor = db): Promise<number> {
  const [row] = await tx.select({ days: whatsappChatRules.repeatWindowDays }).from(whatsappChatRules);
  return row?.days ?? DEFAULT_REPEAT_WINDOW_DAYS;
}

/**
 * Of these numbers, the ones that already received `templateNames` within the
 * window, mapped to when. Numbers are matched after normalising, so
 * "98470 12345" and "+919847012345" are the same person.
 */
export async function alreadyReceived(
  phones: string[],
  templateNames: string[],
  options: {
    days?: number;
    tx?: DbExecutor;
    /** Ignore what this source already sent: an automation that uses a template twice on purpose is not a repeat of itself. */
    exclude?: { source: "broadcast" | "automation" | "manual"; sourceId: string };
  } = {},
): Promise<Map<string, Date>> {
  const tx = options.tx ?? db;
  const days = options.days ?? (await repeatWindowDays(tx));
  const found = new Map<string, Date>();
  if (days <= 0 || templateNames.length === 0) return found;

  const wanted = [...new Set(phones.map((p) => normalizePhone(p) ?? p).filter(Boolean))];
  const since = new Date(Date.now() - days * 86_400_000);
  // In slices so a 5,000-number audience is a handful of queries, not one enormous IN list.
  for (let i = 0; i < wanted.length; i += 1000) {
    const rows = await tx
      .select({ phone: whatsappTemplateSends.phone, at: sql<string>`max(${whatsappTemplateSends.sentAt})` })
      .from(whatsappTemplateSends)
      .where(
        and(
          inArray(whatsappTemplateSends.phone, wanted.slice(i, i + 1000)),
          inArray(whatsappTemplateSends.templateName, templateNames),
          gte(whatsappTemplateSends.sentAt, since),
          options.exclude
            ? sql`not (${whatsappTemplateSends.source} = ${options.exclude.source} and ${whatsappTemplateSends.sourceId} = ${options.exclude.sourceId}::uuid)`
            : undefined,
        ),
      )
      .groupBy(whatsappTemplateSends.phone);
    for (const row of rows) found.set(row.phone, new Date(row.at));
  }
  return found;
}

/** Writes down that a template went to a number. Never allowed to fail the send it describes. */
export async function recordTemplateSend(entry: {
  phone: string;
  templateName: string;
  source: "broadcast" | "automation" | "manual";
  sourceId?: string | null;
  waMessageId?: string | null;
  tx?: DbExecutor;
}): Promise<void> {
  try {
    await (entry.tx ?? db)
      .insert(whatsappTemplateSends)
      .values({
        phone: normalizePhone(entry.phone) ?? entry.phone,
        templateName: entry.templateName,
        source: entry.source,
        sourceId: entry.sourceId ?? null,
        waMessageId: entry.waMessageId ?? null,
      })
      .onConflictDoNothing();
  } catch (error) {
    // The message has already left. Losing the note means the check could miss it later,
    // which is worth a line in the log and nothing more.
    console.error("could not record a template send", error);
  }
}

/** "9 Nov" style, for the reason text. */
export function describeWhen(date: Date): string {
  return date.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
}

