import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import { mediaLabel } from "./media-label";
import { readableMessage } from "./placeholders";

/**
 * The WhatsApp inbox: one row per lead somebody has exchanged messages
 * with, newest activity first.
 *
 * Who sees which threads is not decided here. `whatsapp_messages` RLS
 * (`whatsapp.read`, own/center/all) already scopes every row to the
 * caller through its lead, so a counsellor's inbox is their own leads and
 * a centre head's is their centre's — the same boundary as the leads
 * list, enforced in the same place. There is no "whose inbox" switch to
 * get wrong.
 *
 * Threads are assembled from the message rows rather than stored: a
 * `whatsapp_threads` table would be a second source of truth for "what
 * was the last message", and the only thing it would buy at AFD's volume
 * is a join.
 */

/** How many recent messages to scan when assembling the list. Well past a year of AFD's traffic; the newest thread is never off the end. */
const MESSAGE_SCAN_LIMIT = 3000;

export interface WhatsAppThreadSummary {
  /** Stable id for the thread — a lead id, or the contact's number when nobody in the CRM has it. */
  key: string;
  /** Null when the reply came from a number that isn't a lead yet. */
  leadId: string | null;
  /** The lead's name, or the bare number when there is no lead. */
  leadName: string;
  /** E.164, as stored. */
  phone: string;
  assignedTo: string | null;
  counsellorName: string | null;
  /** Which of our numbers the thread is on; null is the institute's API number (see migration 0093). */
  numberId: string | null;
  lastMessageAt: string;
  lastDirection: "inbound" | "outbound";
  /** Already flattened for display: a media or template message has no body of its own. */
  lastMessagePreview: string;
  /** The lead wrote last, so somebody owes them a reply. A resolved conversation does not count. */
  awaitingReply: boolean;
  messageCount: number;
  /** When they last wrote to us: the 24-hour reply window runs from here. */
  lastInboundAt: string | null;
  /** Somebody marked it done and they have not written since. */
  resolved: boolean;
  labelIds: string[];
}

interface MessageRow {
  lead_id: string | null;
  number_id: string | null;
  from_phone: string;
  to_phone: string | null;
  direction: "inbound" | "outbound";
  message_type: "text" | "template" | "media" | "system";
  body: string | null;
  template_name: string | null;
  media_mime_type: string | null;
  occurred_at: string;
}

/**
 * The other person's number on a message: who wrote it when it came in, who it
 * was sent to when it went out. An outbound row's `from_phone` is OUR number,
 * so keying a conversation on `from_phone` alone dropped every reply we sent
 * to somebody who is not a lead (they were filed under our own number and the
 * conversation showed only their side).
 */
export function contactPhoneOf(row: { direction: "inbound" | "outbound"; from_phone: string; to_phone: string | null }): string {
  return row.direction === "outbound" ? (row.to_phone ?? row.from_phone) : row.from_phone;
}

function preview(raw: MessageRow): string {
  const shown = readableMessage({ messageType: raw.message_type, body: raw.body });
  const row = { ...raw, message_type: shown.messageType as MessageRow["message_type"], body: shown.body };
  if (row.message_type === "system") return (row.body ?? "").replace(/\s+/g, " ").trim() || "WhatsApp system notice";
  if (row.message_type === "media") {
    const caption = (row.body ?? "").replace(/\s+/g, " ").trim();
    return caption ? `${mediaLabel(row.media_mime_type)} · ${caption}` : mediaLabel(row.media_mime_type);
  }
  if (row.message_type === "template") {
    // What the message actually said when we have it; the template's name only as a fallback.
    const said = (row.body ?? "").replace(/\s+/g, " ").trim();
    return said ? said : `Template: ${row.template_name ?? "sent"}`;
  }
  return (row.body ?? "").replace(/\s+/g, " ").trim() || "(empty message)";
}

/**
 * Which inbox is asking.
 *
 * `api` is the institute's broadcast number — campaign replies, and
 * every message written before migration 0093, when it was the only
 * number there was. `coexistence` is a counsellor's own handset.
 *
 * Passed as the set of number ids rather than a mode string so the caller
 * does the one configuration read and this stays a single query. An
 * empty set with `includeUnassigned` is the API inbox before any
 * Coexistence number exists, which is where AFD is today.
 */
export interface ThreadScope {
  numberIds: string[];
  /** True for the API inbox: rows with no number are its by definition. */
  includeUnassigned: boolean;
}

/** Restricts a `whatsapp_messages` query to the numbers of one inbox (API, or counsellors' own). Shared so the list and the open conversation always agree on what belongs to which inbox. */
export function applyThreadScope<T extends { or(filter: string): T; in(column: string, values: string[]): T; is(column: string, value: null): T }>(
  query: T,
  scope: ThreadScope | undefined,
): T | null {
  if (!scope) return query;
  const quoted = scope.numberIds.join(",");
  if (scope.numberIds.length > 0 && scope.includeUnassigned) return query.or(`number_id.in.(${quoted}),number_id.is.null`);
  if (scope.numberIds.length > 0) return query.in("number_id", scope.numberIds);
  if (scope.includeUnassigned) return query.is("number_id", null);
  return null;
}

