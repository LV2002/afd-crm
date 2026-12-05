-- A broadcast message Meta accepted and then could not deliver.
--
-- Meta answers a send with a message id before it has tried to deliver, so most
-- failures (not on WhatsApp, the marketing frequency cap, a paused template)
-- arrive later as a status update. The webhook told the chat and the
-- automations but never the broadcast, so the recipient stayed "sent" for ever,
-- with no reason. `failed_at` and `error_message` record it.
ALTER TABLE "whatsapp_broadcast_recipients" ADD COLUMN IF NOT EXISTS "failed_at" timestamp with time zone;--> statement-breakpoint
-- What Meta has already told us, from the status updates the webhook stored.
UPDATE "whatsapp_broadcast_recipients" r
SET "failed_at" = we."received_at",
    "error_message" = 'Error ' || COALESCE(we."raw"->'errors'->0->>'code', '?')
                      || COALESCE(' (' || NULLIF(we."raw"->'errors'->0->>'title', '') || ')', '')
FROM "webhook_events" we
WHERE we."source" = 'whatsapp'
  AND r."wa_message_id" IS NOT NULL
  AND we."external_id" = 'status:' || r."wa_message_id" || ':failed'
  AND r."failed_at" IS NULL;
