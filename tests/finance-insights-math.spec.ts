import { describe, expect, it } from "vitest";

import {
  activeFilterCount,
  comparisonRange,
  filterQuery,
  parseInsightsFilter,
  presetRange,
  resolveGranularity,
} from "../src/lib/finance/insights-filter";
import {
  breakdown,
  concentration,
  delta,
  kpis,
  monthPartPattern,
  movers,
  newAndQuiet,
  outliers,
  possibleDoubleFees,
  runwayMonths,
  series,
  topEntries,
  unreconciled,
  weekdayPattern,
  weekStart,
} from "../src/lib/finance/insights-math";
import type { LedgerFact } from "../src/lib/finance/insights-query";

let n = 0;
function fact(over: Partial<LedgerFact> = {}): LedgerFact {
  n += 1;
  return {
    id: `f${n}`, txnNo: n, date: "2026-11-10", month: "2026-11", direction: "in", kind: "fee",
    accountId: "a1", accountName: "Federal", accountType: "bank", centerId: "c1", centerName: "Kochi",
    category: "Course Fees", amountPaise: 100_000, description: "fee", reference: null,
    studentId: null, studentName: null, enrolmentId: null, course: null, source: null, method: null,
    recordedBy: null, isReversal: false, wasReversed: false, bankMatched: null, ...over,
  };
}

describe("date presets", () => {
  const today = "2026-12-29"; // a Tuesday
  it("works out the ranges, with an April financial year", () => {
    expect(presetRange("today", today, 4)).toEqual({ from: today, to: today });
    expect(presetRange("last7", today, 4)).toEqual({ from: "2026-12-23", to: today });
    expect(presetRange("month", today, 4)).toEqual({ from: "2026-12-01", to: today });
    expect(presetRange("lastmonth", today, 4)).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(presetRange("quarter", today, 4)).toEqual({ from: "2026-10-01", to: today });
    expect(presetRange("fy", today, 4)).toEqual({ from: "2026-04-01", to: today });
    expect(presetRange("lastfy", today, 4)).toEqual({ from: "2025-04-01", to: "2026-03-31" });
  });
  it("puts a January date in the financial year that began the April before", () => {
    expect(presetRange("fy", "2027-02-10", 4).from).toBe("2026-04-01");
    expect(presetRange("lastfy", "2027-02-10", 4)).toEqual({ from: "2025-04-01", to: "2026-03-31" });
  });
  it("handles a January month end across a leap year", () => {
    expect(presetRange("lastmonth", "2028-03-05", 4)).toEqual({ from: "2028-02-01", to: "2028-02-29" });
  });
});

describe("reading the address bar", () => {
  const today = "2026-12-29";
  it("defaults to this month, with a comparison", () => {
    const f = parseInsightsFilter({}, today, 4);
    expect(f).toMatchObject({ from: "2026-12-01", to: today, preset: "month", basis: "cash", compare: "previous", granularity: "auto" });
  });
  it("takes an explicit range over a preset, and swaps one given backwards", () => {
    const f = parseInsightsFilter({ from: "2026-11-30", to: "2026-11-01", preset: "last7" }, today, 4);
    expect(f).toMatchObject({ from: "2026-11-01", to: "2026-11-30", preset: null });
  });
  it("ignores an impossible date and falls back to the preset", () => {
    expect(parseInsightsFilter({ from: "2026-02-31", to: "2026-03-01" }, today, 4).preset).toBe("month");
  });
  it("reads lists, rupees and words, and drops what it does not know", () => {
    const f = parseInsightsFilter({ category: ["Rent", "Rent", "Salary"], kind: ["fee", "bogus"], min: "1,500", max: "x", q: " fees ", basis: "period", compare: "year", grain: "week" }, today, 4);
    expect(f.categories).toEqual(["Rent", "Salary"]);
    expect(f.kinds).toEqual(["fee"]);
    expect(f).toMatchObject({ minPaise: 150_000, maxPaise: null, q: "fees", basis: "period", compare: "year", granularity: "week" });
    expect(activeFilterCount(f)).toBe(4);
  });
  it("rebuilds the same view as a link, changing only what is asked", () => {
    const f = parseInsightsFilter({ preset: "last30", category: "Rent", min: "100" }, today, 4);
    expect(filterQuery(f)).toBe("?preset=last30&category=Rent&min=100");
    expect(filterQuery(f, { category: null, inBy: "course" })).toBe("?preset=last30&min=100&inBy=course");
  });
});

