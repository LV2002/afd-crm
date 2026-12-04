import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import { db, type DbExecutor } from "@/lib/db/client";
import { batches, contactListMembers, contactLists, enrolments, leads } from "@/lib/db/schema";
import { normalizeEmail } from "@/lib/identity/normalize-email";
import { normalizePhone } from "@/lib/identity/normalize-phone";

import { saveContact } from "./save";

/**
 * Databases that fill themselves from student profile forms.
 *
 * When a student submits their profile form, three kinds of contact are in it:
 * the student, the parents, and an art teacher. They go to:
 *
 *  - **Students · <batch>** and **Parents · <batch>** — one pair per batch,
 *    created the first time somebody joins that batch. Only students who are
 *    *with us now*: a live enrolment (admission confirmed or paid, not dropped,
 *    not deleted) in that batch. When a student leaves or changes batch, the
 *    people THEIR form put on the old list come off it; nobody added any other
 *    way is touched, which is what `source_lead_id` on the membership is for.
 *  - **The art teachers list** — the one list an admin has marked as that
 *    (Database → Lists). Teachers are added from every form and stay: they are
 *    not tied to the student's enrolment.
 *
 * Everything here is idempotent, so it runs after a form is submitted, again
 * every day for anything that changed since (a batch assigned later, a student
 * dropped), and on demand from Database → Lists.
 *
 * It goes through `saveContact`, like every other way into the database, so a
 * parent who is already a contact is matched by phone and never made twice.
 */

export interface ProfileSyncResult {
  added: number;
  removed: number;
  listsCreated: number;
}

const NONE: ProfileSyncResult = { added: 0, removed: 0, listsCreated: 0 };

function plus(a: ProfileSyncResult, b: ProfileSyncResult): ProfileSyncResult {
  return { added: a.added + b.added, removed: a.removed + b.removed, listsCreated: a.listsCreated + b.listsCreated };
}

type Answers = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The live enrolment that decides which batch a student is in, if any. */
async function liveBatch(tx: DbExecutor, leadId: string) {
  const [row] = await tx
    .select({
      batchId: enrolments.batchId,
      batchName: batches.name,
      academicYear: batches.academicYear,
      centerId: batches.centerId,
    })
    .from(enrolments)
    .innerJoin(batches, eq(batches.id, enrolments.batchId))
    .where(
      and(
        eq(enrolments.leadId, leadId),
        isNull(enrolments.deletedAt),
        isNull(enrolments.droppedAt),
        inArray(enrolments.status, ["pending_payment", "active"]),
      ),
    )
    .orderBy(desc(enrolments.createdAt))
    .limit(1);
  return row ?? null;
}

interface BatchInfo {
  batchId: string | null;
  batchName: string;
  academicYear: string;
  centerId: string | null;
}

/** The batch's automatic list for a role, made on first use. */
async function listFor(
  tx: DbExecutor,
  role: "students" | "parents",
  batch: BatchInfo & { batchId: string },
): Promise<{ id: string; created: boolean }> {
  const find = async () => {
    const [row] = await tx
      .select({ id: contactLists.id })
      .from(contactLists)
      .where(and(eq(contactLists.autoRole, role), eq(contactLists.batchId, batch.batchId), isNull(contactLists.archivedAt)));
    return row?.id ?? null;
  };
  const existing = await find();
  if (existing) return { id: existing, created: false };

  const base = `${role === "students" ? "Students" : "Parents"} · ${batch.batchName}`;
  // List names are unique among live lists. A batch name that collides with
  // something already there gets its year, then a number, rather than failing.
  const names = [base, `${base} (${batch.academicYear})`, ...[2, 3, 4, 5].map((n) => `${base} (${n})`)];
  for (const name of names) {
    try {
      const row = await tx.transaction(async (savepoint) => {
        const [inserted] = await savepoint
          .insert(contactLists)
          .values({
            name,
            source: "Profile form",
            description: `Filled in automatically from student profile forms: the ${role} of ${batch.batchName}, active students only. People come off when the student leaves the batch.`,
            centerId: batch.centerId,
            autoRole: role,
            batchId: batch.batchId,
            // Never pushed to Meta or Google as an ad audience by default: these are our own
            // enrolled students' families, not a retargeting pool.
            useForAds: false,
            // Students gave their number for the batch's WhatsApp community on the form.
            // Parents did not say anything, so that is left for an admin to tick.
            useForWhatsapp: role === "students",
          })
          .returning({ id: contactLists.id });
        return inserted;
      });
      return { id: row.id, created: true };
    } catch (error) {
      const e = error as { code?: string; cause?: { code?: string } };
      if ((e.code ?? e.cause?.code) !== "23505") throw error;
      // Either the name is taken or another run just made this list.
      const raced = await find();
      if (raced) return { id: raced, created: false };
    }
  }
  throw new Error(`Could not name a list for ${base}.`);
}

