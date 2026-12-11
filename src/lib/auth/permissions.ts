/**
 * Single source of truth for permission primitives.
 *
 * Every row seeded into the `permissions` table comes from this list, and
 * every RLS policy / server-side guard should reference a `PermissionCode`
 * from here — never a raw string, never a role name.
 *
 * Adding a code here without a real enforcement point somewhere in the
 * codebase does nothing. Do not add "for later."
 */

export const PERMISSION_SCOPES = ["own", "center", "all"] as const;
export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

export const PERMISSION_CATEGORIES = [
  "Leads",
  "Contacts",
  "Interactions",
  "WhatsApp",
  "Enrolment",
  "Payments",
  "Finance",
  "Academics",
  "Files",
  "Reports",
  "HR",
  "Administration",
] as const;
export type PermissionCategory = (typeof PERMISSION_CATEGORIES)[number];

export interface PermissionDefinition {
  code: string;
  label: string;
  category: PermissionCategory;
  description: string;
}

export const PERMISSIONS = [
  // Leads
  {
    code: "lead.read",
    label: "View leads",
    category: "Leads",
    description: "See lead records, scoped to own/center/all.",
  },
  {
    code: "lead.create",
    label: "Create leads",
    category: "Leads",
    description: "Manually create a new lead.",
  },
  {
    code: "lead.update",
    label: "Edit leads",
    category: "Leads",
    description: "Edit lead fields, change stage and temperature.",
  },
  {
    code: "lead.delete",
    label: "Delete leads",
    category: "Leads",
    description: "Soft-delete a lead (sets deleted_at).",
  },
  {
    code: "lead.assign",
    label: "Assign leads",
    category: "Leads",
    description: "Change a lead's owner or center.",
  },
  {
    code: "lead.merge",
    label: "Merge leads",
    category: "Leads",
    description: "Merge a duplicate lead into a survivor record.",
  },
  {
    code: "lead.export",
    label: "Export leads",
    category: "Leads",
    description: "Export lead lists to CSV/XLSX. Always audited.",
  },
  {
    code: "lead.reveal_phone",
    label: "Reveal phone numbers",
    category: "Leads",
    description: "See a full, unmasked phone number. Always audited.",
  },
  {
    code: "lead.import",
    label: "Import leads",
    category: "Leads",
    description: "Bulk import leads via CSV/XLSX.",
  },

  // Interactions
  {
    code: "interaction.read",
    label: "View interactions",
    category: "Interactions",
    description: "See call/WhatsApp/note history on a lead.",
  },
  {
    code: "interaction.create",
    label: "Log interactions",
    category: "Interactions",
    description: "Log a call, note or other interaction on a lead.",
  },

  // WhatsApp
  {
    code: "whatsapp.read",
    label: "View WhatsApp threads",
    category: "WhatsApp",
    description: "Read WhatsApp conversation history for a lead.",
  },
  {
    code: "whatsapp.send",
    label: "Send WhatsApp messages",
    category: "WhatsApp",
    description: "Send an outbound WhatsApp message to a lead.",
  },
  {
    code: "whatsapp.campaign",
    label: "Use the WhatsApp API",
    category: "WhatsApp",
    description:
      "Open the WhatsApp API tab — the institute's broadcast number, its inbox, templates, broadcasts, automations and opted-out list — and reply from that number. Give it only to the people who should run it.",
  },

  // Enrolment
  {
    code: "enrolment.read",
    label: "View enrolments",
    category: "Enrolment",
    description: "See enrolment/fee records.",
  },
  {
    code: "enrolment.create",
    label: "Create enrolments",
    category: "Enrolment",
    description: "Confirm an admission and create an enrolment.",
  },
  {
    code: "enrolment.update",
    label: "Edit the fee plan",
    category: "Enrolment",
    description: "Set or correct an enrolment's fee, discount and instalment schedule.",
  },
  // Split out of enrolment.update, because the two authorities are not the
  // same one. Moving a student from Foundation to DWO, or from the Tuesday
  // batch to the Thursday one, is ordinary work for the counsellor who
  // sold it, the accounts clerk taking the money and the academics team
  // teaching them. Changing what the family owes is not: that is a
  // discount by another name, and it belongs with the people who already
  // hold the fee plan and the approval limits.
  {
    code: "enrolment.change_plan",
    label: "Change batch, mode or academic year",
    category: "Enrolment",
    description:
      "Move a confirmed admission to a different batch, mode or academic year. Does not include changing the course or the fee.",
  },
  // Split out of enrolment.change_plan, because the course is not the
  // same kind of decision as the batch.
  //
  // A batch move is scheduling: the Tuesday group filled, somebody goes
  // to Thursday, and whoever notices can do it. The course is what the
  // student is actually studying — it decides which room, which syllabus
  // and which exam they are being prepared for, and it is the one field
  // on this form that academics own outright. Accounts could change it
  // because it travelled with the batch in a single permission; now it
  // does not.
  //
  // Everyone who could change a course can still change a batch. The
  // reverse is the restriction.
  {
    code: "enrolment.change_course",
    label: "Change the course",
    category: "Enrolment",
    description:
      "Move a confirmed admission onto a different course. Academics' decision — the fee does not follow, so accounts are told and adjust it deliberately.",
  },
  // Deliberately separate from enrolment.update. Marking an admission
  // dropped removes it from the conversion numbers and stops the fee
  // being chased, so it is not the same authority as correcting a fee.
  // Not granted to counsellors out of the box — a counsellor should not
  // be able to quietly retire their own conversion — but roles are
  // ordinary editable rows, so an institute that disagrees can change it.
  {
    code: "enrolment.drop",
    label: "Mark admissions dropped",
    category: "Enrolment",
    description:
      "Record that a student left the course, and restore one marked dropped by mistake.",
  },

  // Payments
  {
    code: "payment.read",
    label: "View payments",
    category: "Payments",
    description: "See the payment ledger for an enrolment.",
  },
  {
    code: "payment.record",
    label: "Record payments",
    category: "Payments",
    description: "Record an incoming payment against an installment.",
  },
  {
    code: "payment.refund",
    label: "Process refunds",
    category: "Payments",
    description: "Record a refund as a reversal entry.",
  },
  {
    code: "discount.approve",
    label: "Approve discounts",
    category: "Payments",
    description: "Approve a discount request beyond a counsellor's authority limit.",
  },

  // Finance
  //
  // Separate from `payment.*` on purpose. Those are about ONE student's
  // fees — a counsellor can see what a lead has paid. These are about the
  // institute's own money: bank and cash balances, salaries, rent, ad
  // spend, the profit and loss. A counsellor has no business in it, and
  // the split is what lets an admin grant one without the other.
  {
    code: "finance.read",
    label: "View finance",
    category: "Finance",
    description: "See account balances, the cash ledger and the finance reports.",
  },
  {
    code: "finance.record",
    label: "Record finance entries",
    category: "Finance",
    description: "Post an expense, other income, or a transfer between accounts.",
  },
  {
    code: "finance.manage",
    label: "Manage finance setup",
    category: "Finance",
    description:
      "Add and edit accounts and opening balances, and reverse or correct a posted entry.",
  },
  {
    code: "hr.self",
    label: "See my own HR page",
    category: "HR",
    description: "See your own leave balances, company holidays and payslips, and apply for leave.",
  },
  {
    code: "hr.read",
    label: "View all employees and leave",
    category: "HR",
    description: "See every employee, their leave balances, every leave request and the leave slips. Does not include pay.",
  },
  {
    code: "hr.manage",
    label: "Manage employees and leave policy",
    category: "HR",
    description: "Add and edit employees, set the leave policy and company holidays, and approve or reject any leave request.",
  },
  {
    code: "payroll.read",
    label: "View payroll and pay",
    category: "HR",
    description: "See every employee's pay rates, payslips and whether each was paid.",
  },
  {
    code: "payroll.generate",
    label: "Generate payslips and record salary payments",
    category: "HR",
    description: "Enter the month's inputs, generate payslips, and record the salary payment against the bank account.",
  },
  {
    code: "payroll.manage",
    label: "Set pay rates and approve payslips",
    category: "HR",
    description: "Set and change salary components and bank details, revise pay, change payroll rules, approve payslips and regenerate one.",
  },
  {
    code: "bank.import",
    label: "Upload bank statements",
    category: "Finance",
    description:
      "Upload a bank statement. What is uploaded is checked: it must continue from the last statement and cannot change dates already imported.",
  },
  {
    code: "bank.reconcile",
    label: "Match and review bank and cash",
    category: "Finance",
    description:
      "Pair statement lines with entries by hand, undo a pair, accept a line as having no entry, confirm the bank balance and count the cash.",
  },

  // Academics
  {
    code: "student.read",
    label: "View students",
    category: "Academics",
    description: "See the academics record created at the accounts→academics gate.",
  },
  {
    code: "student.update",
    label: "Edit students",
    category: "Academics",
    description: "Edit a student's academic record.",
  },
  {
    code: "batch.manage",
    label: "Manage batches",
    category: "Academics",
    description: "Create batches and assign students to them.",
  },

  // Files
  {
    code: "file.read",
    label: "View files",
    category: "Files",
    description: "Open documents attached to a lead or student.",
  },
  {
    code: "file.upload",
    label: "Upload files",
    category: "Files",
    description: "Attach documents to a lead or student.",
  },
  {
    code: "file.delete",
    label: "Remove files",
    category: "Files",
    description: "Remove an attached document. The file is soft-deleted, never destroyed.",
  },

  // Reports
  {
    code: "report.read",
    label: "View own reports",
    category: "Reports",
    description: "See reports scoped to the caller's own leads.",
  },
  {
    code: "report.center",
    label: "View center reports",
    category: "Reports",
    description: "See reports scoped to the caller's centers.",
  },
  {
    code: "report.org",
    label: "View org-wide reports",
    category: "Reports",
    description: "See reports across every center.",
  },
  /*
    Ad Performance has its own primitive, separate from report.org.

    It was gated on report.org alone, which meant two things an admin
    could not separate. Leon: "theres no option for not allowing certain
    roles to see ad performance tab" — and withholding report.org to
    hide it would also take away every other org-wide report, which is
    not the trade he was asking to make.

    What this screen shows is also different in kind: what the institute
    spends on advertising, which is closer to a finance figure than to a
    sales report. A centre head can reasonably be given the whole
    institute's conversion numbers and not its ad budget.
  */
  {
    code: "report.ads",
    label: "View ad performance",
    category: "Reports",
    description:
      "See what advertising cost and what it produced — spend, cost per lead and return on ad spend, per campaign.",
  },
  // Separate from settings.manage on purpose. A centre head should be
  // able to set their centre's number for the month — and their people's
  // numbers — without also holding the keys to the pipeline, the roles
  // and the integrations. Enforced in the targets RLS policies and in the
  // Settings → Targets screen.
  {
    code: "target.manage",
    label: "Set targets",
    category: "Reports",
    description: "Set the monthly lead, admission and revenue targets a report is measured against.",
  },
  // Seeded to admin and co-admin only. The analyst can pull one person's
  // whole file — profile, fee plan, payments, whether they are still
  // studying — and those tools refuse anybody without org-wide report
  // access, so granting this to a narrower role would produce a menu item
  // that exists to say no. Still an ordinary editable grant.
  {
    code: "ai.query",
    label: "Use AI analyst",
    category: "Reports",
    description:
      "Ask the /ask AI analyst questions, including the full history of one named lead or student.",
  },

  /*
    The contact database: people we hold details for who are not leads.

    School-seminar attendees, purchased lists, exam-application data. Kept
    apart from leads on purpose, so nobody is followed up, assigned, timed or
    counted until somebody decides they are an enquiry and moves them across.
    These are institute-wide, with no "my centre's contacts": holding any of
    them at any scope is enough.
  */
  {
    code: "contact.read",
    label: "View the contact database",
    category: "Contacts",
    description:
      "See the contact database and its lists. Phone numbers are masked until revealed, and revealing one is audited.",
  },
  {
    code: "contact.manage",
    label: "Manage contacts",
    category: "Contacts",
    description: "Add, edit, import and remove contacts, and create or archive lists.",
  },
  {
    code: "contact.export",
    label: "Download databases as Excel",
    category: "Contacts",
    description:
      "Download any list in the contact database as an Excel file. Always audited. Full phone numbers are included only for people who may also reveal phone numbers.",
  },
  {
    code: "contact.promote",
    label: "Move contacts into leads",
    category: "Contacts",
    description:
      "Turn a contact into a lead, or merge it with the lead it already is. The lead then goes through the normal assignment rules.",
  },

  // Administration
  {
    code: "settings.manage",
    label: "Manage settings",
    category: "Administration",
    description: "Edit org settings, terminology, centers, pipeline, dropdowns, fields.",
  },
  // Deliberately narrower than users.manage, which a centre head holds for
  // their own centres. Setting somebody else's password is the one action
  // here that hands over an identity rather than editing a record about
  // one, so it ships granted to `admin` alone — including not to co-admin,
  // which otherwise holds everything. It is still an ordinary editable
  // grant: an institute that wants its deputy to do this turns it on in
  // Settings → Roles.
  {
    code: "user.reset_password",
    label: "Reset passwords",
    category: "Administration",
    description: "Set a new password for another user's account. Always audited.",
  },
  {
    code: "users.manage",
    label: "Manage users",
    category: "Administration",
    description: "Create/deactivate users, assign roles and centers.",
  },
  {
    code: "roles.manage",
    label: "Manage roles",
    category: "Administration",
    description: "Create/edit/delete roles and their permission bundles.",
  },
  {
    code: "rules.manage",
    label: "Manage rules",
    category: "Administration",
    description: "Edit assignment rules, temperature rules and scoring.",
  },
  /*
    SLA policies and discount authority have permissions of their own.

    Both were bundled with something much bigger: SLA policies with
    `rules.manage` (so handing a centre head the response-time targets also
    handed them the assignment rules that decide who receives every lead),
    and discount authority with `settings.manage` (the key to everything
    else on the settings menu). Leon wants his centre heads and co-admins to
    set these two up themselves and nothing else, so each is its own switch.

    Scope does not narrow either one: a policy or a role's discount limit is
    institute-wide, there is no "my centre's" version of it. Holding the
    permission at any scope is enough; the role editor's scope choice is
    ignored for these two.
  */
  {
    code: "sla.manage",
    label: "Manage SLA policies",
    category: "Administration",
    description:
      "Set the response-time targets, escalation ladders, business hours and holidays that decide when a lead counts as overdue.",
  },
  {
    code: "discount.manage",
    label: "Set discount authority",
    category: "Administration",
    description:
      "Set how much each role can take off a fee before it needs approval. Cannot raise your own role's limit.",
  },
  {
    code: "config.export",
    label: "Export configuration",
    category: "Administration",
    description: "Export the config bundle for the plug-and-play test.",
  },
  {
    code: "config.import",
    label: "Import configuration",
    category: "Administration",
    description: "Import a config bundle into a fresh instance. Refuses to run on one that already has data.",
  },
  {
    code: "audit.read",
    label: "View audit log",
    category: "Administration",
    description: "Read the audit log.",
  },
] as const satisfies readonly PermissionDefinition[];

export type PermissionCode = (typeof PERMISSIONS)[number]["code"];

export const PERMISSION_CODES: readonly PermissionCode[] = PERMISSIONS.map(
  (p) => p.code,
);

export function isPermissionCode(value: string): value is PermissionCode {
  return (PERMISSION_CODES as readonly string[]).includes(value);
}
