import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";

import { db } from "@/lib/db/client";
import { auditLog, interactions, leads } from "@/lib/db/schema";
import { normalizeEmail } from "@/lib/identity/normalize-email";
import { normalizePhone } from "@/lib/identity/normalize-phone";

/**
 * The student's own form updates the lead.
 *
 * A lead is first entered by whoever took the enquiry — often a nickname, half a
 * name, "Anju (NIFT)", a parent's name. The student then fills in the profile
 * form with their name "as per Government ID". Left alone the two never meet:
 * the lead keeps the wrong name for ever, the counsellor, the fee receipt, the
 * WhatsApp chat and the student record then disagree about who this is, and that
 * is a confusion that costs real time. So the form is applied to the lead:
 *
 *  - **The name is replaced** with the student's own. It is the one field the
 *    student is the authority on.
 *  - **Everything else fills blanks only.** What a counsellor recorded is not
 *    overwritten by a form; the student's version stays in `profile_form_data`
 *    for anybody who wants to compare.
 *  - **Once.** `profile_form_applied_at` makes it a one-time import, so a
 *    counsellor who later corrects the name on purpose is never undone.
 *  - **The phone number is never replaced.** It is the lead's identity: changing
 *    it would re-open duplicate matching. A different number the student gives
 *    for WhatsApp goes in the WhatsApp-number field instead.
 *
 * What changed is written on the lead's timeline and in the audit log.
 */

type Answers = Record<string, unknown>;

export interface LeadSnapshot {
  studentName: string;
  primaryPhone: string;
  email: string | null;
  dob: string | null;
  city: string | null;
  pincode: string | null;
  schoolCollege: string | null;
  fatherName: string | null;
  motherName: string | null;
  parentPhone: string | null;
  whatsappPhone: string | null;
  examYear: string | null;
}

export interface LeadPatch {
  studentName?: string;
  email?: string;
  dob?: string;
  city?: string;
  pincode?: string;
  schoolCollege?: string;
  fatherName?: string;
  motherName?: string;
  parentPhone?: string;
  whatsappPhone?: string;
  examYear?: string;
}

export interface PlannedChange {
  field: keyof LeadPatch;
  label: string;
  from: string | null;
  to: string;
  /** A number or address: named on the timeline without the value. */
  sensitive?: boolean;
}

const text = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const blank = (value: string | null | undefined): boolean => !value || value.trim() === "";

/**
 * A name as it should read on a record. Government IDs and typing-in-a-hurry give ALL CAPS
 * or all lowercase, which is tidied to Title Case; a name somebody has already cased is left
 * exactly as they wrote it. Initials ("P S", "M A") stay capitals.
 */