async function addPerson(
  tx: DbExecutor,
  listId: string,
  leadId: string | null,
  person: { name: string; phone: string | null; email: string | null },
): Promise<number> {
  const phone = normalizePhone(person.phone);
  const email = normalizeEmail(person.email);
  if (!phone && !email) return 0;
  if (!person.name.trim()) return 0;
  const saved = await saveContact(tx, { name: person.name, phone, email, fields: {} }, { listId, userId: null });
  if (leadId) {
    await tx
      .update(contactListMembers)
      .set({ sourceLeadId: leadId })
      .where(and(eq(contactListMembers.contactId, saved.contactId), eq(contactListMembers.listId, listId), isNull(contactListMembers.sourceLeadId)));
  }
  return saved.alreadyOnList ? 0 : 1;
}

/** Takes off the people this lead's form put on a students/parents list the student is no longer in. */
async function removeStale(tx: DbExecutor, leadId: string): Promise<number> {
  const current = await liveBatch(tx, leadId);
  const stale = await tx
    .select({ contactId: contactListMembers.contactId, listId: contactListMembers.listId })
    .from(contactListMembers)
    .innerJoin(contactLists, eq(contactLists.id, contactListMembers.listId))
    .where(
      and(
        eq(contactListMembers.sourceLeadId, leadId),
        inArray(contactLists.autoRole, ["students", "parents"]),
        current?.batchId ? sql`${contactLists.batchId} is distinct from ${current.batchId}` : undefined,
      ),
    );
  for (const row of stale) {
    await tx
      .delete(contactListMembers)
      .where(and(eq(contactListMembers.contactId, row.contactId), eq(contactListMembers.listId, row.listId)));
  }
  return stale.length;
}