export async function getWhatsAppThreads(
  supabase: SupabaseClient,
  scope?: ThreadScope,
): Promise<WhatsAppThreadSummary[]> {
  let query = supabase
    .from("whatsapp_messages")
    .select("lead_id, number_id, from_phone, to_phone, direction, message_type, body, template_name, media_mime_type, occurred_at")
    .is("deleted_at", null);

  /*
    No scope means every thread, which is what the dashboard counts and
    what this did before there were two inboxes.

    With one, the filter is "these numbers" plus, for the API inbox, the
    rows that name no number at all. PostgREST cannot express "in this
    list OR null" in a single `.in()`, so it goes through `.or()` — and
    an empty list would make `in.()` a syntax error, hence the branch.
  */
  if (scope) {
    const quoted = scope.numberIds.join(",");
    if (scope.numberIds.length > 0 && scope.includeUnassigned) {
      query = query.or(`number_id.in.(${quoted}),number_id.is.null`);
    } else if (scope.numberIds.length > 0) {
      query = query.in("number_id", scope.numberIds);
    } else if (scope.includeUnassigned) {
      query = query.is("number_id", null);
    } else {
      // A Coexistence inbox with no Coexistence numbers. Nothing can
      // match, and asking the database to prove it is a wasted round trip.
      return [];
    }
  }

  const { data: messageRows } = await query
    .order("occurred_at", { ascending: false })
    .limit(MESSAGE_SCAN_LIMIT)
    .returns<MessageRow[]>();

  const messages = messageRows ?? [];
  if (messages.length === 0) return [];

  // A thread is keyed by the lead when there is one, and by the contact's
  // own number when there isn't — a reply from somebody nobody has
  // entered yet is still one conversation, and losing it would be losing
  // the only record that they answered.
  const threadKey = (row: MessageRow): string =>
    row.lead_id ? `lead:${row.lead_id}` : `phone:${contactPhoneOf(row)}`;

  // Rows arrive newest first, so the first one seen for a thread is its
  // latest message and everything after it is history.
  const latest = new Map<string, MessageRow>();
  const counts = new Map<string, number>();
  const lastInbound = new Map<string, string>();
  for (const row of messages) {
    const key = threadKey(row);
    if (!latest.has(key)) latest.set(key, row);
    if (row.direction === "inbound" && !lastInbound.has(key)) lastInbound.set(key, row.occurred_at);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const leadIds = Array.from(
    new Set(messages.map((row) => row.lead_id).filter((id): id is string => id !== null)),
  );
  const { data: leadRows } =
    leadIds.length > 0
      ? await supabase
          .from("leads")
          .select("id, student_name, primary_phone, assigned_to")
          .in("id", leadIds)
          .is("deleted_at", null)
          .returns<
            Array<{
              id: string;
              student_name: string;
              primary_phone: string;
              assigned_to: string | null;
            }>
          >()
      : { data: [] };

  const leadById = new Map((leadRows ?? []).map((lead) => [lead.id, lead]));

  // `profiles` is only readable to whoever holds users.manage, so a
  // counsellor gets their own name and nothing else. That is fine: their
  // inbox is their own threads anyway, and a missing name renders as a
  // dash rather than as a uuid.
  const ownerIds = Array.from(
    new Set((leadRows ?? []).map((lead) => lead.assigned_to).filter((id): id is string => !!id)),
  );
  const nameById = new Map<string, string>();
  if (ownerIds.length > 0) {
    const { data: profileRows } = await supabase
      .from("profiles")
      .select("id, full_name")
      .in("id", ownerIds)
      .returns<Array<{ id: string; full_name: string }>>();
    for (const profile of profileRows ?? []) nameById.set(profile.id, profile.full_name);
  }

  const threads = Array.from(latest.entries())
    .map(([key, message]): WhatsAppThreadSummary | null => {
      const lead = message.lead_id ? leadById.get(message.lead_id) : undefined;
      // A message whose lead is soft-deleted simply isn't a thread any
      // more; an unmatched one has no lead by design and stays.
      if (message.lead_id && !lead) return null;
      return {
        key,
        leadId: lead?.id ?? null,
        leadName: lead?.student_name ?? contactPhoneOf(message),
        phone: lead?.primary_phone ?? contactPhoneOf(message),
        assignedTo: lead?.assigned_to ?? null,
        counsellorName: lead?.assigned_to ? (nameById.get(lead.assigned_to) ?? null) : null,
        numberId: message.number_id,
        lastMessageAt: message.occurred_at,
        lastDirection: message.direction,
        lastMessagePreview: preview(message),
        awaitingReply: message.direction === "inbound",
        messageCount: counts.get(key) ?? 0,
        lastInboundAt: lastInbound.get(key) ?? null,
        resolved: false,
        labelIds: [],
      };
    })
    .filter((thread): thread is WhatsAppThreadSummary => thread !== null)
    .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));

  // Status and labels live beside the messages, keyed by number.
  const phones = [...new Set(threads.map((t) => t.phone))];
  const [{ data: states }, { data: labelRows }] = await Promise.all([
    supabase.from("whatsapp_conversations").select("phone, status, resolved_at").in("phone", phones).returns<Array<{ phone: string; status: string; resolved_at: string | null }>>(),
    supabase.from("whatsapp_conversation_labels").select("phone, label_id").in("phone", phones).returns<Array<{ phone: string; label_id: string }>>(),
  ]);
  const stateBy = new Map((states ?? []).map((r) => [r.phone, r]));
  const labelsBy = new Map<string, string[]>();
  for (const r of labelRows ?? []) labelsBy.set(r.phone, [...(labelsBy.get(r.phone) ?? []), r.label_id]);
  for (const t of threads) {
    const st = stateBy.get(t.phone);
    // Resolved only until they write again: a new message from them reopens it.
    t.resolved = Boolean(st && st.status === "resolved" && st.resolved_at && (!t.lastInboundAt || t.lastInboundAt <= st.resolved_at));
    if (t.resolved) t.awaitingReply = false;
    t.labelIds = labelsBy.get(t.phone) ?? [];
  }
  return threads;
}