describe("the comparison period", () => {
  it("compares a whole month with the month before it, not with the 30 days before", () => {
    expect(comparisonRange({ from: "2026-03-01", to: "2026-03-31", compare: "previous" })).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(comparisonRange({ from: "2026-01-01", to: "2026-03-31", compare: "previous" })).toEqual({ from: "2025-10-01", to: "2025-12-31" });
  });
  it("compares any other range with the same number of days just before it", () => {
    expect(comparisonRange({ from: "2026-12-10", to: "2026-12-16", compare: "previous" })).toEqual({ from: "2026-12-03", to: "2026-12-09" });
  });
  it("can compare with a year earlier, or not at all", () => {
    expect(comparisonRange({ from: "2026-12-01", to: "2026-12-29", compare: "year" })).toEqual({ from: "2025-12-01", to: "2025-12-29" });
    expect(comparisonRange({ from: "2026-12-01", to: "2026-12-29", compare: "none" })).toBeNull();
  });
  it("picks the grain: days for a month, weeks for a half year, months beyond, and always months for 'the month it is for'", () => {
    const base = { basis: "cash" as const, granularity: "auto" as const };
    expect(resolveGranularity({ ...base, from: "2026-12-01", to: "2026-12-29" })).toBe("day");
    expect(resolveGranularity({ ...base, from: "2026-07-01", to: "2026-12-29" })).toBe("week");
    expect(resolveGranularity({ ...base, from: "2025-04-01", to: "2026-03-31" })).toBe("month");
    expect(resolveGranularity({ ...base, granularity: "day", from: "2025-04-01", to: "2026-03-31" })).toBe("day");
    expect(resolveGranularity({ basis: "period", granularity: "day", from: "2026-12-01", to: "2026-12-29" })).toBe("month");
  });
});

describe("headline figures", () => {
  const facts = [
    fact({ amountPaise: 500_000 }),
    fact({ amountPaise: 300_000 }),
    fact({ direction: "out", kind: "expense", category: "Rent", amountPaise: 200_000 }),
  ];
  it("adds up income, expense, net and margin", () => {
    const k = kpis(facts, 10);
    expect(k).toMatchObject({ incomePaise: 800_000, expensePaise: 200_000, netPaise: 600_000, incomeCount: 2, expenseCount: 1, avgIncomePaise: 400_000, incomePerDayPaise: 80_000 });
    expect(k.marginPct).toBeCloseTo(0.75);
    expect(k.largestIncome?.amountPaise).toBe(500_000);
  });
  it("has no margin when there was no income", () => {
    expect(kpis([fact({ direction: "out", kind: "expense", amountPaise: 1 })], 1).marginPct).toBeNull();
  });
  it("a mistake and its reversal cancel in the total, and count as nothing", () => {
    const wrong = fact({ amountPaise: 900_000, wasReversed: true });
    const undo = fact({ amountPaise: -900_000, isReversal: true });
    const k = kpis([...facts, wrong, undo], 10);
    expect(k.incomePaise).toBe(800_000);
    expect(k.incomeCount).toBe(2);
    expect(k.largestIncome?.amountPaise).toBe(500_000);
    expect(topEntries([...facts, wrong, undo], "in", 5).map((f) => f.amountPaise)).toEqual([500_000, 300_000]);
  });
  it("works out change and runway", () => {
    expect(delta(150, 100)).toEqual({ abs: 50, pct: 0.5 });
    expect(delta(50, 0)).toEqual({ abs: 50, pct: null });
    expect(runwayMonths(6_000_000, 100_000)).toBe(2);
    expect(runwayMonths(1, 0)).toBeNull();
  });
});

