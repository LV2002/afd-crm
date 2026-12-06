import { createHmac } from "node:crypto";

import { config as loadEnv } from "dotenv";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { OUTCOME_LABEL, applyShow, outcomeOf, parseShow, reasonFor } from "../src/lib/whatsapp/broadcast-recipients";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });

vi.mock("../src/lib/notifications/notify", () => ({ notify: vi.fn() }));

const none = { delivered_at: null, read_at: null, failed_at: null };

describe("one plain result for each person", () => {
  it("reads the state of a recipient the way a person would", () => {
    expect(outcomeOf({ ...none, status: "queued" })).toBe("waiting");
    expect(outcomeOf({ ...none, status: "sent" })).toBe("sent");
    expect(outcomeOf({ ...none, status: "sent", delivered_at: "x" })).toBe("delivered");
    expect(outcomeOf({ ...none, status: "sent", delivered_at: "x", read_at: "y" })).toBe("read");
    expect(outcomeOf({ ...none, status: "sent", failed_at: "x" })).toBe("not_delivered");
    expect(outcomeOf({ ...none, status: "failed" })).toBe("not_sent");
    // Delivered wins over an earlier failure report (Meta can retry).
    expect(outcomeOf({ ...none, status: "sent", failed_at: "x", delivered_at: "y" })).toBe("delivered");
    expect(OUTCOME_LABEL.not_delivered).toBe("Not delivered");
  });

  it("gives the reason Meta gave, and says what 'no report yet' means", () => {
    expect(reasonFor("not_delivered", "Error 131026: not on WhatsApp")).toBe("Error 131026: not on WhatsApp");
    expect(reasonFor("not_sent", "Skipped: already received this message on 3 Dec 2026.")).toMatch(/already received/);
    expect(reasonFor("sent", null)).toMatch(/not yet said it arrived/);
    expect(reasonFor("delivered", "stale text")).toBe("");
  });

  it("falls back to everyone for an unknown filter", () => {
    expect(parseShow("problem")).toBe("problem");
    expect(parseShow("nonsense")).toBe("all");
    expect(parseShow(null)).toBe("all");
  });

  it("builds the filter for 'did not get through' as refused OR accepted-but-undelivered", () => {
    const calls: string[] = [];
    const chain: Record<string, (...a: string[]) => unknown> = {};
    for (const m of ["not", "is", "eq", "or"]) chain[m] = (...a) => (calls.push(`${m}:${a.join("|")}`), chain);
    applyShow(chain, "problem");
    expect(calls).toEqual(["or:status.eq.failed,and(failed_at.not.is.null,delivered_at.is.null)"]);
  });
});

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");
if (!process.env.INTEGRATION_ENCRYPTION_KEY) throw new Error("INTEGRATION_ENCRYPTION_KEY is not set.");

const { POST: webhook } = await import("../src/app/api/webhooks/whatsapp/route");
const { db } = await import("../src/lib/db/client");
const { leads, webhookEvents, whatsappBroadcastRecipients, whatsappBroadcasts } = await import("../src/lib/db/schema");
const { setIntegrationCredential, deleteIntegrationCredential } = await import("../src/lib/integrations/credentials");

const MARK = "BroadcastRecipientsTest";
const SECRET = "br-secret";
const run = String(Math.floor(Math.random() * 90000) + 10000);

async function clean() {
  await db.delete(whatsappBroadcasts).where(like(whatsappBroadcasts.name, `${MARK}%`));
  await db.delete(leads).where(like(leads.studentName, `${MARK}%`));
  await db.delete(webhookEvents).where(eq(webhookEvents.source, "whatsapp"));
}
function statusBody(id: string, status: string, errors?: unknown[]) {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: "w", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "p" }, statuses: [{ id, status, timestamp: "1700000100", recipient_id: "919800000000", ...(errors ? { errors } : {}) }] } }] }],
  });
}
async function post(body: string) {
  return webhook(new Request("https://example.com/api/webhooks/whatsapp", {
    method: "POST",
    headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}` },
    body,
  }));
}

beforeAll(async () => {
  await clean();
  await setIntegrationCredential("whatsapp", "app_secret", SECRET);
});
afterAll(async () => {
  await clean();
  await deleteIntegrationCredential("whatsapp", "app_secret");
});

describe("what Meta says after it accepts a broadcast message", () => {
  it("keeps the reason a message was accepted and then not delivered, and does not mark a delivered one failed", async () => {
    const [b] = await db.insert(whatsappBroadcasts).values({ name: `${MARK} b`, templateName: "t", templateLanguage: "en_US", status: "completed", totalRecipients: 2 }).returning({ id: whatsappBroadcasts.id });
    const mk = async (n: number, wamid: string) => {
      const [l] = await db.insert(leads).values({ studentName: `${MARK} ${n}`, primaryPhone: `+9198${run}${n}00` }).returning({ id: leads.id });
      await db.insert(whatsappBroadcastRecipients).values({ broadcastId: b.id, leadId: l.id, phone: `+9198${run}${n}00`, status: "sent", waMessageId: wamid, sentAt: new Date() });
    };
    await mk(1, `wamid.br_a_${run}`);
    await mk(2, `wamid.br_b_${run}`);

    expect((await post(statusBody(`wamid.br_a_${run}`, "failed", [{ code: 131026, title: "Message undeliverable" }]))).status).toBe(200);
    // The other one is delivered, and then a stray failure arrives: delivered must win.
    await post(statusBody(`wamid.br_b_${run}`, "delivered"));
    await post(statusBody(`wamid.br_b_${run}`, "failed", [{ code: 131049, title: "Not delivered" }]));

    const rows = await db.select().from(whatsappBroadcastRecipients).where(eq(whatsappBroadcastRecipients.broadcastId, b.id));
    const a = rows.find((r) => r.waMessageId === `wamid.br_a_${run}`)!;
    const delivered = rows.find((r) => r.waMessageId === `wamid.br_b_${run}`)!;
    expect(a.failedAt).not.toBeNull();
    expect(a.errorMessage).toMatch(/not on WhatsApp/);
    expect(a.status).toBe("sent"); // it did leave; it just did not arrive
    expect(outcomeOf({ status: a.status, delivered_at: null, read_at: null, failed_at: a.failedAt?.toISOString() ?? null })).toBe("not_delivered");
    expect(delivered.deliveredAt).not.toBeNull();
    expect(delivered.failedAt).toBeNull();
  });
});
