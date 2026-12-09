import { config as loadEnv } from "dotenv";
import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { planLeadUpdate, tidyName, type LeadSnapshot } from "../src/lib/profile-form/apply-to-lead";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });

describe("tidyName", () => {
  it("tidies ALL CAPS and all lowercase, leaves a name somebody cased alone, keeps initials as capitals", () => {
    expect(tidyName("THERESA JEES THARAYIL")).toBe("Theresa Jees Tharayil");
    expect(tidyName("anju mohan")).toBe("Anju Mohan");
    expect(tidyName("SELIN M A")).toBe("Selin M A");
    expect(tidyName("Diya P S")).toBe("Diya P S");
    expect(tidyName("O'NEIL-SMITH")).toBe("O'Neil-Smith");
    expect(tidyName("  Anju   Mohan ,")).toBe("Anju Mohan");
    expect(tidyName("McDonald Rao")).toBe("McDonald Rao"); // mixed case is somebody's own
    expect(tidyName("")).toBe("");
    expect(tidyName("1234")).toBe("");
  });
});

const lead = (over: Partial<LeadSnapshot> = {}): LeadSnapshot => ({
  studentName: "Anju (NIFT)",
  primaryPhone: "+919847000001",
  email: null, dob: null, city: null, pincode: null, schoolCollege: null,
  fatherName: null, motherName: null, parentPhone: null, whatsappPhone: null, examYear: null,
  ...over,
});

describe("what a profile form changes on a lead", () => {
  it("replaces the name with the student's own, and fills blanks", () => {
    const { patch, changes } = planLeadUpdate(lead(), {
      full_name: "ANJU MOHAN", email: "Anju@Example.com", dob: "2008-04-12", city: "Kochi", pincode: "682028",
      last_school_attended: "Sacred Heart", father_name: "Mohan K", mother_name: "Latha", father_phone: "98470 12345", target_exam_year: "2027",
    });
    expect(patch).toMatchObject({
      studentName: "Anju Mohan", email: "anju@example.com", dob: "2008-04-12", city: "Kochi", pincode: "682028",
      schoolCollege: "Sacred Heart", fatherName: "Mohan K", motherName: "Latha", parentPhone: "+919847012345", examYear: "2027",
    });
    expect(changes.find((c) => c.field === "studentName")).toMatchObject({ from: "Anju (NIFT)", to: "Anju Mohan" });
  });

  it("never overwrites what a counsellor recorded — except the name", () => {
    const { patch } = planLeadUpdate(
      lead({ city: "Ernakulam", email: "a@b.co", fatherName: "Mohan Kumar" }),
      { full_name: "Anju Mohan", city: "Kochi", email: "other@b.co", father_name: "Mohan K" },
    );
    expect(patch).toEqual({ studentName: "Anju Mohan" });
  });

  it("does nothing when the name already matches", () => {
    expect(planLeadUpdate(lead({ studentName: "Anju Mohan" }), { full_name: "Anju Mohan" }).changes).toEqual([]);
  });

  it("never changes the phone number the lead is identified by; a different WhatsApp number is kept in its own field", () => {
    const same = planLeadUpdate(lead(), { phone: "9847000001" });
    expect(same.patch).toEqual({});
    const different = planLeadUpdate(lead(), { phone: "98470 99999" });
    expect(different.patch).toEqual({ whatsappPhone: "+919847099999" });
    expect("primaryPhone" in different.patch).toBe(false);
  });

  it("ignores junk: an unusable name, a bad date, a bad pincode, a bad number", () => {
    const { patch } = planLeadUpdate(lead(), { full_name: "123", dob: "12/04/2008", pincode: "68", father_phone: "NA", email: "not an email" });
    expect(patch).toEqual({});
  });

  it("does not put numbers or emails in the timeline text", () => {
    const { changes } = planLeadUpdate(lead(), { email: "a@b.co", father_phone: "9847012345" });
    expect(changes.every((c) => c.sensitive)).toBe(true);
  });
});

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const { db } = await import("../src/lib/db/client");
const { applyPendingProfileForms, applyProfileFormToLead } = await import("../src/lib/profile-form/apply-to-lead");
const { auditLog, interactions, leads: leadsTable } = await import("../src/lib/db/schema");

const MARK = "ProfileApplyTest";
const run = String(Math.floor(Math.random() * 90000) + 10000);

