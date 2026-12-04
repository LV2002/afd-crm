import { config as loadEnv } from "dotenv";
import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const { db } = await import("../src/lib/db/client");
const { batches, centers, contactListMembers, contactLists, contacts, enrolments, leads } = await import("../src/lib/db/schema");
const { markAllProfilesUnsynced, syncAllProfileContacts, syncProfileContacts } = await import("../src/lib/contacts/profile-sync");

const MARK = "ProfileSyncTest";
const run = String(Math.floor(Math.random() * 90000) + 10000);
// Ten-digit Indian mobiles, unique per run and per slot.
const p = (n: number) => `+9198${run}${n}00`;
let seq = 0;
const own = () => `+9197${run}${(seq += 1)}00`;
let centerId: string;
let batchId: string;
let artListId: string;

async function sweep() {
  const ls = await db.select({ id: leads.id }).from(leads).where(like(leads.studentName, `${MARK}%`));
  const ids = ls.map((l) => l.id);
  if (ids.length) await db.delete(enrolments).where(inArray(enrolments.leadId, ids));
  await db.delete(contactListMembers).where(
    inArray(contactListMembers.listId, (await db.select({ id: contactLists.id }).from(contactLists).where(like(contactLists.name, `%${MARK}%`))).map((l) => l.id).concat(["00000000-0000-0000-0000-000000000000"])),
  );
  await db.delete(contacts).where(like(contacts.name, `${MARK}%`));
  await db.delete(contactLists).where(like(contactLists.name, `%${MARK}%`));
  await db.delete(leads).where(like(leads.studentName, `${MARK}%`));
  await db.delete(batches).where(like(batches.name, `${MARK}%`));
  await db.delete(centers).where(like(centers.name, `${MARK}%`));
}

async function member(listId: string, phone: string) {
  const [c] = await db.select({ id: contacts.id }).from(contacts).where(eq(contacts.phone, phone));
  if (!c) return false;
  const rows = await db.select().from(contactListMembers).where(and(eq(contactListMembers.listId, listId), eq(contactListMembers.contactId, c.id)));
  return rows.length > 0;
}
async function listOf(role: "students" | "parents") {
  const [l] = await db.select().from(contactLists).where(and(eq(contactLists.autoRole, role), eq(contactLists.batchId, batchId)));
  return l;
}

async function lead(tag: string, phones: { mother?: string; father?: string; teacher?: string }, submitted = true) {
  const [l] = await db
    .insert(leads)
    .values({
      studentName: `${MARK} ${tag}`,
      primaryPhone: own(),
      centerId,
      profileFormSubmittedAt: submitted ? new Date() : null,
      profileFormData: {
        mother_name: `${MARK} Mother ${tag}`,
        mother_phone: phones.mother ?? "",
        father_name: "",
        father_phone: phones.father ?? "",
        art_teacher_name: `${MARK} Teacher ${tag}`,
        art_teacher_phone: phones.teacher ?? "",
      },
    })
    .returning({ id: leads.id, phone: leads.primaryPhone });
  return l;
}
async function enrol(leadId: string, over: Partial<typeof enrolments.$inferInsert> = {}) {
  const [e] = await db
    .insert(enrolments)
    .values({ leadId, course: "Foundation", batchId, centerId, mode: "hybrid", academicYear: "2026-27", totalFeePaise: 0, netFeePaise: 0, status: "active", ...over })
    .returning({ id: enrolments.id });
  return e.id;
}

beforeAll(async () => {
  await sweep();
  const [c] = await db.insert(centers).values({ name: `${MARK} centre`, city: "x" }).returning({ id: centers.id });
  centerId = c.id;
  const [b] = await db.insert(batches).values({ name: `${MARK} Foundation 26-27`, centerId, course: "Foundation", mode: "hybrid", academicYear: "2026-27" }).returning({ id: batches.id });
  batchId = b.id;
  const [a] = await db.insert(contactLists).values({ name: `${MARK} art teachers`, autoRole: "art_teachers" }).returning({ id: contactLists.id });
  artListId = a.id;
});
afterAll(sweep);

