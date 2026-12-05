import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import { applyThreadScope, type ThreadScope } from "./get-threads";
import { readableMessage } from "./placeholders";

export interface WhatsAppThreadMessage {
  id: string;
  /** Meta's id for it, so a reply that says which message it answers can be matched back to this one. */
  waMessageId: string | null;
  /** The wa_message_id of the message this one is a reply to, when they swipe-replied or tapped a template button. */
  replyToWaMessageId: string | null;
  /** "Broadcast · <name>" / "Automation · <name>" for something we sent without a person typing it. */
  originLabel: string | null;
  direction: "inbound" | "outbound";
  messageType: "text" | "template" | "media" | "system";
  body: string | null;
  templateName: string | null;
  mediaId: string | null;
  mediaMimeType: string | null;
  /** Set once the bytes have been fetched from Meta into our own bucket. */
  mediaStoragePath: string | null;
  mediaFilename: string | null;
  /** Why the fetch failed, when it did — better on screen than a blank space. */
  mediaError: string | null;
  status: "queued" | "sent" | "delivered" | "read" | "failed" | "received";
  errorMessage: string | null;
  occurredAt: string;
}

interface MessageRow {
  id: string;
  wa_message_id: string | null;
  reply_to_wa_message_id: string | null;
  origin_label: string | null;
  direction: "inbound" | "outbound";
  message_type: "text" | "template" | "media" | "system";
  body: string | null;
  template_name: string | null;
  media_id: string | null;
  media_mime_type: string | null;
  media_storage_path: string | null;
  media_filename: string | null;
  media_error: string | null;
  status: "queued" | "sent" | "delivered" | "read" | "failed" | "received";
  error_message: string | null;
  occurred_at: string;
}

/** RLS (`whatsapp_messages_select`, `whatsapp.read` scoped) does the actual visibility enforcement — an empty result for a lead this user can't see is indistinguishable from "no messages yet," which is the correct behaviour for a panel embedded on a page RLS already gated access to. */
export async function getWhatsAppThread(
  supabase: SupabaseClient,
  leadId: string,
  /** The inbox being read: only that inbox's numbers' messages are shown, so the API chat and a counsellor's own chat with the same person stay separate. */
  scope?: ThreadScope,
): Promise<WhatsAppThreadMessage[]> {
  const base = supabase
    .from("whatsapp_messages")
    .select(THREAD_COLUMNS)
    .eq("lead_id", leadId)
    .is("deleted_at", null);
  const scoped = applyThreadScope(base, scope);
  if (!scoped) return [];
  const { data } = await scoped.order("occurred_at", { ascending: true }).returns<MessageRow[]>();

  return (data ?? []).map(toThreadMessage);
}

const THREAD_COLUMNS =
  "id, wa_message_id, reply_to_wa_message_id, origin_label, direction, message_type, body, template_name, media_id, media_mime_type, media_storage_path, media_filename, media_error, status, error_message, occurred_at";

function toThreadMessage(row: MessageRow): WhatsAppThreadMessage {
  return readableMessage({
    id: row.id,
    waMessageId: row.wa_message_id,
    replyToWaMessageId: row.reply_to_wa_message_id,
    originLabel: row.origin_label,
    direction: row.direction,
    messageType: row.message_type,
    body: row.body,
    templateName: row.template_name,
    mediaId: row.media_id,
    mediaMimeType: row.media_mime_type,
    mediaStoragePath: row.media_storage_path,
    mediaFilename: row.media_filename,
    mediaError: row.media_error,
    status: row.status,
    errorMessage: row.error_message,
    occurredAt: row.occurred_at,
  });
}

/**
 * The same thread, for a reply that matched no lead.
 *
 * Keyed by the contact's number because there is nothing else to key it
 * by: this number sends the institute's marketing and AFD's enquiries
 * arrive elsewhere, so somebody who replies without being in the CRM is
 * a real conversation with no record attached. Readable only by whoever
 * runs campaigns — see migration 0042; RLS, not this function, is what
 * enforces that.
 */
