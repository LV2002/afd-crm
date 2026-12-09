-- One bank credit that is really several students' late-fee fines.
--
-- The bank shows ONE line, so the books keep ONE entry for it (the line and the
-- entry pair one to one, and reconciliation depends on that). Who owed how much
-- of it lives here: one row per student, adding up to the entry's amount.
--
-- Append-only like the ledger it hangs off: no update or delete policy for
-- anybody. A wrong split is corrected by reversing the entry.
create table if not exists finance_entry_students (
  id uuid primary key default gen_random_uuid(),
  transaction_id uuid not null references finance_transactions(id) on delete restrict,
  student_id uuid references students(id) on delete set null,
  -- Denormalised, as on the ledger, so it reads without a join and survives a
  -- student being removed.
  student_name text not null,
  amount_paise bigint not null,
  created_at timestamptz not null default now(),
  constraint finance_entry_students_amount_check check (amount_paise > 0)
);--> statement-breakpoint

create index if not exists finance_entry_students_txn_idx on finance_entry_students (transaction_id);--> statement-breakpoint
create index if not exists finance_entry_students_student_idx on finance_entry_students (student_id);--> statement-breakpoint

alter table finance_entry_students enable row level security;--> statement-breakpoint
drop policy if exists finance_entry_students_select on finance_entry_students;--> statement-breakpoint
create policy finance_entry_students_select on finance_entry_students for select to authenticated
  using (exists (
    select 1 from finance_transactions t
    where t.id = finance_entry_students.transaction_id
      and private.can_access_center('finance.read', t.center_id, null)
  ));
