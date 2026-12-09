/**
 * Broadcasts to the contact database: who is in the audience, and who is
 * still allowed at send time. Needs a real database with migrations applied.
 */
import { config as loadEnv } from "dotenv";
import { eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const { db } = await import("../src/lib/db/client");
const { contactListMembers, contactLists, contacts, leadIdentifiers, leads, whatsappSuppressions, whatsappTemplateSends } = await import("../src/lib/db/schema");
const { resolveAudience } = await import("../src/lib/whatsapp/audience");
const { messageableContactIds } = await import("../src/lib/contacts/whatsapp-eligibility");

const MARK = "BroadcastTest";
let agreed: string;
let notAgreed: string;

async function sweep() {
  const cs = await db.select({ id: contacts.id }).from(contacts).where(like(contacts.name, `${MARK}%`));
  const ids = cs.map((c) => c.id);
  if (ids.length) await db.delete(contactListMembers).where(inArray(contactListMembers.contactId, ids));
  await db.delete(contacts).where(like(contacts.name, `${MARK}%`));
  await db.delete(contactLists).where(like(contactLists.name, `${MARK}%`));
  const ls = await db.select({ id: leads.id }).from(leads).where(like(leads.studentName, `${MARK}%`));
  const lids = ls.map((l) => l.id);
  if (lids.length) await db.delete(leadIdentifiers).where(inArray(leadIdentifiers.leadId, lids));
  await db.delete(leads).where(like(leads.studentName, `${MARK}%`));
  await db.delete(whatsappSuppressions).where(like(whatsappSuppressions.phone, "+9198476200%"));
}

beforeAll(async () => {
  // The one-message-per-number ledger remembers what an earlier run sent to these fixed numbers.
  await db.delete(whatsappTemplateSends);
  await sweep();
  const [a] = await db.insert(contactLists).values({ name: `${MARK} agreed`, useForWhatsapp: true }).returning({ id: contactLists.id });
  const [b] = await db.insert(contactLists).values({ name: `${MARK} not agreed`, useForWhatsapp: false }).returning({ id: contactLists.id });
  agreed = a.id;
  notAgreed = b.id;
});
afterAll(sweep);

async function addContact(name: string, phone: string | null, listId: string, fields: Record<string, unknown> = {}, email: string | null = null) {
  const [c] = await db.insert(contacts).values({ name: `${MARK} ${name}`, phone, email, fields }).returning({ id: contacts.id });
  await db.insert(contactListMembers).values({ contactId: c.id, listId });
  return c.id;
}

/** A stand-in for the RLS client: every query resolves to the rows for its table. */
function fakeSupabase(tables: Record<string, unknown[]>) {
  const chain = (table: string): unknown => {
    const q: unknown = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === "then") return undefined;
          if (prop === "returns") return () => Promise.resolve({ data: tables[table] ?? [], error: null });
          return () => q;
        },
      },
    );
    return q;
  };
  return { from: (t: string) => chain(t) } as never;
}

const user = { id: "u", roleId: "r", roleCode: "admin", centerIds: [], permissions: {} } as never;
const cityField = {
  id: "f1", key: "city", label: "City", help_text: null, type: "text", options: null, is_required: false,
  section: "Personal", sort_order: 1, show_in_list: false, show_in_filters: true, is_core: true,
  visible_to_roles: null, editable_by_roles: null,
};

describe("the Database audience", () => {
  it("includes people on agreed lists whether or not they are leads, and honours opt-outs, do-not-contact and filters", async () => {
    const a = await addContact("Anjali", "+919847620001", agreed, { city: "Kochi" });
    const b = await addContact("Rahul", "+919847620002", agreed, { city: "Kochi" });
    const lead = await addContact("Is a lead", "+919847620003", agreed, { city: "Kochi" });
    const stopped = await addContact("Said stop", "+919847620004", agreed, { city: "Kochi" });
    const noContact = await addContact("Do not contact", "+919847620006", agreed, { city: "Kochi" });
    const elsewhere = await addContact("Other city", "+919847620005", agreed, { city: "Thrissur" });
    const noPhone = await addContact("Email only", null, agreed, { city: "Kochi" }, "e@example.com");

    // One of them already exists as a lead (by phone), another opted out.
    const [l] = await db.insert(leads).values({ studentName: `${MARK} lead`, primaryPhone: "+919847620003" }).returning({ id: leads.id });
    await db.insert(leadIdentifiers).values({ leadId: l.id, kind: "phone", valueNormalised: "+919847620003", isPrimary: true });
    await db.insert(whatsappSuppressions).values({ phone: "+919847620004", reason: "stop", source: "keyword" });
    // A lead marked do-not-contact is the one kind of lead that stays out.
    const [dnc] = await db.insert(leads).values({ studentName: `${MARK} dnc`, primaryPhone: "+919847620006", doNotContact: true }).returning({ id: leads.id });
    await db.insert(leadIdentifiers).values({ leadId: dnc.id, kind: "phone", valueNormalised: "+919847620006", isPrimary: true });

    const rows = [a, b, lead, stopped, elsewhere, noPhone, noContact].map((id, i) => ({
      id,
      name: `${MARK} ${i}`,
      phone: ["+919847620001", "+919847620002", "+919847620003", "+919847620004", "+919847620005", null, "+919847620006"][i],
      email: i === 5 ? "e@example.com" : null,
      fields: { city: i === 4 ? "Thrissur" : "Kochi" },
      lead_id: null,
    }));
    const supabase = fakeSupabase({
      contact_lists: [{ id: agreed, name: "agreed", use_for_whatsapp: true }],
      contacts: rows,
      field_definitions: [cityField],
    });

    const result = await resolveAudience(supabase, user, { entity: "contact", filters: { city: "Kochi" }, listIds: [agreed] });

    expect(result.members.map((m) => m.phone).sort()).toEqual(["+919847620001", "+919847620002", "+919847620003"]);
    expect(result.skipped).toMatchObject({ optedOut: 1, noPhone: 1, doNotContact: 1 });
    expect(result.skipped.alreadyLeads).toBe(0);
    expect(result.members.every((m) => m.entity === "contact")).toBe(true);
  });

  it("refuses a list that has not agreed to WhatsApp, by name", async () => {
    const supabase = fakeSupabase({
      contact_lists: [{ id: notAgreed, name: "Purchased exam list", use_for_whatsapp: false }],
      contacts: [],
      field_definitions: [cityField],
    });
    await expect(
      resolveAudience(supabase, user, { entity: "contact", filters: {}, listIds: [notAgreed] }),
    ).rejects.toThrow(/Purchased exam list.*agreed to WhatsApp/);
  });

  it("needs at least one list", async () => {
    await expect(
      resolveAudience(fakeSupabase({}), user, { entity: "contact", filters: {}, listIds: [] }),
    ).rejects.toThrow(/at least one list/);
  });
});