export async function getWhatsAppThreadByPhone(
  supabase: SupabaseClient,
  phone: string,
  scope?: ThreadScope,
): Promise<WhatsAppThreadMessage[]> {
  // Both directions: what they wrote (their number is `from_phone`) AND what we
  // sent them (their number is `to_phone`). Reading `from_phone` alone showed
  // only their side, which is why replies "disappeared" from these chats.
  const forms = [phone, phone.replace(/^\+/, "")];
  const base = supabase
    .from("whatsapp_messages")
    .select(THREAD_COLUMNS)
    .is("lead_id", null)
    .or(`from_phone.in.(${forms.join(",")}),to_phone.in.(${forms.join(",")})`)
    .is("deleted_at", null);
  const scoped = applyThreadScope(base, scope);
  if (!scoped) return [];
  const { data } = await scoped.order("occurred_at", { ascending: true }).returns<MessageRow[]>();

  return (data ?? []).map(toThreadMessage);
}

const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Meta's rule, expressed once: a free-form reply is accepted only within
 * 24 hours of the other person's last message. Pure, so the boundary can
 * be tested without a database and without waiting a day.
 *
 * Null means they have never written to us, which is not the same as the
 * window having closed but has the same answer — no free-form send.
 */
export function isWithinWindow(lastInboundAt: string | Date | null, now = new Date()): boolean {
  if (lastInboundAt === null) return false;
  const at = lastInboundAt instanceof Date ? lastInboundAt : new Date(lastInboundAt);
  if (Number.isNaN(at.getTime())) return false;
  return now.getTime() - at.getTime() < WINDOW_MS;
}

/**
 * Whether a free-form text reply is currently allowed — Meta's 24-hour
 * customer service window, opened by the lead's most recent inbound
 * message. Outside it, only a template send is accepted by the Cloud API.
 *
 * ## The window belongs to a number pair, not to a person
 *
 * This is the part that is easy to get wrong and expensive to discover.
 * A student messaging the institute's broadcast number opens a window
 * **on that number**. It does not open one on the counsellor's own
 * handset number — as far as Meta is concerned those are two different
 * conversations with two different businesses.
 *
 * Since a counsellor's reply now always leaves from their own number
 * (see `sender-number.ts`), the question this has to answer is "has this
 * person written to *that* number in the last 24 hours", and `numberId`
 * is how the caller says which. Answering the looser question would mean
 * the composer invites somebody to type a reply that Meta then refuses —
 * the one failure worth paying a query to avoid.
 *
 * `undefined` keeps the old behaviour of asking about any number, which
 * is what a read-only view of the whole thread wants.
 */
export async function isWithinCustomerServiceWindow(
  supabase: SupabaseClient,
  leadId: string,
  numberId?: string | null,
): Promise<boolean> {
  let query = supabase
    .from("whatsapp_messages")
    .select("occurred_at")
    .eq("lead_id", leadId)
    .eq("direction", "inbound");

  if (numberId !== undefined) {
    query = numberId === null ? query.is("number_id", null) : query.eq("number_id", numberId);
  }

  const { data } = await query
    .order("occurred_at", { ascending: false })
    .limit(1)
    .maybeSingle<{ occurred_at: string }>();

  return isWithinWindow(data?.occurred_at ?? null);
}

/**
 * The same question for a thread that has no lead.
 *
 * Keyed on the contact's number and `lead_id is null`, which is exactly
 * how the unmatched thread itself is assembled — so the window the
 * composer is told about is the window of the messages on screen. Once a
 * thread is converted its rows carry a lead and the function above is
 * the one that applies.
 */
export async function isWithinCustomerServiceWindowForPhone(
  supabase: SupabaseClient,
  phone: string,
  numberId?: string | null,
): Promise<boolean> {
  let query = supabase
    .from("whatsapp_messages")
    .select("occurred_at")
    .is("lead_id", null)
    .eq("from_phone", phone)
    .eq("direction", "inbound");

  if (numberId !== undefined) {
    query = numberId === null ? query.is("number_id", null) : query.eq("number_id", numberId);
  }

  const { data } = await query
    .order("occurred_at", { ascending: false })
    .limit(1)
    .maybeSingle<{ occurred_at: string }>();

  return isWithinWindow(data?.occurred_at ?? null);
}
