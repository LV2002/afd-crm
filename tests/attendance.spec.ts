import { describe, expect, it } from "vitest";

import { parseDeviceAttLog, parsePunchCsv, parsePunchTime } from "../src/lib/attendance/parse";
import { buildAttendance } from "../src/lib/attendance/report";
import { defaultWeek } from "../src/lib/hr/schedule";

describe("punch times", () => {
  it("reads device times as India time", () => {
    expect(parsePunchTime("2026-11-03 09:41:05")?.toISOString()).toBe("2026-11-03T04:11:05.000Z");
  });
  it("reads day-first dates, 12-hour clocks and two-digit years", () => {
    expect(parsePunchTime("03/11/2026 9:41")?.toISOString()).toBe("2026-11-03T04:11:00.000Z");
    expect(parsePunchTime("03-11-26 05:30 PM")?.toISOString()).toBe("2026-11-03T12:00:00.000Z");
    expect(parsePunchTime("03/11/2026 12:05 AM")?.toISOString()).toBe("2026-11-02T18:35:00.000Z");
  });
  it("keeps a time that carries its own offset", () => {
    expect(parsePunchTime("2026-11-03T04:11:05Z")?.toISOString()).toBe("2026-11-03T04:11:05.000Z");
  });
  it("refuses nonsense, including dates that don't exist", () => {
    expect(parsePunchTime("31/02/2026 09:00")).toBeNull();
    expect(parsePunchTime("hello")).toBeNull();
    expect(parsePunchTime("2026-11-03 25:00")).toBeNull();
  });
});

describe("what the eSSL software itself displays", () => {
  it("reads a month-name date with a time, in 24- or 12-hour form", () => {
    expect(parsePunchTime("02 Dec 2026 10:09:58")?.toISOString()).toBe("2026-12-02T04:39:58.000Z");
    expect(parsePunchTime("02-Dec-2026 09:46:02")?.toISOString()).toBe("2026-12-02T04:16:02.000Z");
    expect(parsePunchTime("2-Dec-26 5:30 PM")?.toISOString()).toBe("2026-12-02T12:00:00.000Z");
    expect(parsePunchTime("01 December 2026 19:36:15")?.toISOString()).toBe("2026-12-01T14:06:15.000Z");
  });
  it("refuses a month name that is not one, and a day that does not exist", () => {
    expect(parsePunchTime("02 Foo 2026 10:00")).toBeNull();
    expect(parsePunchTime("31 Feb 2026 10:00")).toBeNull();
  });
  it("reads the Device Logs columns: Emp Code and a single Log Date that carries the time", () => {
    const r = parsePunchCsv(
      "Log Date,Device,Direction,WorkCode,Emp Code,Emp Name\n02 Dec 2026 10:09:58,TD,,0,10003,Simi Manoj\n02 Dec 2026 09:46:02,TD,,0,10019,Megha suresh\n",
    );
    expect(r.error).toBeNull();
    expect(r.punches.map((p) => [p.code, p.at.toISOString()])).toEqual([
      ["10003", "2026-12-02T04:39:58.000Z"],
      ["10019", "2026-12-02T04:16:02.000Z"],
    ]);
  });
  it("does not mistake a lone date column with no times for punches", () => {
    const r = parsePunchCsv("Emp Code,Date\n10003,02 Dec 2026\n10019,02 Dec 2026\n");
    expect(r.punches).toEqual([]);
    expect(r.error).toMatch(/no times/);
  });
  it("still prefers separate date and time columns when both exist", () => {
    const r = parsePunchCsv("Emp Code,Log Date,Log Time\n10003,02 Dec 2026,10:09:58\n");
    expect(r.error).toBeNull();
    expect(r.punches[0].at.toISOString()).toBe("2026-12-02T04:39:58.000Z");
  });
});

describe("reading an export", () => {
  it("reads a combined date-and-time column", () => {
    const r = parsePunchCsv("Employee Code,Employee Name,PunchDateTime\n10085,Anand,03/11/2026 09:41:00\n10088,Athira,03/11/2026 09:50:00\n");
    expect(r.error).toBeNull();
    expect(r.punches.map((p) => p.code)).toEqual(["10085", "10088"]);
  });
  it("reads separate date and time columns, under title lines", () => {
    const r = parsePunchCsv("Daily Raw Punch Report\n\nEmp Code,Log Date,Log Time\n7,2026-11-03,09:00:00\n7,2026-11-03,17:31:00\n");
    expect(r.punches).toHaveLength(2);
  });
  it("counts rows it could not read and refuses a file with no usable columns", () => {
    const r = parsePunchCsv("Emp Code,Log Date,Log Time\n7,2026-11-03,09:00:00\n,,\n8,garbage,09:00\n");
    expect(r.punches).toHaveLength(1);
    expect(r.skipped).toBe(2);
    expect(parsePunchCsv("a,b,c\n1,2,3").error).toMatch(/columns/);
  });
  it("reads what a device pushes", () => {
    const r = parseDeviceAttLog("12\t2026-11-03 09:41:00\t0\t1\t0\n13\t2026-11-03 09:55:00\t0\t1\t0\n\nbad line\n");
    expect(r.punches.map((p) => p.code)).toEqual(["12", "13"]);
    expect(r.skipped).toBe(1);
  });
});

