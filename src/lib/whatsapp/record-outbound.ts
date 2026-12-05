import { db } from "@/lib/db/client";
import { whatsappMessages } from "@/lib/db/schema";
import { findLeadByPhone } from "@/lib/identity/find-lead-by-phone";

import { renderTemplateText } from "./template-text";

/**
 * Puts a template message we sent into the person's chat.
 *
 * Broadcasts and automations for the database sent through Meta and wrote
 * nothing to the conversation, so a counsellor opening a chat could not see
 * what the institute had said, or tell what a reply was answering. Every send
 * path calls this, so the chat is a complete record.
 *
 * The message goes to the lead's conversation when the number belongs to a
 * lead (found by phone, the same match an inbound message uses) and otherwise
 * to the conversation for that number. The status webhook then ticks it
 * sent / delivered / read like any other message.
 *
 * Never allowed to fail the send it describes: the message has already left.
 */
export async function recordOutboundTemplate(input: {
  /** When the caller already knows the lead. Otherwise it is found by phone. */
  leadId?: string | null;
  /** The lead's counsellor, so the message is theirs to see as well. */
  counsellorId?: string | null;
  phone: string;
  /** The institute number it was sent from (the phone number id). */
  fromPhone: string;
  templateName: string;
  language: string;
  params: string[];
  waMessageId: string;
  /** "Broadcast · <name>" or "Automation · <name>": shown on the message so nobody has to wonder where it came from. */
  origin: string;
}): Promise<void> {
  try {
    const found = input.leadId ? null : await findLeadByPhone(input.phone);
    const leadId = input.leadId ?? found?.id ?? null;
    const rendered = await renderTemplateText(input.templateName, input.language, input.params);
    await db
      .insert(whatsappMessages)
      .values({
        leadId,
        counsellorId: input.counsellorId ?? found?.assignedTo ?? null,
        direction: "outbound",
        waMessageId: input.waMessageId,
        fromPhone: input.fromPhone,
        toPhone: input.phone,
        messageType: "template",
        templateName: input.templateName,
        body: rendered ?? (input.params.join(" · ") || null),
        status: "sent",
        originLabel: input.origin,
      })
      .onConflictDoNothing();
  } catch (error) {
    console.error("could not record an outbound template in the chat", error);
  }
}
