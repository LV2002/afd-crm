/**
 * What we send is in the person's chat, and a reply knows what it answers.
 * Real database; only the call that actually sends to Meta is mocked.
 */
import { createHmac } from "node:crypto";

import { config as loadEnv } from "dotenv";
import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");
if (!process.env.INTEGRATION_ENCRYPTION_KEY) throw new Error("INTEGRATION_ENCRYPTION_KEY is not set.");
process.env.CRON_SECRET ??= "test-cron-secret";

vi.mock("../src/lib/integrations/whatsapp/client", async (original) => ({
  ...(await original<typeof import("../src/lib/integrations/whatsapp/client")>()),
  sendTemplateMessage: vi.fn(),
}));
vi.mock("../src/lib/notifications/notify", () => ({ notify: vi.fn() }));

const { sendTemplateMessage } = await import("../src/lib/integrations/whatsapp/client");
const { GET: sweepRoute } = await import("../src/app/api/cron/whatsapp-broadcast-sweep/route");
const { POST: webhook } = await import("../src/app/api/webhooks/whatsapp/route");
const { advanceRuns } = await import("../src/lib/whatsapp/flow-runner");
const { db } = await import("../src/lib/db/client");
const {
  contactListMembers, contactLists, contacts, leadIdentifiers, leads, webhookEvents, whatsappBroadcastRecipients,
  whatsappBroadcasts, whatsappFlowRunEvents, whatsappFlowRuns, whatsappFlowSteps, whatsappFlows, whatsappMessages, whatsappTemplateSends,
} = await import("../src/lib/db/schema");
const { setIntegrationCredential, deleteIntegrationCredential } = await import("../src/lib/integrations/credentials");

const MARK = "ChatRecordTest";
const run = String(Math.floor(Math.random() * 90000) + 10000);
const phone = (n: number) => `+9198${run}${n}00`;
const APP_SECRET = "chat-record-secret";
const PNID = `${MARK}-pnid`;
const T = `cr_${run}_hello`;

async function clean() {
  const phones = [1, 2, 3, 4, 5].map(phone);
  const flowIds = (await db.select({ id: whatsappFlows.id }).from(whatsappFlows).where(like(whatsappFlows.name, `${MARK}%`))).map((f) => f.id);
  if (flowIds.length) {
    const runIds = (await db.select({ id: whatsappFlowRuns.id }).from(whatsappFlowRuns).where(inArray(whatsappFlowRuns.flowId, flowIds))).map((r) => r.id);
    if (runIds.length) await db.delete(whatsappFlowRunEvents).where(inArray(whatsappFlowRunEvents.runId, runIds));
  }
  await db.delete(whatsappFlows).where(like(whatsappFlows.name, `${MARK}%`));
  await db.delete(whatsappMessages).where(inArray(whatsappMessages.toPhone, phones));
  await db.delete(whatsappMessages).where(inArray(whatsappMessages.fromPhone, phones));
  const ls = (await db.select({ id: leads.id }).from(leads).where(like(leads.studentName, `${MARK}%`))).map((l) => l.id);
  if (ls.length) {
    await db.delete(whatsappMessages).where(inArray(whatsappMessages.leadId, ls));
    await db.delete(leadIdentifiers).where(inArray(leadIdentifiers.leadId, ls));
  }
  const cs = (await db.select({ id: contacts.id }).from(contacts).where(like(contacts.name, `${MARK}%`))).map((c) => c.id);
  if (cs.length) await db.delete(contactListMembers).where(inArray(contactListMembers.contactId, cs));
  await db.delete(contacts).where(like(contacts.name, `${MARK}%`));
  await db.delete(contactLists).where(like(contactLists.name, `${MARK}%`));
  await db.delete(whatsappBroadcasts).where(like(whatsappBroadcasts.name, `${MARK}%`));
  await db.delete(leads).where(like(leads.studentName, `${MARK}%`));
  await db.delete(whatsappTemplateSends).where(like(whatsappTemplateSends.templateName, `cr_${run}%`));
  await db.delete(webhookEvents).where(eq(webhookEvents.source, "whatsapp"));
}

beforeAll(async () => {
  await clean();
  await setIntegrationCredential("whatsapp", "access_token", "t");
  await setIntegrationCredential("whatsapp", "phone_number_id", PNID);
  await setIntegrationCredential("whatsapp", "app_secret", APP_SECRET);
  vi.mocked(sendTemplateMessage).mockImplementation(async () => `wamid.cr_${Math.random().toString(36).slice(2)}`);
});
afterAll(async () => {
  await clean();
  for (const key of ["access_token", "phone_number_id", "app_secret"]) await deleteIntegrationCredential("whatsapp", key);
});

