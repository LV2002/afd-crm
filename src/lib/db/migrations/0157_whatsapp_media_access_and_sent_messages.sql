-- 1. WhatsApp media can be viewed.
--
-- Inbound photos, voice notes and documents are stored in the private
-- attachments bucket under 'whatsapp/<lead id or "unmatched">/<message id>/<file>'.
-- The bucket's object policies (migration 0031) only recognise keys that start
-- 'lead/' or 'student/', so NOBODY could ever mint a signed URL for a WhatsApp
-- file: the chat showed "Could not load the image" for a file that had
-- downloaded perfectly well. These policies let a person read a WhatsApp file
-- exactly when they can read the message it belongs to, by asking whatsapp_messages
-- (whose own row-level policy then decides), so access is the same as seeing the
-- message and not a second rule to keep in step.
--
-- Guarded on the storage schema existing, like 0031 and 0064: a plain local
-- Postgres has none.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'storage') THEN
    RAISE NOTICE 'storage schema not present (local Postgres) - skipping WhatsApp media policies';
    RETURN;
  END IF;

  EXECUTE $pol$ DROP POLICY IF EXISTS attachments_objects_select_whatsapp ON storage.objects $pol$;
  EXECUTE $pol$ DROP POLICY IF EXISTS attachments_objects_insert_whatsapp ON storage.objects $pol$;
  EXECUTE $pol$ DROP POLICY IF EXISTS attachments_objects_update_whatsapp ON storage.objects $pol$;

  -- A CASE so the uuid cast is only attempted on a segment that looks like one.
  EXECUTE $pol$
    CREATE POLICY attachments_objects_select_whatsapp ON storage.objects FOR SELECT
      TO authenticated
      USING (
        bucket_id = 'attachments'
        AND (storage.foldername(name))[1] = 'whatsapp'
        AND CASE WHEN (storage.foldername(name))[3] ~ '^[0-9a-f-]{36}$'
                 THEN EXISTS (SELECT 1 FROM public.whatsapp_messages m WHERE m.id = ((storage.foldername(name))[3])::uuid)
                 ELSE false END
      )
  $pol$;
  EXECUTE $pol$
    CREATE POLICY attachments_objects_insert_whatsapp ON storage.objects FOR INSERT
      TO authenticated
      WITH CHECK (
        bucket_id = 'attachments'
        AND (storage.foldername(name))[1] = 'whatsapp'
        AND CASE WHEN (storage.foldername(name))[3] ~ '^[0-9a-f-]{36}$'
                 THEN EXISTS (SELECT 1 FROM public.whatsapp_messages m WHERE m.id = ((storage.foldername(name))[3])::uuid)
                 ELSE false END
      )
  $pol$;
  EXECUTE $pol$
    CREATE POLICY attachments_objects_update_whatsapp ON storage.objects FOR UPDATE
      TO authenticated
      USING (
        bucket_id = 'attachments'
        AND (storage.foldername(name))[1] = 'whatsapp'
        AND CASE WHEN (storage.foldername(name))[3] ~ '^[0-9a-f-]{36}$'
                 THEN EXISTS (SELECT 1 FROM public.whatsapp_messages m WHERE m.id = ((storage.foldername(name))[3])::uuid)
                 ELSE false END
      )
  $pol$;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'skipping WhatsApp media policies: %', SQLERRM;
END $$;
--> statement-breakpoint
-- 2. Which message a reply answers, and where a sent message came from.
ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "reply_to_wa_message_id" text;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD COLUMN IF NOT EXISTS "origin_label" text;--> statement-breakpoint
-- 3. Past broadcast sends, into the chats they belong in. Until now a broadcast message was
-- recorded only on the broadcast, never in the person's conversation.
INSERT INTO "whatsapp_messages" ("lead_id", "direction", "wa_message_id", "from_phone", "to_phone", "message_type", "body", "template_name", "status", "origin_label", "occurred_at")
SELECT r."lead_id", 'outbound', r."wa_message_id", 'whatsapp-api', r."phone", 'template',
       NULLIF(concat_ws(' · ', VARIADIC ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(r."params") = 'array' THEN r."params" ELSE '[]'::jsonb END))), ''),
       CASE WHEN r."variant" = 'b' AND b."template_name_b" IS NOT NULL THEN b."template_name_b" ELSE b."template_name" END,
       CASE WHEN r."read_at" IS NOT NULL THEN 'read' WHEN r."delivered_at" IS NOT NULL THEN 'delivered' ELSE 'sent' END::whatsapp_message_status,
       'Broadcast · ' || b."name",
       r."sent_at"
FROM "whatsapp_broadcast_recipients" r
JOIN "whatsapp_broadcasts" b ON b."id" = r."broadcast_id"
WHERE r."status" = 'sent' AND r."wa_message_id" IS NOT NULL AND r."sent_at" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "whatsapp_messages" m WHERE m."wa_message_id" = r."wa_message_id");
