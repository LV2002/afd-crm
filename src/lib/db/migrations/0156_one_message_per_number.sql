-- One WhatsApp template message per number.
--
-- A ledger of every template message sent, by number and template, so a
-- broadcast or an automation can see that this number already got this
-- message — whichever list, lead record or automation it came through — and
-- not pay to send it again. Append-only; read and written by server code on
-- the direct connection only.
CREATE TABLE IF NOT EXISTS "whatsapp_template_sends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"phone" text NOT NULL,
	"template_name" text NOT NULL,
	"source" text NOT NULL,
	"source_id" uuid,
	"wa_message_id" text,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "whatsapp_template_sends_lookup_idx" ON "whatsapp_template_sends" USING btree ("phone", "template_name", "sent_at" DESC);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_template_sends_message_uq" ON "whatsapp_template_sends" USING btree ("wa_message_id") WHERE "wa_message_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_template_sends" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
-- How long a number is left alone after it has had a template. 0 turns the check off.
ALTER TABLE "whatsapp_chat_rules" ADD COLUMN IF NOT EXISTS "repeat_window_days" integer DEFAULT 90 NOT NULL;--> statement-breakpoint
-- A broadcast sent on purpose to people who already had the template ("send it again anyway").
ALTER TABLE "whatsapp_broadcasts" ADD COLUMN IF NOT EXISTS "allow_repeat" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- What broadcasts already sent, so the check works from day one and not only for what is sent from now on.
INSERT INTO "whatsapp_template_sends" ("phone", "template_name", "source", "source_id", "wa_message_id", "sent_at")
SELECT r."phone",
       CASE WHEN r."variant" = 'b' AND b."template_name_b" IS NOT NULL THEN b."template_name_b" ELSE b."template_name" END,
       'broadcast', b."id", r."wa_message_id", r."sent_at"
FROM "whatsapp_broadcast_recipients" r
JOIN "whatsapp_broadcasts" b ON b."id" = r."broadcast_id"
WHERE r."status" = 'sent' AND r."sent_at" IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- And template messages already sent to leads (automations and hand-sent), from the chat history.
INSERT INTO "whatsapp_template_sends" ("phone", "template_name", "source", "source_id", "wa_message_id", "sent_at")
SELECT m."to_phone", m."template_name", 'history', NULL, m."wa_message_id", m."created_at"
FROM "whatsapp_messages" m
WHERE m."direction" = 'outbound' AND m."message_type" = 'template'
  AND m."template_name" IS NOT NULL AND m."to_phone" IS NOT NULL AND m."status" <> 'failed'
ON CONFLICT DO NOTHING;
