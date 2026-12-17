import { describe, expect, it } from "vitest";

import type { MessageTemplate } from "../src/lib/integrations/whatsapp/templates";
import { findTemplate, templateNeeds, valueProblem } from "../src/lib/whatsapp/template-values";

const tpl = (name: string, components: MessageTemplate["components"], language = "en"): MessageTemplate => ({
  id: name, name, language, category: "MARKETING", status: "APPROVED", components,
});

describe("what a template needs filled in", () => {
  it("counts the body's highest {{n}}, whatever order they appear in", () => {
    expect(templateNeeds(tpl("a", [{ type: "BODY", text: "Hi {{1}}, your batch {{2}} starts {{3}}" }])).bodyValues).toBe(3);
    expect(templateNeeds(tpl("b", [{ type: "BODY", text: "Hello, no variables here" }])).bodyValues).toBe(0);
    expect(templateNeeds(tpl("c", [{ type: "BODY", text: "{{2}} then {{1}}" }])).bodyValues).toBe(2);
  });

  it("flags a variable in a text header or a button address, which the CRM cannot fill", () => {
    const header = templateNeeds(tpl("h", [{ type: "HEADER", format: "TEXT", text: "Hi {{1}}" }, { type: "BODY", text: "Body" }]));
    expect(header.cannotFill).toEqual(["a variable in its header"]);
    const button = templateNeeds(
      tpl("u", [{ type: "BODY", text: "Body" }, { type: "BUTTONS", buttons: [{ type: "URL", text: "Open", url: "https://x.test/{{1}}" }] }]),
    );
    expect(button.cannotFill).toEqual(["a variable in a button's web address"]);
    // A fixed address, a media header and quick replies are all fine.
    const fine = templateNeeds(
      tpl("f", [
        { type: "HEADER", format: "IMAGE" },
        { type: "BODY", text: "Hi {{1}}" },
        { type: "BUTTONS", buttons: [{ type: "URL", text: "Open", url: "https://x.test/" }, { type: "QUICK_REPLY", text: "Yes" }] },
      ]),
    );
    expect(fine.cannotFill).toEqual([]);
  });
});

describe("the sentence a person is shown", () => {
  const two = tpl("fee_reminder", [{ type: "BODY", text: "Hi {{1}}, {{2}} is due" }]);

  it("says nothing when the number of values is right", () => {
    expect(valueProblem(two, 2)).toBeNull();
    expect(valueProblem(tpl("plain", [{ type: "BODY", text: "No variables" }]), 0)).toBeNull();
  });

  it("names the template and both numbers when they differ", () => {
    expect(valueProblem(two, 1, "Version B")).toMatch(/Version B.*fee_reminder.*takes 2 values.*but 1 is set/);
    expect(valueProblem(two, 3)).toMatch(/takes 2 values.*but 3 are set/);
    expect(valueProblem(two, 0)).toMatch(/but none are set/);
    expect(valueProblem(tpl("plain", [{ type: "BODY", text: "No variables" }]), 1)).toMatch(/takes 0 values/);
  });

  it("refuses a template the CRM can never send, however many values are given", () => {
    const t = tpl("hv", [{ type: "HEADER", format: "TEXT", text: "Hi {{1}}" }, { type: "BODY", text: "Body {{1}}" }]);
    expect(valueProblem(t, 1)).toMatch(/variable in its header/);
  });
});

describe("finding the template Meta lists", () => {
  const list = [tpl("welcome", [], "en_US"), tpl("welcome", [], "ml"), tpl("other", [], "en_US")];
  it("prefers the same language, falls back to the same name, and is null when unknown", () => {
    expect(findTemplate(list, "welcome", "ml")?.language).toBe("ml");
    expect(findTemplate(list, "welcome", "hi")?.name).toBe("welcome");
    expect(findTemplate(list, "nothing", "en_US")).toBeNull();
  });
});