describe("over time", () => {
  it("fills every day, so a quiet day shows as zero, and keeps a running net", () => {
    const b = series(
      [fact({ date: "2026-12-01", amountPaise: 100 }), fact({ date: "2026-12-03", amountPaise: 50 }), fact({ date: "2026-12-03", direction: "out", amountPaise: 20 })],
      { from: "2026-12-01", to: "2026-12-04" }, "day", "cash",
    );
    expect(b.map((x) => [x.key, x.incomePaise, x.expensePaise, x.cumulativePaise])).toEqual([
      ["2026-12-01", 100, 0, 100], ["2026-12-02", 0, 0, 100], ["2026-12-03", 50, 20, 130], ["2026-12-04", 0, 0, 130],
    ]);
  });
  it("groups by week starting Monday, and by month", () => {
    expect(weekStart("2026-12-29")).toBe("2026-12-28"); // Tuesday -> Monday
    expect(weekStart("2026-12-28")).toBe("2026-12-28");
    const wk = series([fact({ date: "2026-12-06", amountPaise: 1 }), fact({ date: "2026-12-07", amountPaise: 2 })], { from: "2026-12-01", to: "2026-12-13" }, "week", "cash");
    expect(wk.map((x) => [x.key, x.incomePaise])).toEqual([["2026-11-30", 1], ["2026-12-07", 2]]);
    const mo = series([fact({ date: "2026-10-31", amountPaise: 1 }), fact({ date: "2026-11-01", amountPaise: 2 })], { from: "2026-10-01", to: "2026-12-29" }, "month", "cash");
    expect(mo.map((x) => [x.key, x.incomePaise])).toEqual([["2026-10-01", 1], ["2026-11-01", 2], ["2026-12-01", 0]]);
  });
  it("on the 'month it is for' basis, places an entry in that month whatever day it moved", () => {
    const mo = series([fact({ date: "2026-12-02", month: "2026-11", amountPaise: 7 })], { from: "2026-11-01", to: "2026-12-29" }, "month", "period");
    expect(mo.map((x) => [x.key, x.incomePaise])).toEqual([["2026-11-01", 7], ["2026-12-01", 0]]);
  });
});

describe("where it came from, where it went", () => {
  const cur = [
    fact({ category: "Course Fees", amountPaise: 600_000, course: "Foundation" }),
    fact({ category: "Course Fees", amountPaise: 200_000, course: "Crash" }),
    fact({ category: "Workshop", kind: "other_income", amountPaise: 200_000 }),
    fact({ direction: "out", kind: "expense", category: "Rent", amountPaise: 300_000 }),
  ];
  const prev = [
    fact({ category: "Course Fees", amountPaise: 400_000 }),
    fact({ category: "Seminar", kind: "other_income", amountPaise: 100_000 }),
    fact({ direction: "out", kind: "expense", category: "Rent", amountPaise: 300_000 }),
  ];

  it("splits income by category with shares, counts and averages, biggest first", () => {
    const rows = breakdown(cur, "in", "category", prev);
    expect(rows.map((r) => [r.label, r.amountPaise, r.count, r.avgPaise])).toEqual([
      ["Course Fees", 800_000, 2, 400_000], ["Workshop", 200_000, 1, 200_000], ["Seminar", 0, 0, 0],
    ]);
    expect(rows[0].share).toBeCloseTo(0.8);
    expect(rows[0].change).toEqual({ abs: 400_000, pct: 1 });
  });
  it("keeps something that earned nothing this time but did before, so it can be noticed", () => {
    const rows = breakdown(cur, "in", "category", prev);
    expect(newAndQuiet(rows)).toMatchObject({ added: [{ label: "Workshop" }], quiet: [{ label: "Seminar" }] });
  });
  it("splits by other dimensions, naming what has no value", () => {
    // Biggest first; the two equal amounts fall back to name order.
    expect(breakdown(cur, "in", "course").map((r) => r.label)).toEqual(["Foundation", "Crash", "Not a course fee"]);
  });
  it("finds the biggest movers and how concentrated income is", () => {
    const rows = breakdown(cur, "in", "category", prev);
    const m = movers(rows);
    expect(m.up[0].label).toBe("Course Fees");
    expect(m.down[0].label).toBe("Seminar");
    expect(concentration(rows).top1).toBeCloseTo(0.8);
    expect(concentration([])).toEqual({ top1: 0, top3: 0 });
  });
  it("counts expenses separately and names the way an entry was made", () => {
    expect(breakdown(cur, "out", "category").map((r) => [r.label, r.amountPaise])).toEqual([["Rent", 300_000]]);
    expect(breakdown([fact({ source: "bank_statement" }), fact({ source: null })], "in", "source").map((r) => r.label).sort()).toEqual(["Bank statement", "Typed in by hand"]);
  });
});