describe("messageableContactIds (the send-time check)", () => {
  it("keeps a contact who has become a lead, and drops one who was removed, is do-not-contact, or whose list lost its tick", async () => {
    const ok = await addContact("still ok", "+919847620010", agreed);
    const becameLead = await addContact("became lead", "+919847620011", agreed);
    const removed = await addContact("removed", "+919847620012", agreed);
    const unticked = await addContact("unticked", "+919847620013", notAgreed);
    const dncContact = await addContact("dnc", "+919847620014", agreed);

    const [l] = await db.insert(leads).values({ studentName: `${MARK} l2`, primaryPhone: "+919847620011" }).returning({ id: leads.id });
    await db.insert(leadIdentifiers).values({ leadId: l.id, kind: "phone", valueNormalised: "+919847620011", isPrimary: true });
    await db.update(contacts).set({ deletedAt: new Date() }).where(eq(contacts.id, removed));
    const [d] = await db.insert(leads).values({ studentName: `${MARK} l3`, primaryPhone: "+919847620014", doNotContact: true }).returning({ id: leads.id });
    await db.insert(leadIdentifiers).values({ leadId: d.id, kind: "phone", valueNormalised: "+919847620014", isPrimary: true });

    const allowed = await messageableContactIds([ok, becameLead, removed, unticked, dncContact]);
    expect([...allowed].sort()).toEqual([ok, becameLead].sort());
    expect((await messageableContactIds([])).size).toBe(0);
  });
});

describe("leaving out people on other lists", () => {
  it("skips anyone whose number is on an excluded list, even if they are on the list being sent to", async () => {
    const [x] = await db.insert(contactLists).values({ name: `${MARK} database one`, useForWhatsapp: true }).returning({ id: contactLists.id });
    const onlyTwo = await addContact("Only on two", "+919847630001", agreed);
    const onBoth = await addContact("On both", "+919847630002", agreed);
    // The same person, as a second contact row on the other list: matched by number.
    await addContact("On both again", "+919847630002", x.id).catch(() => undefined);
    const [dup] = await db.select({ id: contacts.id }).from(contacts).where(eq(contacts.phone, "+919847630002"));
    await db.insert(contactListMembers).values({ contactId: dup.id, listId: x.id }).onConflictDoNothing();
    void onlyTwo; void onBoth;

    const rows = [
      { id: onlyTwo, name: `${MARK} a`, phone: "+919847630001", email: null, fields: {}, lead_id: null },
      { id: onBoth, name: `${MARK} b`, phone: "+919847630002", email: null, fields: {}, lead_id: null },
    ];
    const supabase = fakeSupabase({
      contact_lists: [{ id: agreed, name: "agreed", use_for_whatsapp: true }],
      contacts: rows,
      field_definitions: [cityField],
    });

    const all = await resolveAudience(supabase, user, { entity: "contact", filters: {}, listIds: [agreed] });
    expect(all.members.map((m) => m.phone).sort()).toEqual(["+919847630001", "+919847630002"]);

    const left = await resolveAudience(supabase, user, { entity: "contact", filters: {}, listIds: [agreed], excludeListIds: [x.id] });
    expect(left.members.map((m) => m.phone)).toEqual(["+919847630001"]);
    expect(left.skipped.onExcludedList).toBe(1);
  });

  it("refuses a list that is both sent to and left out", async () => {
    const supabase = fakeSupabase({ contact_lists: [], contacts: [], field_definitions: [cityField] });
    await expect(
      resolveAudience(supabase, user, { entity: "contact", filters: {}, listIds: [agreed], excludeListIds: [agreed] }),
    ).rejects.toThrow(/both|same list/i);
  });
});
