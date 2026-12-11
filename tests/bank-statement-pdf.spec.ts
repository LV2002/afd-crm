/**
 * The bank PDF reader, against statements drawn the way HDFC lays them out:
 * a header row, narration that wraps, right-aligned amounts, a header and
 * footer on every page, and a password. The PDFs are built here, in memory.
 */
import PDFDocument from "pdfkit";
import { describe, expect, it } from "vitest";

import { parseBankPdf } from "../src/lib/finance/bank-statement-pdf";

interface Row {
  date: string;
  narration: string[];
  ref?: string;
  out?: string;
  inn?: string;
  balance: string;
}

const COL = { date: 40, narration: 95, ref: 275, value: 345, outRight: 450, inRight: 520, balRight: 590 };

function header(doc: PDFKit.PDFDocument, y: number) {
  doc.fontSize(8);
  doc.text("Date", COL.date, y, { lineBreak: false });
  doc.text("Narration", COL.narration, y, { lineBreak: false });
  doc.text("Chq./Ref.No.", COL.ref, y, { lineBreak: false });
  doc.text("Value Dt", COL.value, y, { lineBreak: false });
  doc.text("Withdrawal Amt.", COL.outRight - 70, y, { lineBreak: false, width: 70, align: "right" });
  doc.text("Deposit Amt.", COL.inRight - 60, y, { lineBreak: false, width: 60, align: "right" });
  doc.text("Closing Balance", COL.balRight - 70, y, { lineBreak: false, width: 70, align: "right" });
}

function buildPdf(pages: Row[][], password?: string): Promise<Uint8Array> {
  const doc = new PDFDocument({
    size: "A4",
    margin: 0,
    ...(password ? { userPassword: password, ownerPassword: `${password}-owner` } : {}),
  });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Uint8Array>((resolve) => doc.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks)))));

  pages.forEach((rows, p) => {
    if (p > 0) doc.addPage();
    doc.fontSize(9).text("HDFC BANK LIMITED  Statement of account", 40, 30, { lineBreak: false });
    header(doc, 80);
    let y = 100;
    for (const r of rows) {
      doc.fontSize(8);
      doc.text(r.date, COL.date, y, { lineBreak: false });
      doc.text(r.narration[0], COL.narration, y, { lineBreak: false, width: 170 });
      doc.text(r.ref ?? "0000000000000000", COL.ref, y, { lineBreak: false });
      doc.text(r.date, COL.value, y, { lineBreak: false });
      if (r.out) doc.text(r.out, COL.outRight - 70, y, { lineBreak: false, width: 70, align: "right" });
      if (r.inn) doc.text(r.inn, COL.inRight - 60, y, { lineBreak: false, width: 60, align: "right" });
      doc.text(r.balance, COL.balRight - 70, y, { lineBreak: false, width: 70, align: "right" });
      for (const extra of r.narration.slice(1)) {
        y += 10;
        doc.text(extra, COL.narration, y, { lineBreak: false, width: 170 });
      }
      y += 16;
    }
    doc.fontSize(7).text(`Page ${p + 1} of ${pages.length}`, 40, 800, { lineBreak: false });
    doc.text("This is a computer generated statement and does not require a signature", 40, 810, { lineBreak: false });
  });
  doc.end();
  return done;
}

const PAGE_1: Row[] = [
  { date: "01/04/26", narration: ["UPI-RAHUL NAIR-rahul@okhdfc-", "HDFC0001234-609912345678-FEE"], ref: "0000609912345678", inn: "25,000.00", balance: "1,25,000.00" },
  { date: "02/04/26", narration: ["NEFT DR-SBIN0000123-KOCHI RENT"], ref: "N0123456789", out: "40,000.00", balance: "85,000.00" },
  { date: "03/04/26", narration: ["CHQ DEP - 000123 - TRIVANDRUM"], inn: "5,500.50", balance: "90,500.50" },
];
const PAGE_2: Row[] = [
  { date: "04/04/26", narration: ["POS 4012XXXXXXXX1234 STATIONERS"], out: "1,200.00", balance: "89,300.50" },
];

