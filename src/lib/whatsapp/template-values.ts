import type { MessageTemplate } from "@/lib/integrations/whatsapp/templates";

/**
 * What a template needs filled in, worked out from its own definition.
 *
 * Meta rejects a send whose number of values differs from the template's
 * (error 132000), one message at a time, after the fact. Checking here lets
 * the person who composes a broadcast or an automation be told before
 * anything goes out.
 *
 * Only the BODY's `{{1}}`, `{{2}}` … can be filled by this system. A variable
 * in a text header or in a button's web address is something Meta also
 * expects a value for, and nothing here sends one, so such a template can
 * never be sent successfully; it is named as such rather than left to fail.
 */

export interface TemplateNeeds {
  /** How many values the body takes: its highest `{{n}}`. */
  bodyValues: number;
  /** Parts of the template this system cannot fill, in words. Empty when it can send it. */
  cannotFill: string[];
}

const VARIABLE = /\{\{\s*(\d+)\s*\}\}/g;

function highest(text: string | undefined): number {
  const numbers = [...(text ?? "").matchAll(VARIABLE)].map((m) => Number(m[1]));
  return numbers.length === 0 ? 0 : Math.max(...numbers);
}

export function templateNeeds(template: MessageTemplate): TemplateNeeds {
  const header = template.components.find((c) => c.type === "HEADER");
  const body = template.components.find((c) => c.type === "BODY");
  const buttons = template.components.find((c) => c.type === "BUTTONS")?.buttons ?? [];

  const cannotFill: string[] = [];
  if (header?.format === "TEXT" && highest(header.text) > 0) {
    cannotFill.push("a variable in its header");
  }
  if (buttons.some((b) => b.type === "URL" && /\{\{\s*\d+\s*\}\}/.test(b.url ?? ""))) {
    cannotFill.push("a variable in a button's web address");
  }
  return { bodyValues: highest(body?.text), cannotFill };
}

/**
 * A plain sentence saying what is wrong, or null when the number of values
 * is right. `label` names which template this is about ("Version B").
 */
export function valueProblem(template: MessageTemplate, given: number, label = "This template"): string | null {
  const needs = templateNeeds(template);
  if (needs.cannotFill.length > 0) {
    return `${label} (“${template.name}”) has ${needs.cannotFill.join(" and ")}. The CRM can only fill the message body, so Meta would reject every message. Create a version with the variables in the body only.`;
  }
  if (given !== needs.bodyValues) {
    const plural = (n: number) => `${n} value${n === 1 ? "" : "s"}`;
    return `${label} (“${template.name}”) takes ${plural(needs.bodyValues)} ({{1}}${needs.bodyValues > 1 ? `…{{${needs.bodyValues}}}` : ""}) but ${given === 0 ? "none are" : `${given} ${given === 1 ? "is" : "are"}`} set. Meta would reject every message with “number of parameters does not match”.`;
  }
  return null;
}

/** The template with this name and language, or the same name in any language when that exact one is not listed. */
export function findTemplate(templates: MessageTemplate[], name: string, language: string | null | undefined): MessageTemplate | null {
  const sameName = templates.filter((t) => t.name === name);
  return sameName.find((t) => t.language === language) ?? sameName[0] ?? null;
}
