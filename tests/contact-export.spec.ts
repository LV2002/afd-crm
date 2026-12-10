import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";

import { buildWorkbook, fileStem, sheetName } from "../src/lib/contacts/export-workbook";
import { PERMISSIONS } from "../src/lib/auth/permissions";

async function read(buffer: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  return wb;
}

describe("the Excel file for one database list", () => {
  it("has a header row, one row per person, and keeps numbers as text", async () => {
    const buf = await buildWorkbook({
      title: "Kochi seminar",
      columns: [{ header: "Name" }, { header: "Phone" }],
      rows: [
        ["Anju Mohan", "+919847012345"],
        ["Rahul", "0098470"],
      ],
    });
    const wb = await read(buf);
    const ws = wb.getWorksheet("Kochi seminar")!;
    expect(ws.rowCount).toBe(3);
    expect(ws.getRow(1).values).toEqual([undefined, "Name", "Phone"]);
    expect(ws.getCell("B2").value).toBe("+919847012345");
    expect(ws.getCell("B3").value).toBe("0098470"); // leading zeros survive
    expect(ws.getCell("B3").type).toBe(ExcelJS.ValueType.String);
  });

  it("writes text that looks like a formula as text, never as a formula", async () => {
    const buf = await buildWorkbook({
      title: "x",
      columns: [{ header: "Name" }],
      rows: [["=HYPERLINK(\"http://evil.test\",\"click\")"], ["+1+1"], ["@SUM(A1)"]],
    });
    const ws = (await read(buf)).worksheets[0];
    for (const r of [2, 3, 4]) {
      const cell = ws.getCell(`A${r}`);
      expect(cell.type).toBe(ExcelJS.ValueType.String);
      expect(typeof cell.value).toBe("string");
    }
    expect(ws.getCell("A2").value).toBe('=HYPERLINK("http://evil.test","click")');
  });

  it("copes with an empty list", async () => {
    const wb = await read(await buildWorkbook({ title: "Empty", columns: [{ header: "Name" }], rows: [] }));
    expect(wb.worksheets[0].rowCount).toBe(1);
  });

  it("tidies sheet and file names to what Excel and every system accept", () => {
    expect(sheetName("Seminar: Kochi/2026 [final]?")).toBe("Seminar Kochi 2026 final");
    expect(sheetName("A".repeat(50)).length).toBe(31);
    expect(sheetName("///")).toBe("Contacts");
    expect(fileStem("Seminar: Kochi/2026")).toBe("Seminar-Kochi-2026");
    expect(fileStem("???")).toBe("database");
  });
});

describe("the permission", () => {
  it("is its own primitive, apart from reading the database", () => {
    const codes = PERMISSIONS.map((p) => p.code);
    expect(codes).toContain("contact.export");
    expect(codes).toContain("contact.read");
  });
});

describe("who holds it after the migration", () => {
  it("is granted to admin and co-admin, and not to counsellors or centre heads", async () => {
    const { db } = await import("../src/lib/db/client");
    const { sql } = await import("drizzle-orm");
    const rows = await db.execute<{ code: string }>(sql`
      select r.code from role_permissions rp join roles r on r.id = rp.role_id where rp.permission_code = 'contact.export'
    `);
    const held = new Set([...rows].map((r) => r.code));
    expect(held.has("admin")).toBe(true);
    expect(held.has("co_admin")).toBe(true);
    expect(held.has("counsellor")).toBe(false);
    expect(held.has("center_head")).toBe(false);
  });
});
