-- When a lead's details were last filled in from their student profile form.
-- The form is applied ONCE: the student's own name replaces whatever was typed at
-- the enquiry, and the lead's blank details are filled in. After that the
-- counsellor owns the record again, so a later rename is never undone.
ALTER TABLE "leads" ADD COLUMN IF NOT EXISTS "profile_form_applied_at" timestamp with time zone;
