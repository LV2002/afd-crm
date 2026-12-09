"use server";

import { eq } from "drizzle-orm";

import { db } from "@/lib/db/client";
import { leads } from "@/lib/db/schema";
import { NOT_PROVIDED, parseFieldValue } from "@/lib/fields/parse-field-value";
import { syncProfileContacts } from "@/lib/contacts/profile-sync";
import { applyProfileFormToLead } from "./apply-to-lead";
import { notify } from "@/lib/notifications/notify";

import { getProfileFormByToken } from "./get-form";
import { storeProfileFormUploads, type PendingUpload } from "./store-uploads";

export interface ProfileSubmitState {
  error?: string;
  success?: string;
}

/**
 * A student submitting their own profile form.
 *
 * The answers go into `leads.profile_form_data` as a jsonb blob keyed by
 * the student field definitions' keys — NOT onto the lead's own columns.
 * That separation is the point: this is what the student said about
 * themselves, kept distinct from what the counsellor recorded, so neither
 * silently overwrites the other and the counsellor can see both when they
 * differ. The blob becomes the student record's starting point at the
 * accounts→academics gate.
 *
 * Anonymous by definition, so it runs on the direct db connection — the
 * same trust boundary as the webhooks, for the same reason.
 */
export async function submitProfileForm(
  _prev: ProfileSubmitState,
  formData: FormData,
): Promise<ProfileSubmitState> {
  const token = formData.get("token");
  if (typeof token !== "string") return { error: "This form link is not valid." };

  // Hidden field a person never sees. Cheap, and it stops naive bots.
  const honeypot = formData.get("website");
  if (typeof honeypot === "string" && honeypot.trim().length > 0) {
    return { success: "Thank you — your details have been received." };
  }

  const lookup = await getProfileFormByToken(token);
  if (lookup.status !== "ok") return { error: "This form link is not valid." };
  const form = lookup.form;

  if (form.alreadySubmitted) {
    // Refusing a resubmission rather than overwriting: once a counsellor
    // has worked from these answers, a second silent submission from a
    // forwarded link would change the record under them. A genuine
    // correction goes through the counsellor, who can see both versions.
    return { error: "This form has already been submitted. Please contact the centre to make changes." };
  }

  const answers: Record<string, unknown> = {};
  const uploads: PendingUpload[] = [];

  for (const field of form.fields) {
    // A file is not a value to parse. `formData.get()` hands back a `File`,
    // which has no `.trim()` — before this branch existed, a form with a
    // file field rendered as a text box and then threw on submit.
    if (field.type === "file") {
      const picked = formData.get(field.key);
      const hasFile = picked instanceof File && picked.size > 0;

      if (!hasFile) {
        if (field.isRequired) return { error: `${field.label}: please attach a file.` };
        continue;
      }
      uploads.push({ key: field.key, label: field.label, file: picked });
      continue;
    }

    // Typed, and it says so when an answer is wrong instead of dropping
    // it to null behind a thank-you (security audit 2026-09-15, finding
    // #10). Same parser the counsellor's own edit form uses, so a student
    // and a counsellor cannot disagree about what a valid answer is.
    const raw =
      field.type === "multiselect"
        ? formData.getAll(field.key).map(String)
        : (formData.get(field.key) as string | null);

    const parsed = parseFieldValue(field, raw, field.options);
    if (!parsed.ok) return { error: parsed.message };

    const value = parsed.value;
    if (value === NOT_PROVIDED || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    answers[field.key] = value;
  }

  if (Object.keys(answers).length === 0 && uploads.length === 0) {
    return { error: "Please fill in the form before submitting." };
  }

  // Files first, and the form is only marked submitted once they are all
  // stored. The other order would lock a student out on a failed upload —
  // a second submission is refused by design — leaving them told "thank
  // you" with their ID proof nowhere.
  // A storage failure comes back as a message on the form, never as a thrown
  // error: a throw out of a server action reaches the student as a blank
  // "application error" page with everything they typed gone.
  let upload: Awaited<ReturnType<typeof storeProfileFormUploads>>;
  try {
    upload = await storeProfileFormUploads(form.leadId, uploads);
  } catch (error) {
    console.error("profile form upload failed", error);
    return {
      error:
        "We couldn't save your files just now. Please try again in a moment, or attach smaller photos.",
    };
  }
  if (!upload.ok) return { error: upload.error };
  for (const file of upload.stored) {
    // The filename is the answer; the file itself is in the lead's
    // documents, labelled with this field's own label. That keeps
    // `profile_form_data` flat strings, which the counsellor's panel, the
    // printed sheet and the student record all already assume.
    answers[file.key] = file.fileName;
  }

  await db
    .update(leads)
    .set({
      profileFormData: answers,
      profileFormSubmittedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(leads.id, form.leadId));

  // What the student wrote about themselves becomes the lead's own details,
  // above all their name. Never allowed to fail the submission; the hourly
  // job applies anything this misses.
  try {
    await applyProfileFormToLead(form.leadId);
  } catch (error) {
    console.error("profile form apply to lead failed", error);
  }

  // The student's, parents' and art teacher's numbers go onto the batch's
  // databases. Never allowed to fail the submission; the hourly sync picks up
  // anything this misses.
  try {
    await syncProfileContacts(form.leadId);
  } catch (error) {
    console.error("profile form contact sync failed", error);
  }

  // The counsellor who sent the link is waiting on this. Notified after
  // the write, and never allowed to fail the submission: a student who
  // filled the form in must always get their thank-you.
  const [lead] = await db
    .select({
      studentName: leads.studentName,
      leadNumber: leads.leadNumber,
      centerId: leads.centerId,
      assignedTo: leads.assignedTo,
    })
    .from(leads)
    .where(eq(leads.id, form.leadId));

  if (lead) {
    try {
      await notify({
        eventKey: "profile_form.submitted",
        context: {
          lead_name: lead.studentName,
          lead_number: lead.leadNumber,
        },
        href: `/leads/${form.leadId}`,
        entityType: "leads",
        entityId: form.leadId,
        centerId: lead.centerId,
        ownerId: lead.assignedTo,
      });
    } catch (error) {
      // The answers are saved; a notification that could not be sent must
      // not turn the student's thank-you into an error.
      console.error("profile form notification failed", error);
    }
  }

  return { success: "Thank you — your details have been received." };
}
