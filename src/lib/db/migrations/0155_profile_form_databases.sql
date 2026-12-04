-- Databases that fill themselves from student profile forms.
--
-- A list can be "automatic": the students of one batch, the parents of one
-- batch, or the one list art teachers go into. The role says what goes in and
-- batch_id says which batch. Membership remembers which lead put a person
-- there, so when a student leaves the batch their parents can leave the list
-- without touching anybody added any other way.
ALTER TABLE "contact_lists" ADD COLUMN IF NOT EXISTS "auto_role" text;
--> statement-breakpoint
ALTER TABLE "contact_lists" ADD COLUMN IF NOT EXISTS "batch_id" uuid;
--> statement-breakpoint
ALTER TABLE "contact_lists" DROP CONSTRAINT IF EXISTS "contact_lists_auto_role_check";
--> statement-breakpoint
ALTER TABLE "contact_lists" ADD CONSTRAINT "contact_lists_auto_role_check" CHECK ("auto_role" IS NULL OR "auto_role" IN ('students', 'parents', 'art_teachers'));
--> statement-breakpoint
ALTER TABLE "contact_lists" DROP CONSTRAINT IF EXISTS "contact_lists_batch_id_batches_id_fk";
--> statement-breakpoint
ALTER TABLE "contact_lists" ADD CONSTRAINT "contact_lists_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "contact_lists_auto_batch_uq" ON "contact_lists" ("auto_role", "batch_id") WHERE "auto_role" IN ('students', 'parents') AND "archived_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "contact_lists_art_teachers_uq" ON "contact_lists" ("auto_role") WHERE "auto_role" = 'art_teachers' AND "archived_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "contact_list_members" ADD COLUMN IF NOT EXISTS "source_lead_id" uuid;
--> statement-breakpoint
ALTER TABLE "contact_list_members" DROP CONSTRAINT IF EXISTS "contact_list_members_source_lead_id_leads_id_fk";
--> statement-breakpoint
ALTER TABLE "contact_list_members" ADD CONSTRAINT "contact_list_members_source_lead_id_leads_id_fk" FOREIGN KEY ("source_lead_id") REFERENCES "public"."leads"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "contact_members_source_lead_idx" ON "contact_list_members" ("source_lead_id") WHERE "source_lead_id" IS NOT NULL;
--> statement-breakpoint
-- When this lead's profile-form contacts were last put on the right databases. The daily sync only
-- looks again at leads whose own record or enrolment changed since.
ALTER TABLE "leads" ADD COLUMN IF NOT EXISTS "profile_contacts_synced_at" timestamp with time zone;