describe("databases filled from profile forms", () => {
  it("puts an active student, their parents and the art teacher where they belong, once", async () => {
    const l = await lead("one", { mother: `${p(1)}`, father: `${p(2)}`, teacher: `${p(3)}` });
    await enrol(l.id);
    const first = await syncProfileContacts(l.id);
    expect(first).toMatchObject({ added: 4, removed: 0, listsCreated: 2 });

    const students = await listOf("students");
    const parents = await listOf("parents");
    expect(students.name).toBe(`Students · ${MARK} Foundation 26-27`);
    expect(parents.name).toBe(`Parents · ${MARK} Foundation 26-27`);
    expect(students).toMatchObject({ useForAds: false, useForWhatsapp: true });
    expect(parents).toMatchObject({ useForAds: false, useForWhatsapp: false });
    expect(await member(students.id, l.phone)).toBe(true);
    expect(await member(parents.id, p(1))).toBe(true);
    expect(await member(parents.id, p(2))).toBe(true);
    expect(await member(artListId, p(3))).toBe(true);
    // The father had no name on the form.
    const [dad] = await db.select().from(contacts).where(eq(contacts.phone, p(2)));
    expect(dad.name).toBe(`Father of ${MARK} one`);

    const again = await syncProfileContacts(l.id);
    expect(again).toMatchObject({ added: 0, removed: 0, listsCreated: 0 });
  });

  it("does not add students or parents who are not in a batch, but still takes the art teacher", async () => {
    const l = await lead("nobatch", { mother: p(4), teacher: p(5) });
    await enrol(l.id, { batchId: null });
    const out = await syncProfileContacts(l.id);
    expect(out.added).toBe(1);
    expect(await member(artListId, p(5))).toBe(true);
    expect(await member((await listOf("parents")).id, p(4))).toBe(false);
  });

  it("ignores a form that has not been submitted, and a student who is not active", async () => {
    const unsent = await lead("unsent", { mother: p(6) }, false);
    await enrol(unsent.id);
    expect(await syncProfileContacts(unsent.id)).toMatchObject({ added: 0 });

    const cancelled = await lead("cancelled", { mother: p(7) });
    await enrol(cancelled.id, { status: "cancelled" });
    const out = await syncProfileContacts(cancelled.id);
    expect(out.added).toBe(0);
    expect(await member((await listOf("parents")).id, p(7))).toBe(false);
  });

  it("takes the family off when the student drops, never touches people added by hand, and keeps the art teacher", async () => {
    const l = await lead("drops", { mother: p(8), teacher: p(9) });
    const enrolmentId = await enrol(l.id);
    await syncProfileContacts(l.id);
    const parents = await listOf("parents");
    expect(await member(parents.id, p(8))).toBe(true);

    // Somebody added to the same list by hand.
    const [hand] = await db.insert(contacts).values({ name: `${MARK} by hand`, phone: `+9195${run}100` }).returning({ id: contacts.id });
    await db.insert(contactListMembers).values({ contactId: hand.id, listId: parents.id });

    await db.update(enrolments).set({ droppedAt: new Date(), updatedAt: new Date() }).where(eq(enrolments.id, enrolmentId));
    const out = await syncProfileContacts(l.id);
    expect(out.removed).toBe(2); // the student and the mother
    expect(await member(parents.id, p(8))).toBe(false);
    expect(await member(artListId, p(9))).toBe(true);
    const [still] = await db.select().from(contactListMembers).where(and(eq(contactListMembers.contactId, hand.id), eq(contactListMembers.listId, parents.id)));
    expect(still).toBeDefined();
  });

  it("the sweep only looks at what changed since the last sync", async () => {
    await markAllProfilesUnsynced();
    const first = await syncAllProfileContacts(30_000);
    expect(first.complete).toBe(true);
    const second = await syncAllProfileContacts(30_000);
    expect(second.checked).toBe(0);

    const l = await lead("late", { mother: `+9196${run}100` });
    const idle = await syncAllProfileContacts(30_000);
    expect(idle.checked).toBeGreaterThanOrEqual(1); // a newly submitted form is picked up
    await enrol(l.id); // batch assigned after the form was filled in
    const caught = await syncAllProfileContacts(30_000);
    expect(caught.checked).toBeGreaterThanOrEqual(1);
  });
});