describe("the preliminary report", () => {
  const at = (date: string, time: string) => parsePunchTime(`${date} ${time}`) as Date;
  const base = {
    month: "2026-11",
    week: defaultWeek([0], "09:30", "17:30"),
    holidays: new Set(["2026-11-12"]),
    dateOfJoining: "2020-01-01",
    leave: new Map<string, string>(),
    today: "2026-11-30",
  };

  it("measures late and early against the shift, and flags a single punch and an absence", () => {
    const r = buildAttendance({
      ...base,
      leave: new Map([["2026-11-05", "casual"]]),
      punches: [
        at("2026-11-02", "09:45"), at("2026-11-02", "17:30"), // 15 late
        at("2026-11-03", "09:30"), at("2026-11-03", "17:00"), // 30 early
        at("2026-11-04", "09:30"), // one punch
        // 5 Nov on leave; 6 Nov nothing: absent
      ],
    });
    const day = (d: string) => r.days.find((x) => x.date === d)!;
    expect(day("2026-11-02")).toMatchObject({ status: "present", lateMinutes: 15, earlyMinutes: 0 });
    expect(day("2026-11-03")).toMatchObject({ earlyMinutes: 30, lateMinutes: 0 });
    expect(day("2026-11-04").status).toBe("single");
    expect(day("2026-11-05").status).toBe("leave");
    expect(day("2026-11-06").status).toBe("absent");
    expect(day("2026-11-08").status).toBe("off");
    expect(day("2026-11-12").status).toBe("holiday");
    expect(r.suggestions).toContainEqual({ date: "2026-11-02", type: "late", minutes: 15, notes: "In 09:45" });
    expect(r.suggestions).toContainEqual({ date: "2026-11-06", type: "lop", notes: "No biometric punch" });
    expect(r.suggestions.find((s) => s.date === "2026-11-05")).toBeUndefined();
  });

  it("does not judge days before joining or days still to come", () => {
    const r = buildAttendance({ ...base, dateOfJoining: "2026-11-10", today: "2026-11-12", punches: [] });
    expect(r.days.find((d) => d.date === "2026-11-03")!.status).toBe("before_joining");
    expect(r.days.find((d) => d.date === "2026-11-13")!.status).toBe("upcoming");
    expect(r.days.find((d) => d.date === "2026-11-11")!.status).toBe("absent");
  });

  it("uses India time for the day, so a late-evening punch stays on its day", () => {
    const r = buildAttendance({ ...base, punches: [at("2026-11-02", "09:30"), at("2026-11-02", "23:50")] });
    expect(r.days.find((d) => d.date === "2026-11-02")).toMatchObject({ status: "present", last: "23:50", earlyMinutes: 0 });
  });
});

describe("each person's own week, and what HR marks", () => {
  const at = (date: string, time: string) => parsePunchTime(`${date} ${time}`) as Date;
  const holidays = new Set<string>();
  const common = { month: "2026-11", holidays, dateOfJoining: "2020-01-01", today: "2026-11-30" };
  // Mon 2 Nov 2026.

  it("measures lateness against that person's own times, per day", () => {
    const week = defaultWeek([0], "09:30", "17:30");
    week[1] = { working: true, start: "10:30", end: "18:30" }; // Mondays start later
    const r = buildAttendance({ ...common, week, leave: new Map(), punches: [at("2026-11-02", "10:40"), at("2026-11-02", "18:30"), at("2026-11-03", "10:40"), at("2026-11-03", "17:30")] });
    expect(r.days.find((d) => d.date === "2026-11-02")).toMatchObject({ lateMinutes: 10 });
    expect(r.days.find((d) => d.date === "2026-11-03")).toMatchObject({ lateMinutes: 70 }); // Tuesday starts 9:30
  });

  it("treats their own day off as a day off, not an absence", () => {
    const week = defaultWeek([6], "09:30", "17:30"); // Saturday off, Sunday working
    const r = buildAttendance({ ...common, week, leave: new Map(), punches: [] });
    expect(r.days.find((d) => d.date === "2026-11-07")!.status).toBe("off");
    expect(r.days.find((d) => d.date === "2026-11-08")!.status).toBe("absent");
  });

  it("a comp-off day is not an absence and costs nothing; it is counted", () => {
    const r = buildAttendance({ ...common, week: defaultWeek([0], "09:30", "17:30"), leave: new Map(), adjustments: new Map([["2026-11-04", "comp_off"]]), punches: [] });
    expect(r.days.find((d) => d.date === "2026-11-04")!.status).toBe("comp_off");
    expect(r.suggestions.find((s) => s.date === "2026-11-04")).toBeUndefined();
    expect(r.compOffTaken).toBe(1);
  });

  it("an excused day carries no late or early minutes", () => {
    const r = buildAttendance({
      ...common, week: defaultWeek([0], "09:30", "17:30"), leave: new Map(),
      adjustments: new Map([["2026-11-02", "excused"]]),
      punches: [at("2026-11-02", "10:30"), at("2026-11-02", "16:30")],
    });
    expect(r.days.find((d) => d.date === "2026-11-02")).toMatchObject({ status: "present", lateMinutes: 0, earlyMinutes: 0 });
    expect(r.suggestions.filter((x) => x.date === "2026-11-02")).toHaveLength(0);
  });

  it("marking a day present covers a device that missed them, with no minutes to deduct", () => {
    const r = buildAttendance({ ...common, week: defaultWeek([0], "09:30", "17:30"), leave: new Map(), adjustments: new Map([["2026-11-05", "present"]]), punches: [at("2026-11-05", "09:50")] });
    expect(r.days.find((d) => d.date === "2026-11-05")).toMatchObject({ status: "present", lateMinutes: 0 });
  });

  it("working on a day off is recorded, to earn a comp-off", () => {
    const r = buildAttendance({ ...common, week: defaultWeek([0], "09:30", "17:30"), leave: new Map(), adjustments: new Map([["2026-11-08", "worked_off_day"]]), punches: [at("2026-11-08", "10:00"), at("2026-11-08", "16:00")] });
    expect(r.days.find((d) => d.date === "2026-11-08")).toMatchObject({ status: "off", workedOffDay: true });
    expect(r.workedOffDays).toBe(1);
  });
});
