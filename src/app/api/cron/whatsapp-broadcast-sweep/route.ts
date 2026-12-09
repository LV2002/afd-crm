import { and, eq, isNotNull, lte, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { requireCronSecret } from "@/lib/cron/require-secret";
import { reportingFailures } from "@/lib/errors/capture";

import { db } from "@/lib/db/client";
import { whatsappBroadcastRecipients, whatsappBroadcasts } from "@/lib/db/schema";
import { messageableContactIds } from "@/lib/contacts/whatsapp-eligibility";
import { getIntegrationCredentials } from "@/lib/integrations/credentials";
import { normalizePhone } from "@/lib/identity/normalize-phone";
import { advanceRuns } from "@/lib/whatsapp/flow-runner";
import { downloadPendingMedia } from "@/lib/whatsapp/inbound-media";
import { recordOutboundTemplate } from "@/lib/whatsapp/record-outbound";
import { alreadyReceived, describeWhen, recordTemplateSend, repeatWindowDays } from "@/lib/whatsapp/repeat-guard";
import { suppressedAmong } from "@/lib/whatsapp/opt-out";
import { phonesOnLists } from "@/lib/whatsapp/exclude-lists";
import { sendTemplateMessage } from "@/lib/integrations/whatsapp/client";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// One run's worth of sends.
//
// Sized against the cron cadence, not against AFD's volume. The hosting
// plan allows one scheduled run a day, and this is swept by the 10:00 IST
// nightly job, so a batch of 50 would take a 400-person campaign eight
// WEEKS to deliver. One hundred sequential sends fit inside the 60s
// budget above with room to spare — Meta's send call is fast — and
// anything larger should be answered by running the sweep more often
// rather than by making one run longer. Raising the cron in vercel.json
// is the single change that makes both the delivery rate and scheduling
// accurate; nothing here needs to change with it. 100 a day is the real
// delivery ceiling until then, and docs/WHATSAPP-SETUP.md Part 3 says so
// in the place somebody plans a campaign from.
const BATCH_SIZE = 100;

/**
 * Sends the next batch of queued broadcast recipients — never
 * synchronously from the create-broadcast action (see that action's own
 * comment). Runs on the direct db client, same trust boundary as every
 * other cron in this codebase.
 *
 * Sends from the institute's one configured WhatsApp number — the
 * `phone_number_id` credential — not from the lead's counsellor's number.
 * An earlier version of this comment described the per-counsellor
 * behaviour it was built with; that model was dropped (one institute
 * number, so a lead with no counsellor is not a reason a broadcast cannot
 * reach them) and the comment outlived it. Coexistence numbers registered
 * in `whatsapp_numbers` mirror a counsellor's own conversations in and
 * out; they are not used as broadcast senders.
 */
/**
 * The kind column is plain text (Meta's own vocabulary, not ours), so it
 * is narrowed here rather than trusted. A row with a nonsense kind sends
 * without a header instead of throwing the whole batch away.
 */
function isHeaderKind(value: string | null): value is "image" | "video" | "document" {
  return value === "image" || value === "video" || value === "document";
}

async function run(request: Request) {
  const denied = requireCronSecret(request);
  if (denied) return denied;

  // Anything scheduled whose moment has passed starts now.
  //
  // This runs BEFORE the credential check, and before anything is sent,
  // so a broadcast becomes visibly "sending" on the dashboard even on a
  // run that then finds WhatsApp disconnected — the alternative is a
  // campaign that sits at "scheduled" past its own time with no
  // explanation anywhere.
  //
  // `<=`, never an equality on the minute: the sweep runs on a cron and
  // will essentially never be looking at the exact scheduled minute, so a
  // broadcast whose time passed while nobody was looking has to go late
  // rather than never. Same reasoning as the payment reminder ladder.
  const promoted = await db
    .update(whatsappBroadcasts)
    .set({ status: "sending", startedAt: new Date() })
    .where(
      and(
        eq(whatsappBroadcasts.status, "scheduled"),
        isNotNull(whatsappBroadcasts.scheduledFor),
        lte(whatsappBroadcasts.scheduledFor, new Date()),
      ),
    )
    .returning({ id: whatsappBroadcasts.id });

  const { access_token: accessToken, phone_number_id: phoneNumberId } =
    await getIntegrationCredentials("whatsapp", ["access_token", "phone_number_id"]);
  if (!accessToken) {
    return NextResponse.json(
      {
        started: promoted.length,
        error: "WhatsApp access_token not configured",
      },
      { status: 200 },
    );
  }

  const rows = await db
    .select({
      recipientId: whatsappBroadcastRecipients.id,
      broadcastId: whatsappBroadcastRecipients.broadcastId,
      phone: whatsappBroadcastRecipients.phone,
      contactId: whatsappBroadcastRecipients.contactId,
      leadId: whatsappBroadcastRecipients.leadId,
      broadcastName: whatsappBroadcasts.name,
      templateName: whatsappBroadcasts.templateName,
      templateLanguage: whatsappBroadcasts.templateLanguage,
      templateNameB: whatsappBroadcasts.templateNameB,
      allowRepeat: whatsappBroadcasts.allowRepeat,
      excludeListIds: whatsappBroadcasts.excludeListIds,
      templateLanguageB: whatsappBroadcasts.templateLanguageB,
      variant: whatsappBroadcastRecipients.variant,
      bodyParam: whatsappBroadcasts.bodyParam,
      params: whatsappBroadcastRecipients.params,
      headerMediaId: whatsappBroadcasts.headerMediaId,
      headerMediaKind: whatsappBroadcasts.headerMediaKind,
      headerMediaFilename: whatsappBroadcasts.headerMediaFilename,
    })
    .from(whatsappBroadcastRecipients)
    .innerJoin(
      whatsappBroadcasts,
      eq(whatsappBroadcasts.id, whatsappBroadcastRecipients.broadcastId),
    )
    // No join to `leads` any more: an audience can be students, and the
    // number to send to was snapshotted onto the recipient row when the
    // broadcast was composed. Joining would have quietly dropped every
    // student recipient.
    .where(
      and(
        eq(whatsappBroadcastRecipients.status, "queued"),
        eq(whatsappBroadcasts.status, "sending"),
      ),
    )
    .limit(BATCH_SIZE);

  let sent = 0;
  let failed = 0;
  let suppressedCount = 0;
  const touchedBroadcastIds = new Set<string>();

  // Re-checked here, not only when the broadcast was composed. Somebody
  // can send STOP between a campaign being queued and this batch going
  // out, and "we had already decided to message them" is not a defence
  // anyone would accept.
  const suppressed = await suppressedAmong(
    db,
    rows.map((row) => row.phone),
  );

  // One message per number, checked again here for the same reason: the audience was frozen when the
  // broadcast was made, and since then the same number may have had this template from another
  // broadcast, an automation, or another list. Grouped per broadcast so two campaigns with different
  // templates never count as repeats of each other.
  const repeatWindow = await repeatWindowDays();
  const gotByBroadcast = new Map<string, Map<string, Date>>();
  if (repeatWindow > 0) {
    const byBroadcast = new Map<string, typeof rows>();
    for (const row of rows) {
      if (row.allowRepeat) continue;
      byBroadcast.set(row.broadcastId, [...(byBroadcast.get(row.broadcastId) ?? []), row]);
    }
    for (const [broadcastId, group] of byBroadcast) {
      gotByBroadcast.set(
        broadcastId,
        await alreadyReceived(
          group.map((row) => row.phone),
          [group[0].templateName, group[0].templateNameB].filter((n): n is string => Boolean(n)),
          { days: repeatWindow },
        ),
      );
    }
  }
  // Numbers sent to earlier in this same batch, so two queued rows for one number in different
  // broadcasts cannot both go out before the ledger is read again.
  const sentThisBatch = new Set<string>();

  // Database contacts are re-checked too: one whose list no longer carries
  // consent, or who has been marked do-not-contact, must not be sent to at all.
  const stillMessageable = await messageableContactIds(
    rows.map((row) => row.contactId).filter((id): id is string => Boolean(id)),
  );

  // The lists a broadcast was told to leave out, asked again now: somebody can
  // be added to one between composing and sending, and they must not get it.
  const excludedByBroadcast = new Map<string, Set<string>>();
  for (const row of rows) {
    if (excludedByBroadcast.has(row.broadcastId)) continue;
    excludedByBroadcast.set(row.broadcastId, await phonesOnLists(row.excludeListIds ?? []));
  }

  for (const row of rows) {
    touchedBroadcastIds.add(row.broadcastId);
    try {
      if (excludedByBroadcast.get(row.broadcastId)?.has(normalizePhone(row.phone) ?? row.phone)) {
        await db
          .update(whatsappBroadcastRecipients)
          .set({ status: "failed", errorMessage: "Skipped: on a list this broadcast leaves out." })
          .where(eq(whatsappBroadcastRecipients.id, row.recipientId));
        await db
          .update(whatsappBroadcasts)
          .set({ failedCount: sql`${whatsappBroadcasts.failedCount} + 1` })
          .where(eq(whatsappBroadcasts.id, row.broadcastId));
        suppressedCount += 1;
        continue;
      }

      if (row.contactId && !stillMessageable.has(row.contactId)) {
        await db
          .update(whatsappBroadcastRecipients)
          .set({
            status: "failed",
            errorMessage: "No longer on a list that may be messaged, or marked do-not-contact.",
          })
          .where(eq(whatsappBroadcastRecipients.id, row.recipientId));
        await db
          .update(whatsappBroadcasts)
          .set({ failedCount: sql`${whatsappBroadcasts.failedCount} + 1` })
          .where(eq(whatsappBroadcasts.id, row.broadcastId));
        suppressedCount += 1;
        continue;
      }

      if (suppressed.has(normalizePhone(row.phone) ?? row.phone)) {
        // Not a failure — nothing went wrong, we simply must not send.
        // Marked failed with a plain reason so the broadcast can finish
        // and the count on screen explains itself.
        await db
          .update(whatsappBroadcastRecipients)
          .set({
            status: "failed",
            errorMessage: "Opted out of WhatsApp messages.",
          })
          .where(eq(whatsappBroadcastRecipients.id, row.recipientId));
        await db
          .update(whatsappBroadcasts)
          .set({ failedCount: sql`${whatsappBroadcasts.failedCount} + 1` })
          .where(eq(whatsappBroadcasts.id, row.broadcastId));
        suppressedCount += 1;
        continue;
      }

      const sendingTemplate = row.variant === "b" && row.templateNameB ? row.templateNameB : row.templateName;
      const phoneKey = normalizePhone(row.phone) ?? row.phone;
      const earlier = gotByBroadcast.get(row.broadcastId)?.get(phoneKey);
      if (!row.allowRepeat && (earlier || sentThisBatch.has(`${phoneKey}|${row.templateName}`))) {
        // Not a failure either: the number already has this message, and sending it again
        // would cost money for nothing. Same handling as an opt-out.
        await db
          .update(whatsappBroadcastRecipients)
          .set({
            status: "failed",
            errorMessage: `Skipped: this number already received this message${earlier ? ` on ${describeWhen(earlier)}` : " from another broadcast just now"}.`,
          })
          .where(eq(whatsappBroadcastRecipients.id, row.recipientId));
        await db
          .update(whatsappBroadcasts)
          .set({ failedCount: sql`${whatsappBroadcasts.failedCount} + 1` })
          .where(eq(whatsappBroadcasts.id, row.broadcastId));
        suppressedCount += 1;
        continue;
      }

      // One institute number, so a lead with no counsellor is no longer a
      // reason a broadcast can't reach them.
      if (!phoneNumberId)
        throw new Error(
          "No WhatsApp number is connected — see Settings → Integrations → WhatsApp.",
        );

      const waMessageId = await sendTemplateMessage(
        phoneNumberId,
        accessToken,
        row.phone,
        row.variant === "b" && row.templateNameB ? row.templateNameB : row.templateName,
        row.variant === "b" && row.templateNameB ? (row.templateLanguageB ?? "en_US") : row.templateLanguage,
        // This recipient's own values, worked out when the audience was
        // snapshotted. `bodyParam` is the pre-personalisation column and
        // is still read for broadcasts composed before per-recipient
        // values existed, so nothing sent back then changes meaning.
        row.params && row.params.length > 0
          ? row.params
          : row.bodyParam
            ? [row.bodyParam]
            : undefined,
        // Uploaded once when the broadcast was composed; the same id goes
        // to every recipient. Only sent when the operator actually
        // attached one — Meta rejects a header component on a template
        // whose header is text.
        row.headerMediaId && isHeaderKind(row.headerMediaKind)
          ? { kind: row.headerMediaKind, mediaId: row.headerMediaId, filename: row.headerMediaKind === "document" ? (row.headerMediaFilename ?? undefined) : undefined }
          : undefined,
      );

      // Into the person's chat, so a counsellor can see what was sent and what a reply answers.
      await recordOutboundTemplate({
        leadId: row.leadId,
        phone: row.phone,
        fromPhone: phoneNumberId,
        templateName: sendingTemplate,
        language: row.variant === "b" && row.templateNameB ? (row.templateLanguageB ?? "en_US") : row.templateLanguage,
        params: row.params && row.params.length > 0 ? row.params : row.bodyParam ? [row.bodyParam] : [],
        waMessageId,
        origin: `Broadcast · ${row.broadcastName}`,
      });
      await recordTemplateSend({ phone: row.phone, templateName: sendingTemplate, source: "broadcast", sourceId: row.broadcastId, waMessageId });
      sentThisBatch.add(`${phoneKey}|${row.templateName}`);
      await db
        .update(whatsappBroadcastRecipients)
        .set({ status: "sent", waMessageId, sentAt: new Date() })
        .where(eq(whatsappBroadcastRecipients.id, row.recipientId));
      await db
        .update(whatsappBroadcasts)
        .set({ sentCount: sql`${whatsappBroadcasts.sentCount} + 1` })
        .where(eq(whatsappBroadcasts.id, row.broadcastId));
      sent++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await db
        .update(whatsappBroadcastRecipients)
        .set({ status: "failed", errorMessage: message })
        .where(eq(whatsappBroadcastRecipients.id, row.recipientId));
      await db
        .update(whatsappBroadcasts)
        .set({ failedCount: sql`${whatsappBroadcasts.failedCount} + 1` })
        .where(eq(whatsappBroadcasts.id, row.broadcastId));
      failed++;
    }
  }

  for (const broadcastId of touchedBroadcastIds) {
    const [remaining] = await db
      .select({ count: sql<number>`count(*)` })
      .from(whatsappBroadcastRecipients)
      .where(
        and(
          eq(whatsappBroadcastRecipients.broadcastId, broadcastId),
          eq(whatsappBroadcastRecipients.status, "queued"),
        ),
      );
    if (Number(remaining.count) === 0) {
      await db
        .update(whatsappBroadcasts)
        .set({ status: "completed", completedAt: new Date() })
        .where(eq(whatsappBroadcasts.id, broadcastId));
    }
  }

  // Automation flows advance on this cron too.
  //
  // They have their own route (/api/cron/whatsapp-flows), which is where
  // this belongs and where a dedicated cron should point. It is called
  // from here because AFD's hosting plan allows one cron a day at most
  // and every slot is already spoken for — a flow engine with no
  // schedule at all would be worse. Runs are guarded by their own
  // `wake_at`, so running them from here changes nothing except how
  // often they get the chance.
  //
  // It never throws into the broadcast sweep: a broken flow must not
  // stop a campaign going out.
  let flowsAdvanced = 0;
  try {
    flowsAdvanced = (await advanceRuns()).advanced;
  } catch {
    flowsAdvanced = -1;
  }

  // Anything the webhook could not fetch inline — videos, documents, and
  // anything that failed the first time. Oldest first, because Meta
  // deletes inbound media after thirty days and the oldest pending item
  // is always the one closest to being lost for good.
  const media = await downloadPendingMedia();

  return NextResponse.json({
    media,
    started: promoted.length,
    processed: rows.length,
    sent,
    failed,
    suppressed: suppressedCount,
    flowsAdvanced,
  });
}

/**
 * Wrapped so a failure is recorded and emailed rather than disappearing
 * into a 500 that nobody looks at. It re-throws afterwards on purpose:
 * the platform's own retry and alerting depend on the route genuinely
 * failing, and swallowing it here would make a broken job look healthy.
 */
export async function GET(request: Request) {
  return reportingFailures("cron:whatsapp-broadcast-sweep", () => run(request));
}
