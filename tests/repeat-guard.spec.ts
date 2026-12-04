/**
 * One template message per number, against a real database. Only the network
 * call that actually sends is mocked.
 */
import { config as loadEnv } from "dotenv";
import { eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");
if (!process.env.INTEGRATION_ENCRYPTION_KEY) throw new Error("INTEGRATION_ENCRYPTION_KEY is not set.");
process.env.CRON_SECRET ??= "test-cron-secret";

vi.mock("../src/lib/integrations/whatsapp/client", () => ({ sendTemplateMessage: vi.fn() }));
vi.mock("../src/lib/notifications/notify", () => ({ notify: vi.fn() }));

const { sendTemplateMessage } = await import("../src/lib/integrations/whatsapp/client");
const { GET: sweepRoute } = await import("../src/app/api/cron/whatsapp-broadcast-sweep/route");
const { advanceRuns } = await import("../src/lib/whatsapp/flow-runner");
const { alreadyReceived, recordTemplateSend } = await import("../src/lib/whatsapp/repeat-guard");
const { db } = await import("../src/lib/db/client");
const {
  contactListMembers, contactLists, contacts, leads, whatsappBroadcastRecipients, whatsappBroadcasts,
  whatsappChatRules, whatsappFlowRunEvents, whatsappFlowRuns, whatsappFlowSteps, whatsappFlows, whatsappTemplateSends,
} = await import("../src/lib/db/schema");
const { setIntegrationCredential, deleteIntegrationCredential } = await import("../src/lib/integrations/credentials");

const MARK = "RepeatGuardTest";
const run = String(Math.floor(Math.random() * 90000) + 10000);
const phone = (n: number) => `+9198${run}${n}00`;
const T = `rg_${run}_welcome`;

async function clean() {
  const flowIds = (await db.select({ id: whatsappFlows.id }).from(whatsappFlows).where(like(whatsappFlows.name, `${MARK}%`))).map((f) => f.id);
  if (flowIds.length) {
    const runIds = (await db.select({ id: whatsappFlowRuns.id }).from(whatsappFlowRuns).where(inArray(whatsappFlowRuns.flowId, flowIds))).map((r) => r.id);
    if (runIds.length) await db.delete(whatsappFlowRunEvents).where(inArray(whatsappFlowRunEvents.runId, runIds));
  }
  await db.delete(whatsappFlows).where(like(whatsappFlows.name, `${MARK}%`));
  const cs = (await db.select({ id: contacts.id }).from(contacts).where(like(contacts.name, `${MARK}%`))).map((c) => c.id);
  if (cs.length) await db.delete(contactListMembers).where(inArray(contactListMembers.contactId, cs));
  await db.delete(contacts).where(like(contacts.name, `${MARK}%`));
  await db.delete(contactLists).where(like(contactLists.name, `${MARK}%`));
  await db.delete(whatsappBroadcasts).where(like(whatsappBroadcasts.name, `${MARK}%`));
  await db.delete(leads).where(like(leads.studentName, `${MARK}%`));
  await db.delete(whatsappTemplateSends).where(like(whatsappTemplateSends.templateName, `rg_${run}%`));
}

let listId: string;
beforeAll(async () => {
  await clean();
  await setIntegrationCredential("whatsapp", "access_token", "t");
  await setIntegrationCredential("whatsapp", "phone_number_id", "123");
  const [l] = await db.insert(contactLists).values({ name: `${MARK} list`, useForWhatsapp: true }).returning({ id: contactLists.id });
  listId = l.id;
});
afterAll(async () => {
  await clean();
  await deleteIntegrationCredential("whatsapp", "access_token");
  await deleteIntegrationCredential("whatsapp", "phone_number_id");
});
beforeEach(() => {
  vi.mocked(sendTemplateMessage).mockReset();
  vi.mocked(sendTemplateMessage).mockImplementation(async () => `wamid.rg_${Math.random().toString(36).slice(2)}`);
});

describe("the ledger", () => {
  it("matches a number however it was written, by template, inside the window, and can ignore one source", async () => {
    await recordTemplateSend({ phone: `98${run}100`.replace(/^/, "+91"), templateName: T, source: "broadcast", sourceId: null });
    // Same person, written differently; another template; a number never messaged.
    const got = await alreadyReceived([phone(1), `+91 ${phone(1).slice(3, 8)} ${phone(1).slice(8)}`, phone(2)], [T], { days: 90 });
    expect([...got.keys()]).toEqual([phone(1)]);
    expect((await alreadyReceived([phone(1)], [`rg_${run}_other`], { days: 90 })).size).toBe(0);
    // Window: a window of 0 turns it off.
    expect((await alreadyReceived([phone(1)], [T], { days: 0 })).size).toBe(0);
    // The same source can be excluded (an automation that uses one template twice on purpose).
    const flow = "00000000-0000-0000-0000-0000000000aa";
    await recordTemplateSend({ phone: phone(3), templateName: T, source: "automation", sourceId: flow });
    expect((await alreadyReceived([phone(3)], [T], { days: 90 })).size).toBe(1);
    expect((await alreadyReceived([phone(3)], [T], { days: 90, exclude: { source: "automation", sourceId: flow } })).size).toBe(0);
  });
});

describe("automations", () => {
  async function flowWith(name: string, steps: string[]) {
    const [f] = await db.insert(whatsappFlows).values({ name: `${MARK} ${name}`, audience: "contact", triggerType: "manual", isActive: true }).returning({ id: whatsappFlows.id });
    await db.insert(whatsappFlowSteps).values(
      steps.map((templateName, i) => ({ flowId: f.id, position: i + 1, kind: "send_template" as const, config: { templateName, templateLanguage: "en_US", params: [] } })),
    );
    return f.id;
  }
  async function person(name: string, number: string) {
    const [c] = await db.insert(contacts).values({ name: `${MARK} ${name}`, phone: number }).returning({ id: contacts.id });
    await db.insert(contactListMembers).values({ contactId: c.id, listId });
    return c.id;
  }

  it("two automations with the same template reach one number once; the second is skipped, not failed", async () => {
    const a = await flowWith("A", [T]);
    const b = await flowWith("B", [T]);
    const c = await person("one", phone(4));
    await db.insert(whatsappFlowRuns).values({ flowId: a, contactId: c, status: "running", wakeAt: new Date() });
    await advanceRuns();
    expect(vi.mocked(sendTemplateMessage).mock.calls.filter((call) => call[2] === phone(4))).toHaveLength(1);

    await db.insert(whatsappFlowRuns).values({ flowId: b, contactId: c, status: "running", wakeAt: new Date() });
    await advanceRuns();
    expect(vi.mocked(sendTemplateMessage).mock.calls.filter((call) => call[2] === phone(4))).toHaveLength(1);

    const [runB] = await db.select().from(whatsappFlowRuns).where(eq(whatsappFlowRuns.flowId, b));
    expect(runB.status).toBe("completed");
    const events = await db.select().from(whatsappFlowRunEvents).where(eq(whatsappFlowRunEvents.runId, runB.id));
    expect(events.find((e) => e.kind === "skipped")?.detail).toMatch(/already received/);
  });

  it("an automation may use the same template twice in its own steps", async () => {
    const f = await flowWith("twice", [`rg_${run}_twice`, `rg_${run}_twice`]);
    const c = await person("two", phone(5));
    await db.insert(whatsappFlowRuns).values({ flowId: f, contactId: c, status: "running", wakeAt: new Date() });
    await advanceRuns();
    expect(vi.mocked(sendTemplateMessage).mock.calls.filter((call) => call[2] === phone(5))).toHaveLength(2);
  });

  it("the repeat window can be switched off", async () => {
    await db.update(whatsappChatRules).set({ repeatWindowDays: 0 }).where(eq(whatsappChatRules.id, "default"));
    try {
      const f = await flowWith("off", [T]);
      // phone(4) already had T in the first test above.
      const [existing] = await db.select({ id: contacts.id }).from(contacts).where(eq(contacts.phone, phone(4)));
      await db.insert(whatsappFlowRuns).values({ flowId: f, contactId: existing.id, status: "running", wakeAt: new Date() });
      await advanceRuns();
      expect(vi.mocked(sendTemplateMessage).mock.calls.filter((call) => call[2] === phone(4))).toHaveLength(1);
    } finally {
      await db.update(whatsappChatRules).set({ repeatWindowDays: 90 }).where(eq(whatsappChatRules.id, "default"));
    }
  });
});

describe("broadcasts", () => {
  async function broadcast(name: string, templateName: string, allowRepeat = false) {
    const [b] = await db
      .insert(whatsappBroadcasts)
      .values({ name: `${MARK} ${name}`, templateName, templateLanguage: "en_US", status: "sending", totalRecipients: 1, allowRepeat })
      .returning({ id: whatsappBroadcasts.id });
    return b.id;
  }
  async function queue(broadcastId: string, number: string) {
    const [l] = await db.insert(leads).values({ studentName: `${MARK} lead ${Math.random().toString(36).slice(2, 7)}`, primaryPhone: number }).returning({ id: leads.id });
    await db.insert(whatsappBroadcastRecipients).values({ broadcastId, leadId: l.id, phone: number, status: "queued" });
  }
  const sentTo = (n: string) => vi.mocked(sendTemplateMessage).mock.calls.filter((call) => call[2] === n).length;

  it("skips a number that already had the template, and sends it once when two broadcasts queue the same number", async () => {
    const t = `rg_${run}_bc`;
    const first = await broadcast("first", t);
    const second = await broadcast("second", t);
    await queue(first, phone(6));
    await queue(second, phone(6));
    const res = await sweepRoute(new Request("https://example.com/x", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect(res.status).toBe(200);
    expect(sentTo(phone(6))).toBe(1);
    const rows = await db.select().from(whatsappBroadcastRecipients).where(inArray(whatsappBroadcastRecipients.broadcastId, [first, second]));
    expect(rows.map((r) => r.status).sort()).toEqual(["failed", "sent"]);
    expect(rows.find((r) => r.status === "failed")?.errorMessage).toMatch(/already received/);

    // A third broadcast of the same template, later, is skipped from the ledger.
    const third = await broadcast("third", t);
    await queue(third, phone(6));
    await sweepRoute(new Request("https://example.com/x", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect(sentTo(phone(6))).toBe(1);

    // Unless it was sent again on purpose.
    const again = await broadcast("again", t, true);
    await queue(again, phone(6));
    await sweepRoute(new Request("https://example.com/x", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect(sentTo(phone(6))).toBe(2);
  });

  it("a number that had the message from an automation is skipped by a broadcast", async () => {
    const t = `rg_${run}_cross`;
    await recordTemplateSend({ phone: phone(7), templateName: t, source: "automation", sourceId: null });
    const b = await broadcast("cross", t);
    await queue(b, phone(7));
    await sweepRoute(new Request("https://example.com/x", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect(sentTo(phone(7))).toBe(0);
  });
});