async function addFor(tx: DbExecutor, leadId: string): Promise<ProfileSyncResult> {
  const [lead] = await tx
    .select({
      studentName: leads.studentName,
      primaryPhone: leads.primaryPhone,
      email: leads.email,
      submittedAt: leads.profileFormSubmittedAt,
      data: leads.profileFormData,
    })
    .from(leads)
    .where(and(eq(leads.id, leadId), isNull(leads.deletedAt)));
  if (!lead || !lead.submittedAt) return NONE;
  const answers: Answers = lead.data ?? {};
  let result = NONE;

  // Art teachers: from every form, whether or not the student went on to join.
  const [artList] = await tx
    .select({ id: contactLists.id })
    .from(contactLists)
    .where(and(eq(contactLists.autoRole, "art_teachers"), isNull(contactLists.archivedAt)));
  const teacherPhone = text(answers.art_teacher_phone);
  const teacherName = text(answers.art_teacher_name);
  if (artList && teacherPhone) {
    result = plus(result, { ...NONE, added: await addPerson(tx, artList.id, null, { name: teacherName || "Art teacher", phone: teacherPhone, email: null }) });
  }

  // Students and parents: only while the student is with us, in a batch.
  const batch = await liveBatch(tx, leadId);
  if (!batch?.batchId) return result;
  const info = { ...batch, batchId: batch.batchId };

  const studentList = await listFor(tx, "students", info);
  const parentList = await listFor(tx, "parents", info);
  result = plus(result, { ...NONE, listsCreated: Number(studentList.created) + Number(parentList.created) });

  const studentAdded = await addPerson(tx, studentList.id, leadId, {
    name: lead.studentName,
    phone: text(answers.phone) || lead.primaryPhone,
    email: text(answers.email) || lead.email,
  });
  let parentsAdded = 0;
  for (const [relation, nameKey, phoneKey] of [
    ["Mother", "mother_name", "mother_phone"],
    ["Father", "father_name", "father_phone"],
  ] as const) {
    const phone = text(answers[phoneKey]);
    if (!phone) continue;
    parentsAdded += await addPerson(tx, parentList.id, leadId, {
      name: text(answers[nameKey]) || `${relation} of ${lead.studentName}`,
      phone,
      email: null,
    });
  }
  return plus(result, { ...NONE, added: studentAdded + parentsAdded });
}

async function markSynced(tx: DbExecutor, leadId: string): Promise<void> {
  // The database's own clock, so it compares exactly with updated_at (which a trigger may set in this same statement).
  await tx.update(leads).set({ profileContactsSyncedAt: sql`now()` }).where(eq(leads.id, leadId));
}

/** One student: take them off lists they have left, then put them (and their family) where they belong. */
export async function syncProfileContacts(leadId: string, tx: DbExecutor = db): Promise<ProfileSyncResult> {
  const removed = await removeStale(tx, leadId);
  const added = await addFor(tx, leadId);
  await markSynced(tx, leadId);
  return plus(added, { ...NONE, removed });
}

/** Forget what has been synced, so the next sweep looks at every submitted form again. */
export async function markAllProfilesUnsynced(): Promise<void> {
  await db.update(leads).set({ profileContactsSyncedAt: null }).where(isNotNull(leads.profileFormSubmittedAt));
}

/**
 * Everybody, in two passes so that a parent shared by two siblings is not taken
 * off by one sibling's drop after the other has put them on: every removal
 * first, then every addition. Stops starting new people after `budgetMs`; what
 * is left is picked up by the next run.
 */
export async function syncAllProfileContacts(budgetMs = 40_000): Promise<ProfileSyncResult & { checked: number; complete: boolean }> {
  const deadline = Date.now() + budgetMs;
  // Only leads that have never been synced, or whose own record or enrolment
  // has changed since (a batch assigned, a drop), oldest first.
  const candidates = [
    ...(await db.execute<{ id: string }>(sql`
      select l.id
      from leads l
      where l.deleted_at is null
        and l.profile_form_submitted_at is not null
        and (
          l.profile_contacts_synced_at is null
          -- updated_at is only set by a trigger on UPDATE, so a row never changed has none: use created_at.
          or l.profile_contacts_synced_at < greatest(
            coalesce(l.updated_at, l.created_at),
            coalesce((select max(coalesce(e.updated_at, e.created_at)) from enrolments e where e.lead_id = l.id), l.created_at)
          )
        )
      order by l.profile_contacts_synced_at nulls first
      limit 3000`)),
  ];

  let removed = 0;
  for (const { id } of candidates) {
    if (Date.now() > deadline) return { added: 0, removed, listsCreated: 0, checked: 0, complete: false };
    removed += await removeStale(db, id);
  }

  let total: ProfileSyncResult = { ...NONE, removed };
  let checked = 0;
  for (const { id } of candidates) {
    if (Date.now() > deadline) return { ...total, checked, complete: false };
    total = plus(total, await addFor(db, id));
    await markSynced(db, id);
    checked += 1;
  }
  return { ...total, checked, complete: true };
}