export function tidyName(raw: unknown): string {
  const name = text(raw).replace(/[,;:.\s]+$/g, "").replace(/^[,;:.\s]+/g, "");
  const letters = name.replace(/[^\p{L}]/gu, "");
  if (letters.length === 0) return "";
  const shouty = letters === letters.toUpperCase();
  const lazy = letters === letters.toLowerCase();
  if (!shouty && !lazy) return name;
  return name
    .split(" ")
    .map((word) => {
      const bare = word.replace(/[^\p{L}]/gu, "");
      if (bare.length <= 2 && shouty) return word.toUpperCase(); // an initial or "PS"
      return word.toLowerCase().replace(/(^|[-'’.])(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase());
    })
    .join(" ");
}

/** A name worth putting on a record: has letters, is not an email or a number, is a sane length. */
function usableName(name: string): boolean {
  return name.length >= 2 && name.length <= 120 && /\p{L}/u.test(name) && !name.includes("@") && !/^\d+$/.test(name);
}

/**
 * What the form would change on this lead. Pure, so every rule is testable.
 */
export function planLeadUpdate(lead: LeadSnapshot, answers: Answers): { patch: LeadPatch; changes: PlannedChange[] } {
  const patch: LeadPatch = {};
  const changes: PlannedChange[] = [];
  const set = <K extends keyof LeadPatch>(field: K, label: string, from: string | null, to: string, sensitive = false) => {
    patch[field] = to as LeadPatch[K];
    changes.push({ field, label, from, to, sensitive });
  };

  // The one field that is overwritten: the student's own name.
  const name = tidyName(answers.full_name);
  if (usableName(name) && name !== lead.studentName) set("studentName", "Name", lead.studentName, name);

  const fill = (field: keyof LeadPatch, label: string, current: string | null, wanted: string, sensitive = false) => {
    if (wanted && blank(current)) set(field, label, null, wanted, sensitive);
  };

  const email = normalizeEmail(text(answers.email));
  fill("email", "Email", lead.email, email ?? "", true);

  const dob = text(answers.dob);
  fill("dob", "Date of birth", lead.dob, /^\d{4}-\d{2}-\d{2}$/.test(dob) ? dob : "");

  fill("city", "City", lead.city, text(answers.city));
  const pincode = text(answers.pincode).replace(/\s/g, "");
  fill("pincode", "Pincode", lead.pincode, /^\d{6}$/.test(pincode) ? pincode : "");
  fill("schoolCollege", "School / college", lead.schoolCollege, text(answers.last_school_attended));
  fill("fatherName", "Father's name", lead.fatherName, text(answers.father_name));
  fill("motherName", "Mother's name", lead.motherName, text(answers.mother_name));
  fill("examYear", "Exam year", lead.examYear, text(answers.target_exam_year));

  const parentPhone = normalizePhone(text(answers.father_phone) || text(answers.mother_phone));
  fill("parentPhone", "Parent's number", lead.parentPhone, parentPhone ?? "", true);

  // Never the identity number; a different WhatsApp number goes in its own field.
  const whatsapp = normalizePhone(text(answers.phone));
  if (whatsapp && whatsapp !== normalizePhone(lead.primaryPhone)) {
    fill("whatsappPhone", "WhatsApp number", lead.whatsappPhone, whatsapp, true);
  }

  return { patch, changes };
}

function describe(changes: PlannedChange[]): string {
  return changes
    .map((c) =>
      c.sensitive
        ? `${c.label}: added`
        : c.from
          ? `${c.label}: “${c.from}” → “${c.to}”`
          : `${c.label}: ${c.to}`,
    )
    .join("; ");
}

const COLUMNS = {
  studentName: leads.studentName,
  primaryPhone: leads.primaryPhone,
  email: leads.email,
  dob: leads.dob,
  city: leads.city,
  pincode: leads.pincode,
  schoolCollege: leads.schoolCollege,
  fatherName: leads.fatherName,
  motherName: leads.motherName,
  parentPhone: leads.parentPhone,
  whatsappPhone: leads.whatsappPhone,
  examYear: leads.examYear,
};

/**
 * Applies a lead's submitted profile form to the lead, once. Returns what changed (empty when
 * there was nothing to do or it had already been applied).
 *
 * Runs on the direct connection because the student who submits the form is anonymous, the same
 * trust boundary as the form's own write.
 */
export async function applyProfileFormToLead(leadId: string): Promise<PlannedChange[]> {
  const [row] = await db
    .select({ ...COLUMNS, answers: leads.profileFormData, submittedAt: leads.profileFormSubmittedAt, appliedAt: leads.profileFormAppliedAt })
    .from(leads)
    .where(and(eq(leads.id, leadId), isNull(leads.deletedAt)));
  if (!row || !row.submittedAt || row.appliedAt) return [];

  const { patch, changes } = planLeadUpdate(row, row.answers ?? {});
  const now = new Date();

  // One transaction, conditioned on appliedAt still being null, so two runs at once cannot both
  // apply it and a half-applied form cannot happen.
  return db.transaction(async (tx) => {
    const claimed = await tx
      .update(leads)
      .set({ ...patch, profileFormAppliedAt: now, updatedAt: now })
      .where(and(eq(leads.id, leadId), isNull(leads.profileFormAppliedAt)))
      .returning({ id: leads.id });
    if (claimed.length === 0 || changes.length === 0) return [];

    // On the timeline, so a counsellor who sees the name change knows why.
    await tx.insert(interactions).values({
      leadId,
      type: "note",
      occurredAt: now,
      notes: `Updated from the student's profile form — ${describe(changes)}`,
      source: "system",
    });
    await tx.insert(auditLog).values({
      actorId: null,
      action: "lead.profile_form_applied",
      entityType: "leads",
      entityId: leadId,
      before: Object.fromEntries(changes.map((c) => [c.field, c.sensitive ? "(blank)" : c.from])),
      after: Object.fromEntries(changes.map((c) => [c.field, c.sensitive ? "(added)" : c.to])),
    });
    return changes;
  });
}

/**
 * Every submitted form not yet applied, oldest first: forms filled in before this existed, and any
 * whose immediate apply failed. Bounded so one run is short; the next run takes the rest.
 */
export async function applyPendingProfileForms(limit = 200): Promise<{ checked: number; updated: number; renamed: number }> {
  const pending = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(isNull(leads.deletedAt), isNotNull(leads.profileFormSubmittedAt), isNull(leads.profileFormAppliedAt)))
    .orderBy(asc(leads.profileFormSubmittedAt))
    .limit(limit);
  let updated = 0;
  let renamed = 0;
  for (const { id } of pending) {
    const changes = await applyProfileFormToLead(id);
    if (changes.length > 0) updated += 1;
    if (changes.some((c) => c.field === "studentName")) renamed += 1;
  }
  return { checked: pending.length, updated, renamed };
}
