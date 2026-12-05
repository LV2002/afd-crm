import { getIntegrationCredentials } from "@/lib/integrations/credentials";
import { listMessageTemplates, type MessageTemplate } from "@/lib/integrations/whatsapp/templates";

/**
 * The words of a template, with a person's own values filled in.
 *
 * A template message is stored by name, and Meta keeps the wording. For a
 * conversation to read like WhatsApp (what did we actually say to Anjali?) the
 * wording has to be shown, so it is fetched from Meta and cached for a few
 * minutes per server instance: one list call serves a whole broadcast, not one
 * per recipient. Failing to get it is never a reason to fail a send; the
 * caller falls back to the name and the values.
 */

const TTL_MS = 5 * 60_000;
const RETRY_AFTER_FAILURE_MS = 60_000;
let cache: { at: number; templates: MessageTemplate[] } | null = null;
let failedAt = 0;

async function templates(): Promise<MessageTemplate[] | null> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.templates;
  if (Date.now() - failedAt < RETRY_AFTER_FAILURE_MS) return cache?.templates ?? null;
  try {
    const { access_token: accessToken, waba_id: wabaId } = await getIntegrationCredentials("whatsapp", ["access_token", "waba_id"]);
    if (!accessToken || !wabaId) return null;
    cache = { at: Date.now(), templates: await listMessageTemplates(wabaId, accessToken) };
    return cache.templates;
  } catch {
    failedAt = Date.now();
    return cache?.templates ?? null;
  }
}

/** Fills {{1}}, {{2}}… with the values, leaving a blank untouched rather than inventing text. */
export function fillPlaceholders(text: string, params: string[]): string {
  return text.replace(/\{\{\s*(\d+)\s*\}\}/g, (whole, n: string) => params[Number(n) - 1] ?? whole);
}

/** The message as the person read it, or null when the template's wording can't be had right now. */
export async function renderTemplateText(name: string, language: string, params: string[]): Promise<string | null> {
  const all = await templates();
  const found = all?.find((t) => t.name === name && t.language === language) ?? all?.find((t) => t.name === name);
  const body = found?.components.find((c) => c.type === "BODY")?.text;
  if (!body) return null;
  const header = found?.components.find((c) => c.type === "HEADER" && c.format === "TEXT")?.text;
  const footer = found?.components.find((c) => c.type === "FOOTER")?.text;
  return [header ? `*${fillPlaceholders(header, params)}*` : null, fillPlaceholders(body, params), footer ? `_${footer}_` : null]
    .filter(Boolean)
    .join("\n\n");
}