describe("applying a submitted form to its lead, against a real database", () => {
  async function clean() {
    const ls = (await db.select({ id: leadsTable.id }).from(leadsTable).where(like(leadsTable.studentName, `${MARK}%`))).map((l) => l.id);
    const ls2 = (await db.select({ id: leadsTable.id }).from(leadsTable).where(like(leadsTable.city, `${MARK}%`))).map((l) => l.id);
    const all = [...ls, ...ls2];
    if (all.length) {
      await db.delete(interactions).where(inArray(interactions.leadId, all));
      await db.delete(auditLog).where(and(eq(auditLog.action, "lead.profile_form_applied"), inArray(auditLog.entityId, all)));
    }
    await db.delete(leadsTable).where(like(leadsTable.studentName, `${MARK}%`));
    await db.delete(leadsTable).where(like(leadsTable.city, `${MARK}%`));
  }
  beforeAll(clean);
  afterAll(clean);

  const make = async (name: string, n: number, over: Record<string, unknown> = {}) =>
    (await db.insert(leadsTable).values({
      studentName: `${MARK} ${name}`, primaryPhone: `+9197${run}${n}00`,
      profileFormSubmittedAt: new Date(),
      profileFormData: { full_name: `${MARK} Real Name ${n}`, city: `${MARK} Kochi`, mother_name: "Latha" },
      ...over,
    } as never).returning({ id: leadsTable.id }))[0].id;

  it("renames the lead, fills blanks, and says so on the timeline and in the audit log", async () => {
    const id = await make("nickname", 1);
    const changes = await applyProfileFormToLead(id);
    expect(changes.map((c) => c.field).sort()).toEqual(["city", "motherName", "studentName"]);

    const [row] = await db.select().from(leadsTable).where(eq(leadsTable.id, id));
    expect(row.studentName).toBe(`${MARK} Real Name 1`);
    expect(row.city).toBe(`${MARK} Kochi`);
    expect(row.primaryPhone).toBe(`+9197${run}100`); // identity untouched
    expect(row.profileFormAppliedAt).not.toBeNull();

    const notes = await db.select().from(interactions).where(eq(interactions.leadId, id));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ type: "note", source: "system" });
    expect(notes[0].notes).toMatch(/Updated from the student's profile form — Name: “.*nickname” → “.*Real Name 1”/);
    const [audit] = await db.select().from(auditLog).where(and(eq(auditLog.entityId, id), eq(auditLog.action, "lead.profile_form_applied")));
    expect(audit.before).toMatchObject({ studentName: `${MARK} nickname` });
  });

  it("applies once: a counsellor who corrects the name later is never undone", async () => {
    const id = await make("once", 2);
    await applyProfileFormToLead(id);
    await db.update(leadsTable).set({ studentName: `${MARK} Counsellor Correction` }).where(eq(leadsTable.id, id));
    expect(await applyProfileFormToLead(id)).toEqual([]);
    const [row] = await db.select({ n: leadsTable.studentName }).from(leadsTable).where(eq(leadsTable.id, id));
    expect(row.n).toBe(`${MARK} Counsellor Correction`);
  });

  it("does nothing for a lead whose form has not been submitted", async () => {
    const id = await make("unsent", 3, { profileFormSubmittedAt: null });
    expect(await applyProfileFormToLead(id)).toEqual([]);
    const [row] = await db.select({ n: leadsTable.studentName, a: leadsTable.profileFormAppliedAt }).from(leadsTable).where(eq(leadsTable.id, id));
    expect(row).toEqual({ n: `${MARK} unsent`, a: null });
  });

  it("the sweep picks up forms that were submitted before this existed, once each", async () => {
    const id = await make("backlog", 4);
    const first = await applyPendingProfileForms(500);
    expect(first.renamed).toBeGreaterThanOrEqual(1);
    const [row] = await db.select({ n: leadsTable.studentName }).from(leadsTable).where(eq(leadsTable.id, id));
    expect(row.n).toBe(`${MARK} Real Name 4`);
    const again = await applyPendingProfileForms(500);
    expect(again.renamed).toBe(0);
  });
});

describe("through the real form submission", () => {
  it("renames the lead the moment the student submits", async () => {
    const { submitProfileForm } = await import("../src/lib/profile-form/submit");
    const { getProfileFormByToken } = await import("../src/lib/profile-form/get-form");
    const token = `pftest-token-${run}-xxxx`;
    const [l] = await db.insert(leadsTable).values({
      studentName: `${MARK} Nick`, primaryPhone: `+9197${run}900`, profileFormToken: token,
    } as never).returning({ id: leadsTable.id });
    try {
      const lookup = await getProfileFormByToken(token);
      expect(lookup.status).toBe("ok");
      if (lookup.status !== "ok") return;
      const fd = new FormData();
      fd.set("token", token);
      for (const f of lookup.form.fields) {
        if (f.type === "file") continue;
        const v = f.key === "full_name" ? "SUBMITTED NAME"
          : f.type === "phone" || /phone/.test(f.key) ? "9847012345"
          : f.type === "email" ? "a@b.co"
          : f.key === "pincode" ? "682028"
          : f.type === "date" ? "2008-01-02" : f.type === "number" ? "2027" : "Kochi";
        if (f.type === "select" || f.type === "multiselect") continue;
        fd.set(f.key, v);
      }
      const res = await submitProfileForm({}, fd);
      expect(res.error, res.error).toBeUndefined();
      const [row] = await db.select({ n: leadsTable.studentName }).from(leadsTable).where(eq(leadsTable.id, l.id));
      expect(row.n).toBe("Submitted Name");
    } finally {
      await db.delete(interactions).where(eq(interactions.leadId, l.id));
      await db.delete(auditLog).where(eq(auditLog.entityId, l.id));
      await db.delete(leadsTable).where(eq(leadsTable.id, l.id));
    }
  });
});
