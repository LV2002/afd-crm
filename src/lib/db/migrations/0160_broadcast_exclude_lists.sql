-- A broadcast can leave out anyone who is on certain database lists, however
-- they came to be in the audience. Recorded on the broadcast so the sweep can
-- ask again at send time (somebody can be added to the excluded list between
-- composing and sending) and so "why did X not get it" can be answered later.
ALTER TABLE "whatsapp_broadcasts" ADD COLUMN IF NOT EXISTS "exclude_list_ids" uuid[];
