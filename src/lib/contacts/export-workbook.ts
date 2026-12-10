import ExcelJS from "exceljs";

/**
 * One database list as an Excel file.
 *
 * Pure: the route reads the rows (under the person's own session, so RLS
 * decides what they can see) and hands over text cells. Every value is
 * written as a string, never as a formula, so a name or note that starts
 * with `=`, `+`, `-` or `@` stays text instead of running when somebody opens
 * the file (the problem docs/SECURITY.md #5 describes for the CSV exports).
 */

export interface ExportColumn {
  header: string;
  /** Roughly how wide, in characters. */
  width?: number;
}

export interface ExportSheet {
  /** The list's name; becomes the sheet name, tidied to what Excel allows. */
  title: string;
  columns: ExportColumn[];
  rows: string[][];
}

/** Excel sheet names: at most 31 characters, none of `\ / ? * [ ] :`, not empty. */
export function sheetName(title: string): string {
  const cleaned = title.replace(/[\\/?*[\]:]/g, " ").replace(/\s+/g, " ").trim().replace(/^'+|'+$/g, "");
  return cleaned.slice(0, 31) || "Contacts";
}

/** A file name safe on every system, without the extension. */
export function fileStem(title: string): string {
  return title.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 60) || "database";
}

export async function buildWorkbook(sheet: ExportSheet): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "AFD CRM";
  const ws = workbook.addWorksheet(sheetName(sheet.title), { views: [{ state: "frozen", ySplit: 1 }] });

  ws.columns = sheet.columns.map((c) => ({ header: c.header, width: c.width ?? 18 }));
  ws.getRow(1).font = { bold: true };

  for (const row of sheet.rows) {
    const added = ws.addRow(row.map((cell) => String(cell)));
    // Phone numbers and the like must stay text: no 9.8E+11, no lost leading zero.
    added.eachCell((cell) => {
      cell.numFmt = "@";
    });
  }
  if (sheet.rows.length > 0) {
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columns.length } };
  }

  return Buffer.from(await workbook.xlsx.writeBuffer());
}
