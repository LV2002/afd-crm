/**
 * THE ADMISSION DATE RULE (CLAUDE.md): an admission is recognised on the day it is confirmed —
 * the day the lead is marked Took admission — on every screen, however old the inquiry.
 *
 * The case that exposed it: an inquiry from 18 October, admission confirmed in December. It must
 * count in December, not October, wherever admissions are counted.
 */
import { config as loadEnv } from "dotenv";
import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { aggregateCentrePerformance, aggregateScorecard, type StatusInfo } from "../src/lib/reports/aggregate-leads";
import { attributeLeads, combinePerformance } from "../src/lib/reports/ad-performance";
import { applyLeadDateFilters, parseLeadDateFilters } from "../src/lib/leads/date-filters";
import { istDayEnd, istDayStart, istMonthOf } from "../src/lib/reports/admission-date";
import { groupLeads, summarise, type PivotAdmission, type PivotField, type PivotLead } from "../src/lib/reports/pivot";

loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });

describe("India-time days and months", () => {
  it("bounds a day in Kolkata time and names the month an instant falls in", () => {
    expect(istDayStart("2026-12-01")?.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(istDayEnd("2026-12-31")?.toISOString()).toBe("2026-12-31T18:29:59.999Z");
    expect(istDayStart("nonsense")).toBeNull();
    // 1 Dec 00:10 in Kochi is still 30 Nov in UTC: it is DECEMBER's admission.
    expect(istMonthOf(new Date("2026-11-30T18:40:00Z"))).toBe("2026-12");
    expect(istMonthOf("2026-12-31T18:40:00Z")).toBe("2027-01");
  });
});

const KINDS = new Map([["Took admission", "won"], ["Hot", "open"], ["Negative", "lost"]]);
const SOURCE: PivotField = { key: "lead_source", label: "Source", type: "select", isCore: true };
const MONTH: PivotField = { key: "created_at", label: "Month", type: "datetime", isCore: true };
const lead = (id: string, source: string, temperature: string, created = "2026-12-02T10:00:00Z"): PivotLead => ({
  id, temperature, values: { lead_source: source, created_at: created },
});
const admission = (id: string, source: string, confirmed: string, dropped = false): PivotAdmission => ({
  id, temperature: "Took admission", dropped, values: { lead_source: source, created_at: confirmed },
});

describe("Insights counts", () => {
  // Three leads enquired in December; two admissions were confirmed in December, one from an October inquiry.
  const leads = [lead("a", "meta", "Hot"), lead("b", "meta", "Negative"), lead("c", "walk_in", "Hot")];
  const admissions = [
    admission("old-oct-lead", "meta", "2026-12-05T10:00:00Z"),
    admission("a-dec-lead", "walk_in", "2026-12-20T10:00:00Z"),
    admission("left", "meta", "2026-12-09T10:00:00Z", true),
  ];

  it("wins are the admissions confirmed in the period, not the status of the leads that enquired in it", () => {
    const totals = summarise(leads, KINDS, new Set(), admissions);
    expect(totals).toEqual({ total: 3, won: 2, lost: 1, dropped: 1 });
    // The old reading, for contrast: none of these December leads has taken admission.
    expect(summarise(leads, KINDS)).toMatchObject({ won: 0 });
  });

  it("puts an old inquiry's admission under its own source and counts a row that had no new leads", () => {
    const rows = groupLeads(leads, SOURCE, KINDS, new Map(), new Set(), [
      ...admissions,
      admission("x", "google", "2026-12-11T10:00:00Z"),
    ]);
    const by = Object.fromEntries(rows.map((r) => [r.bucket, r]));
    expect(by.meta).toMatchObject({ total: 2, won: 1, lost: 1, dropped: 1 });
    expect(by.walk_in).toMatchObject({ total: 1, won: 1 });
    expect(by.google).toMatchObject({ total: 0, won: 1 });
  });

  it("by month, an admission lands in the month it was confirmed, not the month of the inquiry", () => {
    const rows = groupLeads(
      [lead("oct", "meta", "Hot", "2026-10-18T10:00:00Z")],
      MONTH,
      KINDS,
      new Map(),
      new Set(),
      [admission("oct", "meta", "2026-12-05T10:00:00Z")],
    );
    const by = Object.fromEntries(rows.map((r) => [r.bucket, r]));
    expect(by["2026-10"]).toMatchObject({ total: 1, won: 0 });
    expect(by["2026-12"]).toMatchObject({ total: 0, won: 1 });
  });
});

describe("scorecards", () => {
  const statuses: StatusInfo[] = [
    { value: "Took admission", label: "Took admission", rank: 5, kind: "won" },
    { value: "Hot", label: "Hot", rank: 3, kind: "open" },
  ];
  const leads = [{ id: "1", assignedTo: "asha", centerId: "kochi", temperature: "Took admission", firstTouchSource: null }];

  it("credit an admission to the counsellor and centre of its lead in the month it was confirmed", () => {
    // The lead enquired this period and happens to have taken admission; but the admission was confirmed in
    // a DIFFERENT period, so it is not in the list for this one.
    const none = aggregateScorecard(leads, statuses, new Map([["asha", "Asha"]]), []);
    expect(none).toEqual([{ ownerId: "asha", name: "Asha", total: 1, won: 0, lost: 0 }]);

    const some = aggregateScorecard(leads, statuses, new Map([["asha", "Asha"], ["bina", "Bina"]]), [
      { assignedTo: "bina", centerId: "kannur" },
    ]);
    expect(some.find((r) => r.ownerId === "bina")).toMatchObject({ total: 0, won: 1 });

    const centres = aggregateCentrePerformance(leads, statuses, new Map([["kochi", "Kochi"], ["kannur", "Kannur"]]), [
      { assignedTo: "bina", centerId: "kannur" },
    ]);
    expect(centres.find((r) => r.centerId === "kannur")).toMatchObject({ total: 0, won: 1 });
    expect(centres.find((r) => r.centerId === "kochi")).toMatchObject({ total: 1, won: 0 });
  });
});

describe("ad performance", () => {
  it("credits an admission to the campaign that found the lead even though the lead arrived before the period", () => {
    const attributed = attributeLeads({
      leadIds: ["new-lead"], // arrived in the period
      enquiryRows: [
        { leadId: "new-lead", source: "meta", campaignId: "c1" },
        { leadId: "old-lead", source: "meta", campaignId: "c1" },
      ],
      // Confirmed in the period: the old lead's admission.
      enrolmentRows: [{ id: "e1", leadId: "old-lead", netFeePaise: 4_000_000 }],
      paymentRows: [],
    });
    expect(attributed.map((a) => [a.leadId, a.isLead, a.isAdmission])).toEqual([
      ["new-lead", true, false],
      ["old-lead", false, true],
    ]);
    const [row] = combinePerformance([{ platform: "meta", campaignId: "c1", campaignName: "C1", spendPaise: 1_000_000, impressions: 0, clicks: 0 }], attributed);
    // One lead arrived and one admission was confirmed: the old lead is NOT a new lead.
    expect(row).toMatchObject({ leads: 1, admissions: 1, bookedPaise: 4_000_000, costPerAdmissionPaise: 1_000_000 });
  });
});

describe("the leads list's Admitted filter", () => {
  it("reads a month or a range, half-open in India time, and applies it to the enrolments", () => {
    const month = parseLeadDateFilters({ admitted_month: "2026-12" });
    expect(month.admittedFrom?.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(month.admittedTo?.toISOString()).toBe("2026-12-31T18:30:00.000Z");
    expect(month.active).toBe(true);
    const range = parseLeadDateFilters({ admitted_from: "2026-12-05", admitted_to: "2026-12-05" });
    expect(range.admittedTo?.toISOString()).toBe("2026-12-05T18:30:00.000Z");
    // Its own filter: it does not touch the created date.
    expect(range.createdFrom).toBeNull();

    const calls: string[] = [];
    const q = { gte: (c: string) => (calls.push(`gte ${c}`), q), lt: (c: string) => (calls.push(`lt ${c}`), q), is: (c: string) => (calls.push(`is ${c}`), q) };
    applyLeadDateFilters(q, month);
    expect(calls).toEqual(["gte enrolments.sales_to_accounts_at", "lt enrolments.sales_to_accounts_at", "is enrolments.dropped_at"]);
  });
});

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set.");

const { db } = await import("../src/lib/db/client");
const { admissionsConfirmedBetween } = await import("../src/lib/reports/admission-date");
const { centers, enrolments, leads: leadsTable } = await import("../src/lib/db/schema");

const MARK = "AdmissionDateRuleTest";

describe("the shared admissions window, against a real database", () => {
  let centerId: string;
  async function clean() {
    const ls = (await db.select({ id: leadsTable.id }).from(leadsTable).where(like(leadsTable.studentName, `${MARK}%`))).map((l) => l.id);
    if (ls.length) await db.delete(enrolments).where(inArray(enrolments.leadId, ls));
    await db.delete(leadsTable).where(like(leadsTable.studentName, `${MARK}%`));
    await db.delete(centers).where(like(centers.name, `${MARK}%`));
  }
  beforeAll(async () => {
    await clean();
    const [c] = await db.insert(centers).values({ name: `${MARK} centre`, city: "x" }).returning({ id: centers.id });
    centerId = c.id;
  });
  afterAll(clean);

  it("an inquiry from 18 October confirmed on 5 December is a December admission and not an October one", async () => {
    const [l] = await db
      .insert(leadsTable)
      .values({ studentName: `${MARK} old inquiry`, primaryPhone: "+919847777001", centerId, createdAt: new Date("2026-10-18T06:00:00Z") })
      .returning({ id: leadsTable.id });
    const [e] = await db
      .insert(enrolments)
      .values({ leadId: l.id, course: "Foundation", centerId, mode: "hybrid", academicYear: "2026-27", totalFeePaise: 0, netFeePaise: 0, status: "active", salesToAccountsAt: new Date("2026-12-05T06:30:00Z") })
      .returning({ id: enrolments.id });

    const inWindow = async (from: string, to: string) =>
      (await db.select({ id: enrolments.id }).from(enrolments).where(and(eq(enrolments.id, e.id), admissionsConfirmedBetween(from, to)))).length;

    expect(await inWindow("2026-12-01", "2026-12-31")).toBe(1);
    expect(await inWindow("2026-10-01", "2026-10-31")).toBe(0);
    // Edges are India-time days: 5 Dec 12:00 IST is in the 5th, and the window of the 4th ends before it.
    expect(await inWindow("2026-12-05", "2026-12-05")).toBe(1);
    expect(await inWindow("2026-12-04", "2026-12-04")).toBe(0);
    // Open-ended windows.
    expect(await inWindow("2026-12-01", "")).toBe(1);
    expect(await inWindow("", "2026-11-30")).toBe(0);
  });

  it("does not count an enrolment that was never confirmed, or one that was deleted", async () => {
    const [l] = await db.insert(leadsTable).values({ studentName: `${MARK} unconfirmed`, primaryPhone: "+919847777002", centerId }).returning({ id: leadsTable.id });
    const base = { leadId: l.id, course: "Foundation", centerId, mode: "hybrid", academicYear: "2026-27", totalFeePaise: 0, netFeePaise: 0, status: "pending_payment" as const };
    const [never] = await db.insert(enrolments).values({ ...base, salesToAccountsAt: null }).returning({ id: enrolments.id });
    const [gone] = await db.insert(enrolments).values({ ...base, salesToAccountsAt: new Date("2026-12-05T06:30:00Z"), deletedAt: new Date() }).returning({ id: enrolments.id });
    const rows = await db.select({ id: enrolments.id }).from(enrolments).where(and(inArray(enrolments.id, [never.id, gone.id]), admissionsConfirmedBetween("2026-12-01", "2026-12-31")));
    expect(rows).toEqual([]);
  });
});
