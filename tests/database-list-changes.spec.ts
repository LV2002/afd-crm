/**
 * Taking people off lists and moving them between lists, against a real
 * database. Only the session and the audit writer are stood in for.
 */
import { randomUUID } from "node:crypto";

import { config as loadEnv } from "dotenv";
import { eq, inArray, like, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const audit = vi.fn();
const session = vi.hoisted(() => ({ id: "" }));
vi.mock("../src/lib/auth/session", () => ({
  getCurrentUser: async () => ({ id: session.id, permissions: [], centerIds: [] }),
  can: () => true,
  scopeFor: () => "all",
}));
vi.mock("../src/lib/supabase/server", () => ({ createClient: async () => ({}) }));
vi.mock("../src/lib/audit/log", () => ({ writeAuditLog: (...args: unknown[]) => audit(...args) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const { changeListMembership } = await import("../src/app/(app)/database/actions");
const { db } = await import("../src/lib/db/client");
const { contactListMembers, contactLists, contacts, profiles, roles, whatsappFlows } = await import("../src/lib/db/schema");

const MARK = "ListChangeTest";
const run = String(Math.floor(Math.random() * 90000) + 10000);
let a: string, b: string, agreed: string, auto: string;
let p1: string, p2: string;

const onLists = async (contactId: string) =>
  (await db.select({ l: contactListMembers.listId }).from(contactListMembers).where(eq(contactListMembers.contactId, contactId))).map((r) => r.l);

async function clean() {
  await db.delete(whatsappFlows).where(like(whatsappFlows.name, `${MARK}%`));
  const cs = (await db.select({ id: contacts.id }).from(contacts).where(like(contacts.name, `${MARK}%`))).map((c) => c.id);
  if (cs.length) await db.delete(contactListMembers).where(inArray(contactListMembers.contactId, cs));
  await db.delete(contacts).where(like(contacts.name, `${MARK}%`));
  await db.delete(contactLists).where(like(contactLists.name, `${MARK}%`));
  if (session.id) {
    await db.delete(profiles).where(eq(profiles.id, session.id));
    await db.execute(sql`delete from auth.users where id = ${session.id}`);
  }
}

beforeAll(async () => {
  await clean();
  // A real profile: who made the change is recorded against it.
  const [role] = await db.select({ id: roles.id }).from(roles).where(eq(roles.code, "counsellor"));
  session.id = randomUUID();
  const email = `${MARK.toLowerCase()}.${session.id.slice(0, 8)}@test.invalid`;
  await db.execute(sql`insert into auth.users (id, email) values (${session.id}, ${email})`);
  await db.insert(profiles).values({ id: session.id, fullName: `${MARK} user`, email, roleId: role.id });
  const mk = async (name: string, extra: Record<string, unknown> = {}) =>
    (await db.insert(contactLists).values({ name: `${MARK} ${name}`, ...extra } as never).returning({ id: contactLists.id }))[0].id;
  a = await mk("A");
  b = await mk("B");
  agreed = await mk("Agreed", { useForWhatsapp: true });
  auto = await mk("Auto", { autoRole: "students", batchId: null });
  const person = async (n: number) => (await db.insert(contacts).values({ name: `${MARK} p${n}`, phone: `+9198${run}${n}00` }).returning({ id: contacts.id }))[0].id;
  p1 = await person(1);
  p2 = await person(2);
  await db.insert(contactListMembers).values([
    { contactId: p1, listId: a }, { contactId: p1, listId: b }, { contactId: p2, listId: a },
  ]);
});
afterAll(clean);

describe("changing who is on which list", () => {
  it("removes people from one list only, leaving the other lists and the person", async () => {
    const out = await changeListMembership({ contactIds: [p1, p2], mode: "remove", fromListId: a });
    expect(out.success).toMatch(/Took 2 people off/);
    expect(await onLists(p1)).toEqual([b]);
    expect(await onLists(p2)).toEqual([]);
    const still = await db.select({ id: contacts.id, deletedAt: contacts.deletedAt }).from(contacts).where(inArray(contacts.id, [p1, p2]));
    expect(still).toHaveLength(2);
    expect(still.every((c) => c.deletedAt === null)).toBe(true);
    expect(audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "contact_list.members_remove" }));
  });

  it("moves people from one list to another", async () => {
    await db.insert(contactListMembers).values({ contactId: p2, listId: a }).onConflictDoNothing();
    const out = await changeListMembership({ contactIds: [p2], mode: "move", fromListId: a, toListId: b });
    expect(out.success).toMatch(/Moved 1 person from/);
    expect(await onLists(p2)).toEqual([b]);
  });

  it("adds people to another list without taking them off, and says who was already there", async () => {
    const out = await changeListMembership({ contactIds: [p1, p2], mode: "add", toListId: a });
    expect(out.success).toMatch(/Added 2 people/);
    const again = await changeListMembership({ contactIds: [p1, p2], mode: "add", toListId: a });
    expect(again.success).toMatch(/2 already on it/);
    expect((await onLists(p1)).sort()).toEqual([a, b].sort());
  });

  it("a preview changes nothing", async () => {
    const before = await onLists(p1);
    const out = await changeListMembership({ contactIds: [p1], mode: "remove", fromListId: a, dryRun: true });
    expect(out.preview).toMatchObject({ people: 1 });
    expect(await onLists(p1)).toEqual(before);
  });

  it("refuses to put people on a list that fills itself, but lets them leave one", async () => {
    const into = await changeListMembership({ contactIds: [p1], mode: "add", toListId: auto });
    expect(into.error).toMatch(/filled in automatically/);
    await db.insert(contactListMembers).values({ contactId: p1, listId: auto });
    const out = await changeListMembership({ contactIds: [p1], mode: "remove", fromListId: auto });
    expect(out.success).toMatch(/fills itself from profile forms/);
  });

  it("will not say somebody agreed to WhatsApp without being told, and then does it when confirmed", async () => {
    const preview = await changeListMembership({ contactIds: [p1], mode: "add", toListId: agreed, dryRun: true });
    expect(preview.preview?.noConsentYet).toBe(1);
    const refused = await changeListMembership({ contactIds: [p1], mode: "add", toListId: agreed });
    expect(refused.error).toMatch(/not on any list marked as agreed/);
    expect(await onLists(p1)).not.toContain(agreed);
    const done = await changeListMembership({ contactIds: [p1], mode: "add", toListId: agreed, confirmed: true });
    expect(done.success).toMatch(/Added 1 person/);
    // Now they are on an agreed list, so adding them to another agreed list needs no warning.
    const second = await db.insert(contactLists).values({ name: `${MARK} Agreed 2`, useForWhatsapp: true }).returning({ id: contactLists.id });
    const quiet = await changeListMembership({ contactIds: [p1], mode: "add", toListId: second[0].id, dryRun: true });
    expect(quiet.preview?.noConsentYet).toBe(0);
  });

  it("warns which automations would message newly added people", async () => {
    await db.insert(whatsappFlows).values({
      name: `${MARK} watcher`, audience: "contact", triggerType: "list_joined", isActive: true,
      triggerConfig: { listIds: [agreed], from: new Date().toISOString() },
    } as never);
    const out = await changeListMembership({ contactIds: [p2], mode: "add", toListId: agreed, dryRun: true });
    expect(out.preview?.watchedBy).toEqual([`${MARK} watcher`]);
  });

  it("takes only real, non-empty requests", async () => {
    expect((await changeListMembership({ contactIds: [], mode: "remove", fromListId: a })).error).toMatch(/Tick at least one/);
    expect((await changeListMembership({ contactIds: [p1], mode: "move", fromListId: a, toListId: a })).error).toMatch(/already on/);
    expect((await changeListMembership({ contactIds: [p1], mode: "remove" })).error).toMatch(/Choose the list/);
  });
});