describe("when money moves", () => {
  it("totals by weekday (Monday first) and by part of the month", () => {
    const facts = [fact({ date: "2026-12-07", amountPaise: 10 }), fact({ date: "2026-12-13", amountPaise: 5 }), fact({ date: "2026-12-31", amountPaise: 2 })];
    const w = weekdayPattern(facts, "in");
    expect(w.map((r) => r.label)).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
    expect(w[0].amountPaise).toBe(10); // Monday 7 Dec
    expect(w[6].amountPaise).toBe(5); // Sunday 13 Dec
    const m = monthPartPattern(facts, "in");
    expect(m[0].amountPaise).toBe(0);
    expect(m[1].amountPaise).toBe(10);
    expect(m[2].amountPaise).toBe(5);
    expect(m[5].amountPaise).toBe(2);
  });
});

describe("things worth a second look", () => {
  it("flags the same student paying the same amount twice within a week, bank-plus-screen pairs first", () => {
    const same = { kind: "fee" as const, studentId: "s1", studentName: "Anju", enrolmentId: "e1", amountPaise: 2_500_000 };
    const flagged = possibleDoubleFees([
      fact({ ...same, date: "2026-12-01", source: "payment" }),
      fact({ ...same, date: "2026-12-02", source: "bank_statement" }),
      // A genuine second instalment weeks later is not flagged.
      fact({ ...same, date: "2026-12-28", source: "payment" }),
      // Different student, same amount: not flagged.
      fact({ ...same, studentId: "s2", enrolmentId: "e2", studentName: "Rahul", date: "2026-12-02", source: "payment" }),
    ]);
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({ who: "Anju", mixedSources: true, amountPaise: 2_500_000 });
    expect(flagged[0].entries).toHaveLength(2);
  });
  it("does not flag a fee that was reversed", () => {
    const same = { kind: "fee" as const, studentId: "s1", enrolmentId: "e1", amountPaise: 1_000 };
    expect(possibleDoubleFees([fact({ ...same, date: "2026-12-01", wasReversed: true }), fact({ ...same, date: "2026-12-02" })])).toEqual([]);
  });
  it("flags an entry far above its category's usual, but not in a category with too little history", () => {
    const usual = Array.from({ length: 8 }, () => fact({ direction: "out", kind: "expense", category: "Stationery", amountPaise: 1_000 }));
    const huge = fact({ direction: "out", kind: "expense", category: "Stationery", amountPaise: 90_000 });
    const found = outliers([...usual, huge]);
    expect(found).toHaveLength(1);
    expect(found[0].fact.id).toBe(huge.id);
    expect(found[0].medianPaise).toBe(1_000);
    expect(outliers([...usual.slice(0, 3), huge])).toEqual([]);
    // A category that is naturally uneven does not flag its ordinary large items.
    const uneven = [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 9_000].map((a) => fact({ category: "Misc", amountPaise: a }));
    expect(outliers(uneven)).toEqual([]);
  });
  it("says how much bank money no statement line has confirmed", () => {
    const u = unreconciled([
      fact({ accountType: "bank", bankMatched: true, amountPaise: 300 }),
      fact({ accountType: "bank", bankMatched: false, amountPaise: 100 }),
      fact({ accountType: "cash", bankMatched: null, amountPaise: 9_999 }),
    ]);
    expect(u).toMatchObject({ count: 1, amountPaise: 100, totalCount: 2, totalPaise: 400 });
    expect(u.sharePct).toBeCloseTo(0.25);
  });
});
