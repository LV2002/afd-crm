"use server";

import { eq } from "drizzle-orm";

import { can, getCurrentUser, scopeFor } from "@/lib/auth/session";
import { db } from "@/lib/db/client";
import { leads, whatsappMessages } from "@/lib/db/schema";
import { createSignedUrl } from "@/lib/storage/attachments";
import { downloadMessageMedia } from "@/lib/whatsapp/inbound-media";
import { createClient } from "@/lib/supabase/server";

/**
 * A five-minute link to one inbound file.
 *
 * The bucket is private, so this is the only way the bytes are reachable
 * — and because it runs on the direct client to join the message to its
 * lead, the access check RLS would have made is re-implemented here, the
 * same pattern as every other direct-client read in this codebase.
 *
 * A message with no lead (a reply from a number nobody has entered) is
 * campaign work, so it needs `whatsapp.campaign` rather than access to a
 * lead that does not exist.
 */
export async function getWhatsAppMediaUrl(
  messageId: string,
): Promise<{ url?: string; error?: string }> {
  const user = await getCurrentUser();
  if (!user || !can(user, "whatsapp.read")) {
    return { error: "You don't have permission to view this." };
  }

  const [row] = await db
    .select({
      storagePath: whatsappMessages.mediaStoragePath,
      mediaId: whatsappMessages.mediaId,
      mimeType: whatsappMessages.mediaMimeType,
      attempts: whatsappMessages.mediaAttempts,
      leadId: whatsappMessages.leadId,
      leadCenterId: leads.centerId,
      leadAssignedTo: leads.assignedTo,
    })
    .from(whatsappMessages)
    .leftJoin(leads, eq(leads.id, whatsappMessages.leadId))
    .where(eq(whatsappMessages.id, messageId));

  if (!row) return { error: "That message isn't here." };
  if (!row.storagePath && !row.mediaId) return { error: "That file isn't here." };

  if (!row.leadId) {
    if (!can(user, "whatsapp.campaign")) return { error: "That conversation isn't yours." };
  } else {
    const scope = scopeFor(user, "whatsapp.read");
    if (scope === "own" && row.leadAssignedTo !== user.id) {
      return { error: "That conversation isn't yours." };
    }
    if (
      scope === "center" &&
      (!row.leadCenterId || !user.centerIds.includes(row.leadCenterId))
    ) {
      return { error: "That conversation isn't at your centre." };
    }
  }

  const supabase = await createClient();

  // Not fetched from WhatsApp yet (a voice note or video that arrived since the last sweep, or
  // one whose earlier attempt failed): fetch it now, so opening a message always works while
  // WhatsApp still has the file. Done under this person's own session, after the checks above.
  let path = row.storagePath;
  if (!path) {
    const outcome = await downloadMessageMedia(
      { id: messageId, mediaId: row.mediaId, mediaMimeType: row.mimeType, leadId: row.leadId, attempts: row.attempts },
      { supabase },
    );
    if (!outcome.ok) {
      return { error: `Could not get it from WhatsApp${outcome.reason ? `: ${outcome.reason}` : "."} WhatsApp only keeps a file for 30 days.` };
    }
    const [fresh] = await db.select({ path: whatsappMessages.mediaStoragePath }).from(whatsappMessages).where(eq(whatsappMessages.id, messageId));
    path = fresh?.path ?? null;
  }
  if (!path) return { error: "That file isn't here." };

  const url = await createSignedUrl(supabase, path);
  return url ? { url } : { error: "Could not open that file. If this keeps happening, tell an admin (storage access)." };
}
