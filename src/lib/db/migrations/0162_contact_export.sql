-- Downloading a whole database list as a spreadsheet.
--
-- Kept apart from contact.read on purpose: a counsellor can look at the
-- database (numbers masked) without being able to carry all of it away in one
-- file. Granted to admin and co-admin only; everything is an ordinary
-- editable grant afterwards.
INSERT INTO permissions (code, label, category, description) VALUES
  ('contact.export', 'Download databases as Excel', 'Contacts',
   'Download any list in the contact database as an Excel file. Always audited. Full phone numbers are included only for people who may also reveal phone numbers.')
ON CONFLICT (code) DO NOTHING;--> statement-breakpoint

INSERT INTO role_permissions (role_id, permission_code, scope)
SELECT r.id, 'contact.export', 'all'
FROM roles r
WHERE r.code IN ('admin', 'co_admin')
ON CONFLICT (role_id, permission_code) DO NOTHING;