describe("parseBankPdf", () => {
  it("reads a password-protected statement across pages", async () => {
    const pdf = await buildPdf([PAGE_1, PAGE_2], "s3cret");
    const result = await parseBankPdf(pdf, "s3cret");
    expect(result.error).toBeNull();
    expect(result.lines).toHaveLength(4);
    const [a, b, c, d] = result.lines;
    expect(a).toMatchObject({ occurredOn: "2026-04-01", direction: "in", amountPaise: 2_500_000, balancePaise: 12_500_000 });
    // The wrapped narration is one line, in order.
    expect(a.particulars).toContain("UPI-RAHUL NAIR");
    expect(a.particulars).toContain("609912345678-FEE");
    expect(b).toMatchObject({ direction: "out", amountPaise: 4_000_000 });
    expect(c).toMatchObject({ direction: "in", amountPaise: 550_050 });
    expect(d).toMatchObject({ occurredOn: "2026-04-04", direction: "out", amountPaise: 120_000 });
    // Footers and page furniture never leak into a narration.
    for (const l of result.lines) expect(l.particulars).not.toMatch(/computer generated|Page \d/i);
  });

  it("asks for a password, and refuses a wrong one, without importing anything", async () => {
    const pdf = await buildPdf([PAGE_1], "s3cret");
    const none = await parseBankPdf(pdf, "");
    expect(none.error).toMatch(/password protected/i);
    const wrong = await parseBankPdf(pdf, "nope");
    expect(wrong.error).toMatch(/didn't open/i);
    expect(wrong.lines).toHaveLength(0);
  });

  it("refuses a file whose amounts do not follow the running balance", async () => {
    const bad: Row[] = [
      { ...PAGE_1[0] },
      { ...PAGE_1[1], balance: "99,999.00" },
    ];
    const result = await parseBankPdf(await buildPdf([bad]), "");
    expect(result.error).toMatch(/don't add up/i);
    expect(result.lines).toHaveLength(0);
  });

  it("refuses something that is not a PDF", async () => {
    const result = await parseBankPdf(new TextEncoder().encode("a,b,c"), "");
    expect(result.error).toMatch(/readable PDF/i);
  });

  it("gives the same fingerprints when the same statement is read twice", async () => {
    const a = await parseBankPdf(await buildPdf([PAGE_1]), "");
    const b = await parseBankPdf(await buildPdf([PAGE_1]), "");
    expect(a.lines.map((l) => l.fingerprint)).toEqual(b.lines.map((l) => l.fingerprint));
  });
});

/**
 * A second layout, drawn the way Federal Bank lays out a current-account
 * statement: the header is stacked over two lines, the value date comes BEFORE
 * the narration (and wrapped narration runs left under it), a separate D/C
 * column says which way the money went, dates are "01-APR-2026", and amounts
 * drop their trailing zeros ("5.9", "9764"). Every one of these defeated the
 * reader once; the figures here are invented.
 */
describe("parseBankPdf, a statement with a D/C column and trimmed amounts", () => {
  interface FRow {
    date: string;
    value: string;
    narration: string[];
    type: "D" | "C";
    amount: string;
    balance: string;
  }
  const X = { date: 41, value: 95, narration: 210, type: 323, cheque: 357, out: 400, inn: 453, bal: 510 };

  function build(rows: FRow[], withTotals = true): Promise<Uint8Array> {
    const doc = new PDFDocument({ size: "A4", margin: 0 });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    const done = new Promise<Uint8Array>((resolve) => doc.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks)))));
    doc.fontSize(8);
    doc.text("Account Number : 00000000000000", 43, 40, { lineBreak: false });
    doc.text("Effective Available Balance : 1", 43, 52, { lineBreak: false });
    // Stacked header: captions on two lines, the column names on the line between.
    doc.text("Tran", X.type, 80, { lineBreak: false });
    doc.text("Cheque", X.cheque, 80, { lineBreak: false });
    doc.text("Date", 54, 90, { lineBreak: false });
    doc.text("Value Date", X.value, 90, { lineBreak: false });
    doc.text("Particulars", X.narration, 90, { lineBreak: false });
    doc.text("Withdrawals", X.out, 90, { lineBreak: false });
    doc.text("Deposits", X.inn, 90, { lineBreak: false });
    doc.text("Balance", X.bal, 90, { lineBreak: false });
    doc.text("Type", X.type, 100, { lineBreak: false });
    doc.text("Details", X.cheque + 1, 100, { lineBreak: false });
    let y = 120;
    for (const r of rows) {
      doc.text(r.date, X.date, y, { lineBreak: false });
      doc.text(r.value, X.value + 5, y, { lineBreak: false });
      doc.text(r.narration[0], X.narration + 40, y, { lineBreak: false });
      doc.text(r.type, X.type + 11, y, { lineBreak: false });
      // Right-aligned amounts under their headers.
      if (r.type === "D") doc.text(r.amount, X.out - 10, y, { lineBreak: false, width: 54, align: "right" });
      else doc.text(r.amount, X.inn - 15, y, { lineBreak: false, width: 54, align: "right" });
      doc.text(r.balance, X.bal - 10, y, { lineBreak: false, width: 54, align: "right" });
      y += 10;
      doc.text("01:07:55 PM", X.value, y, { lineBreak: false });
      // Wrapped narration starts well LEFT of the "Particulars" header.
      for (const extra of r.narration.slice(1)) {
        doc.text(extra, 145, y, { lineBreak: false });
        y += 10;
      }
      y += 8;
    }
    if (withTotals) {
      doc.text("GRAND TOTAL", 261, y, { lineBreak: false });
      doc.text("999.00", X.out, y, { lineBreak: false });
      doc.text("999.00", X.inn, y, { lineBreak: false });
    }
    doc.end();
    return done;
  }

  const ROWS: FRow[] = [
    { date: "01-APR-2026", value: "01-APR-26", narration: ["CHRG/IMPS/2360/30-03-2026"], type: "D", amount: "5.9", balance: "1000.10" },
    { date: "02-APR-2026", value: "02-APR-26", narration: ["NFT/RAZORPAY", "PAYMEN/AXISCN1299/AXIS BANK"], type: "C", amount: "9764", balance: "10764.10" },
    { date: "04-APR-2026", value: "05-APR-26", narration: ["FT", "IMPS/IFI/6094/GOOGLEINDIADIGITALSE", "RVICE"], type: "C", amount: "25310", balance: "36074.10" },
    { date: "07-APR-2026", value: "07-APR-26", narration: ["TO ECM/6097/WWW FACEBOOK COM"], type: "D", amount: "30000", balance: "6074.10" },
    { date: "08-APR-2026", value: "08-APR-26", narration: ["NFT/FBBT2609 PRIYA N"], type: "D", amount: "5000.5", balance: "1073.60" },
  ];

  it("reads every line, in the right direction, with its amount and wrapped narration", async () => {
    const r = await parseBankPdf(await build(ROWS), "");
    expect(r.error).toBeNull();
    expect(r.lines).toHaveLength(5);
    expect(r.lines.map((l) => [l.occurredOn, l.direction, l.amountPaise])).toEqual([
      ["2026-04-01", "out", 590],
      ["2026-04-02", "in", 976400],
      ["2026-04-04", "in", 2531000],
      ["2026-04-07", "out", 3000000],
      ["2026-04-08", "out", 500050],
    ]);
    // The wrapped lines are part of the narration, the D/C marker and the time of day are not.
    expect(r.lines[1].particulars).toBe("NFT/RAZORPAY PAYMEN/AXISCN1299/AXIS BANK");
    expect(r.lines[2].particulars).toContain("GOOGLEINDIADIGITALSE");
    expect(r.lines.every((l) => !/\bPM\b|\bAM\b/.test(l.particulars) && !/^[DC]\b/.test(l.particulars))).toBe(true);
  });

  it("keeps the statement's grand total row out of the last narration", async () => {
    const r = await parseBankPdf(await build(ROWS, true), "");
    expect(r.lines[r.lines.length - 1].particulars).toBe("NFT/FBBT2609 PRIYA N");
  });

  it("still refuses when a line does not follow the running balance", async () => {
    const bad = ROWS.map((row, i) => (i === 3 ? { ...row, balance: "7000.00" } : row));
    const r = await parseBankPdf(await build(bad), "");
    expect(r.lines).toHaveLength(0);
    expect(r.error).toMatch(/running balance/);
  });
});
