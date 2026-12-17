import "server-only";

import { getIntegrationCredentials } from "@/lib/integrations/credentials";
import { listMessageTemplates } from "@/lib/integrations/whatsapp/templates";

import { findTemplate, valueProblem } from "./template-values";

/**
 * Asks Meta what each named template takes and compares it with how many
 * values are about to be sent. Returns the first problem as a sentence, or
 * null when everything agrees.
 *
 * Fails OPEN: if WhatsApp is not connected, the list cannot be read, or a
 * template is not in it, there is nothing to compare against and nothing is
 * refused here. Meta still has the last word at send time. A check that could
 * block sending because Meta was slow would be worse than the error it
 * prevents.
 */
export async function templateValueProblem(
  checks: Array<{ name: string; language: string | null; given: number; label: string }>,
): Promise<string | null> {
  try {
    const { access_token: accessToken, waba_id: wabaId } = await getIntegrationCredentials("whatsapp", ["access_token", "waba_id"]);
    if (!accessToken || !wabaId) return null;
    const templates = await listMessageTemplates(wabaId, accessToken);
    for (const check of checks) {
      const template = findTemplate(templates, check.name, check.language);
      if (!template) continue;
      const problem = valueProblem(template, check.given, check.label);
      if (problem) return problem;
    }
    return null;
  } catch {
    return null;
  }
}