describe("what we send is in the chat", () => {
  it("a broadcast message appears in the lead's chat, labelled, with what it said", async () => {
    const [lead] = await db.insert(leads).values({ studentName: `${MARK} lead`, primaryPhone: phone(1) }).returning({ id: leads.id });
    const [b] = await db
      .insert(whatsappBroadcasts)
      .values({ name: `${MARK} August reminder`, templateName: T, templateLanguage: "en_US", status: "sending", totalRecipients: 1 })
      .returning({ id: whatsappBroadcasts.id });
    await db.insert(whatsappBroadcastRecipients).values({ broadcastId: b.id, leadId: lead.id, phone: phone(1), status: "queued", params: ["Anjali", "NID"] });
    await sweepRoute(new Request("https://example.com/x", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));

    const [m] = await db.select().from(whatsappMessages).where(eq(whatsappMessages.leadId, lead.id));
    expect(m).toMatchObject({ direction: "outbound", messageType: "template", templateName: T, status: "sent", toPhone: phone(1) });
    expect(m.originLabel).toBe(`Broadcast · ${MARK} August reminder`);
    expect(m.body).toBe("Anjali · NID"); // the template's wording isn't reachable without Meta; the values are the fallback
    expect(m.waMessageId).toMatch(/^wamid\.cr_/);
  });

  it("a database automation's message lands in the lead's chat when that person is a lead, else in the number's own chat", async () => {
    const [list] = await db.insert(contactLists).values({ name: `${MARK} list`, useForWhatsapp: true }).returning({ id: contactLists.id });
    const [f] = await db.insert(whatsappFlows).values({ name: `${MARK} Admit card`, audience: "contact", triggerType: "manual", isActive: true }).returning({ id: whatsappFlows.id });
    await db.insert(whatsappFlowSteps).values({ flowId: f.id, position: 1, kind: "send_template", config: { templateName: `cr_${run}_flow`, templateLanguage: "en_US", params: [] } });

    // A database person who is also a lead (found by phone), and one who is not.
    const [lead] = await db.insert(leads).values({ studentName: `${MARK} lead two`, primaryPhone: phone(2) }).returning({ id: leads.id });
    await db.insert(leadIdentifiers).values({ leadId: lead.id, kind: "phone", valueNormalised: phone(2) });
    for (const [name, number] of [["a", phone(2)], ["b", phone(3)]] as const) {
      const [c] = await db.insert(contacts).values({ name: `${MARK} ${name}`, phone: number }).returning({ id: contacts.id });
      await db.insert(contactListMembers).values({ contactId: c.id, listId: list.id });
      await db.insert(whatsappFlowRuns).values({ flowId: f.id, contactId: c.id, status: "running", wakeAt: new Date() });
    }
    await advanceRuns();

    const inLeadChat = await db.select().from(whatsappMessages).where(and(eq(whatsappMessages.leadId, lead.id), eq(whatsappMessages.templateName, `cr_${run}_flow`)));
    expect(inLeadChat).toHaveLength(1);
    expect(inLeadChat[0].originLabel).toBe(`Automation · ${MARK} Admit card`);
    const byNumber = await db.select().from(whatsappMessages).where(eq(whatsappMessages.toPhone, phone(3)));
    expect(byNumber).toHaveLength(1);
    expect(byNumber[0].leadId).toBeNull();
  });
});

describe("what is fetched straight away", () => {
  it("photos and voice notes (the things somebody must see or hear to answer) are; video and documents wait for the sweep or a click", async () => {
    const { worthFetchingInline } = await import("../src/lib/whatsapp/inbound-media");
    expect(worthFetchingInline("image/jpeg")).toBe(true);
    expect(worthFetchingInline("audio/ogg; codecs=opus")).toBe(true);
    expect(worthFetchingInline("video/mp4")).toBe(false);
    expect(worthFetchingInline("application/pdf")).toBe(false);
    expect(worthFetchingInline("audio/ogg", 9 * 1024 * 1024)).toBe(false);
  });
});

describe("a reply knows what it answers", () => {
  it("keeps the message a swipe-reply or template button was answering", async () => {
    const original = `wamid.cr_orig_${run}`;
    const reply = `wamid.cr_reply_${run}`;
    const body = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{
        id: "waba1",
        changes: [{
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { phone_number_id: PNID, display_phone_number: "911234567890" },
            contacts: [{ profile: { name: `${MARK} Replier` }, wa_id: phone(4).slice(1) }],
            messages: [{ id: reply, from: phone(4).slice(1), timestamp: "1700000000", type: "text", text: { body: "Yes please" }, context: { id: original, from: "911234567890" } }],
          },
        }],
      }],
    });
    const res = await webhook(new Request("https://example.com/api/webhooks/whatsapp", {
      method: "POST",
      headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(body, "utf8").digest("hex")}` },
      body,
    }));
    expect(res.status).toBe(200);
    const [m] = await db.select().from(whatsappMessages).where(eq(whatsappMessages.waMessageId, reply));
    expect(m.replyToWaMessageId).toBe(original);
  });
});
