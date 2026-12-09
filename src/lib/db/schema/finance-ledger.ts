import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import { idColumn, softDelete, timestamps } from "./_helpers";
import { profiles } from "./auth";
import { centers } from "./org";
import { students } from "./academics";
import { enrolments, payments } from "./finance";

/**
 * The institute's own money — the CRM half of AFD's finance workbook.
 *
 * The workbook's core design is kept exactly, because it is the right one:
 * ONE ledger records every rupee, every other view is derived from it, and
 * nothing is ever edited or deleted. A mistake is corrected by appending a
 * mirrored negative row, so totals net out on their own and the trail
 * survives. That is the same rule `payments` already follows (CLAUDE.md
 * non-negotiable #7), extended from student fees to the whole business.
 *
 * One thing the spreadsheet could not do is enforce who sees it. There,
 * protection stopped editing but not reading — its own comment says so —
 * and anyone with the link could open every tab or take a copy. Here it is
 * RLS: `finance.read` decides, a centre head sees their own centre, and a
 * counsellor sees nothing at all.
 */

export const financeAccountTypeEnum = pgEnum("finance_account_type", [
  "bank",
  "cash",
  "petty_cash",
  /**
   * What the institute owes a director, and what a director has taken out:
   * contributions and drawings are moves to and from this account, so they
   * are in the books and the bank balance still agrees, without being income
   * or expense. No statement, like cash.
   */
  "director",
  /**
   * A payment gateway's clearing account. Student payments land here at the
   * amount the student paid, the gateway's charge comes out, and the net is
   * one transfer to the bank, which is the entry the bank line matches.
   */
  "gateway",
]);

/**
 * Extra centres an account serves, besides its own (`finance_accounts.center_id`,
 * the main one). A bank account that takes fees for every centre lists them
 * here. Each transaction still carries one centre of its own, which for a
 * student's fee is the student's centre, so centre reports stay true.
 */
export const financeAccountCenters = pgTable(
  "finance_account_centers",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => financeAccounts.id, { onDelete: "cascade" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.centerId] }), index("finance_account_centers_center_idx").on(t.centerId)],
);

/**
 * Every bank account, cash box and petty cash float, by centre.
 *
 * Rows rather than the three fixed ledgers the workbook started with: a
 * second bank account, or a fourth centre, is data an admin adds, not a
 * schema change. `opening_balance_paise` is the balance on the day the CRM
 * took over; the current balance is that plus everything the ledger says,
 * never a stored counter.
 */
export const financeAccounts = pgTable(
  "finance_accounts",
  {
    id: idColumn(),
    name: text("name").notNull(),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "restrict" }),
    type: financeAccountTypeEnum("type").notNull(),
    openingBalancePaise: bigint("opening_balance_paise", { mode: "number" }).notNull().default(0),
    /**
     * The day the opening balance is struck: the closing balance of that day.
     * Only entries dated after it add to the balance; earlier ones still
     * count in income and expense reports. Null means every entry counts.
     */
    openingAsOf: date("opening_as_of"),
    /**
     * Petty cash only: the float this box is topped up to. A balance
     * below a fifth of it is flagged, which is what the workbook's
     * "Petty Cash Float" config did — per account here, because two
     * centres run different floats.
     */
    floatPaise: bigint("float_paise", { mode: "number" }),
    isActive: boolean("is_active").notNull().default(true),
    ...timestamps(),
    ...softDelete(),
  },
  (t) => [
    uniqueIndex("finance_accounts_name_uq").on(t.name).where(sql`deleted_at is null`),
    index("finance_accounts_center_idx").on(t.centerId),
  ],
);

export const financeDirectionEnum = pgEnum("finance_direction", [
  "in",
  "out",
  "transfer_in",
  "transfer_out",
]);

/**
 * What kind of money this is, independent of which way it moved.
 *
 * The workbook inferred this from the category string ("Course Fees" meant
 * a student payment). A column is better: a category is a label an admin
 * can rename, and a report that breaks when somebody renames "Course Fees"
 * is a report that will break.
 */
export const financeKindEnum = pgEnum("finance_kind", [
  "fee",
  "other_income",
  "expense",
  "transfer",
]);

export const financeTransactions = pgTable(
  "finance_transactions",
  {
    id: idColumn(),
    /** Human reference, gapless from a DB sequence — same approach as receipts. */
    txnNo: bigserial("txn_no", { mode: "number" }).notNull(),

    /** The date the money actually moved, which is not the date it was typed in. */
    occurredOn: date("occurred_on").notNull(),
    direction: financeDirectionEnum("direction").notNull(),
    kind: financeKindEnum("kind").notNull(),

    accountId: uuid("account_id")
      .notNull()
      .references(() => financeAccounts.id, { onDelete: "restrict" }),
    /**
     * Copied from the account at write time, exactly as the workbook does.
     * Resolving it live would rewrite history the day an account is moved
     * between centres, and a centre's past months must not change.
     */
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "restrict" }),

    /**
     * A `dropdown_options` value — category `finance_expense_category` or
     * `finance_income_category`. Not a hard FK: dropdown options are keyed
     * by id, and the same soft-reference-by-value pattern is already used
     * for `leads.temperature`. Fees and transfers carry a fixed label.
     */
    category: text("category").notNull(),

    /**
     * Negative on a reversal, and that is the whole mechanism: the pair
     * sums to zero, so every total corrects itself with no row rewritten.
     */
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),

    description: text("description").notNull(),
    /** Bill number, cheque number, UPI reference — whatever proves it. */
    reference: text("reference"),

    /** Set on fee rows, so a student's payments and the cash ledger are one record. */
    paymentId: uuid("payment_id").references(() => payments.id, { onDelete: "restrict" }),
    enrolmentId: uuid("enrolment_id").references(() => enrolments.id, { onDelete: "restrict" }),
    studentId: uuid("student_id").references(() => students.id, { onDelete: "set null" }),
    /** Denormalised so the ledger reads without a join, as the sheet does. */
    studentName: text("student_name"),
    course: text("course"),

    /**
     * The month this money is FOR, as 'YYYY-MM', when that is not the month
     * it moved: October's GST paid in November, this month's rent paid on
     * the 3rd of next. Optional, and set by whoever categorises the line.
     * `occurred_on` stays the day the cash moved, so the bank still agrees.
     */
    period: text("period"),

    /** The two legs of one transfer share this, so they can be shown as a pair. */
    transferGroupId: uuid("transfer_group_id"),

    /**
     * The row this one reverses. A transaction is "reversed" when some
     * other row points at it — DERIVED, never a status column that would
     * have to be updated. Updating a row in an append-only ledger is the
     * thing this design exists to prevent, and the workbook's `Status`
     * column was the one place it broke its own rule.
     */
    reversesTransactionId: uuid("reverses_transaction_id").references(
      (): AnyPgColumn => financeTransactions.id,
      { onDelete: "restrict" },
    ),
    reversalReason: text("reversal_reason"),

    recordedBy: uuid("recorded_by").references(() => profiles.id, { onDelete: "set null" }),
    /** Which screen it came from, for the audit trail. */
    source: text("source"),

    // No updatedAt and no deletedAt, deliberately: a row here is never
    // touched again after insert. The RLS migration backs this up with no
    // UPDATE or DELETE policy for any role.
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("finance_txn_account_date_idx").on(t.accountId, t.occurredOn),
    index("finance_txn_center_date_idx").on(t.centerId, t.occurredOn),
    index("finance_txn_kind_date_idx").on(t.kind, t.occurredOn),
    uniqueIndex("finance_txn_no_uq").on(t.txnNo),
    // One reversal per transaction. Without this, two people hitting
    // reverse at the same moment would each append a mirror row and the
    // account would end up short by the amount, twice.
    uniqueIndex("finance_txn_reverses_uq")
      .on(t.reversesTransactionId)
      .where(sql`reverses_transaction_id is not null`),
    check("finance_txn_amount_nonzero", sql`amount_paise <> 0`),
  ],
);

export const bankLineStatusEnum = pgEnum("bank_line_status", ["pending", "posted", "skipped"]);

/**
 * One line from a bank statement, waiting for the accountant to say what it
 * was.
 *
 * This is a worklist, not the ledger and not a copy of the statement. The
 * uploaded file is parsed in memory and thrown away (see
 * `lib/finance/bank-statement.ts`); what is saved is each transaction's
 * date, narration, direction and amount, which is the minimum needed to
 * categorise it and to recognise it if the same line turns up in a later,
 * overlapping upload. No file, no account number, no bank login.
 *
 * Because it is a worklist it changes: `pending` → `posted` (a ledger row
 * was appended and is linked here) or `skipped` (money that is not income
 * or an expense, such as a student fee already in the fee ledger). The
 * ledger it feeds stays append-only; nothing here ever edits it.
 */
export const bankStatementLines = pgTable(
  "bank_statement_lines",
  {
    id: idColumn(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => financeAccounts.id, { onDelete: "restrict" }),
    /** Copied from the account when imported, as the ledger does. */
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "restrict" }),

    occurredOn: date("occurred_on").notNull(),
    particulars: text("particulars").notNull(),
    direction: text("direction").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    /** The bank's running balance after this line, kept to help spot a misread. */
    balancePaise: bigint("balance_paise", { mode: "number" }),
    /** What the accountant had already written beside the row, if anything. */
    note: text("note"),
    dateGuessed: boolean("date_guessed").notNull().default(false),

    /** Position in the statement, oldest first, so lines on the same day keep their order. */
    seq: integer("seq"),

    /** Hash of the line's content: re-uploading the same line adds nothing. */
    fingerprint: text("fingerprint").notNull(),

    status: bankLineStatusEnum("status").notNull().default("pending"),
    transactionId: uuid("transaction_id").references(() => financeTransactions.id, {
      onDelete: "restrict",
    }),
    skipReason: text("skip_reason"),

    importedBy: uuid("imported_by").references(() => profiles.id, { onDelete: "set null" }),
    importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedBy: uuid("resolved_by").references(() => profiles.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("bank_lines_fingerprint_uq").on(t.accountId, t.fingerprint),
    index("bank_lines_status_idx").on(t.accountId, t.status, t.occurredOn),
    index("bank_lines_center_idx").on(t.centerId, t.status),
    index("bank_lines_txn_idx").on(t.transactionId),
    check("bank_lines_direction", sql`direction in ('in', 'out')`),
    check("bank_lines_amount_positive", sql`amount_paise > 0`),
  ],
);

/**
 * One bank credit that is really several students' late-fee fines. The ledger
 * keeps a single entry (it has to pair with the one statement line); this says
 * how much of it each student owed. Rows add up to the entry's amount, and are
 * never edited or deleted. See migration 0161.
 */
export const financeEntryStudents = pgTable(
  "finance_entry_students",
  {
    id: idColumn(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => financeTransactions.id, { onDelete: "restrict" }),
    studentId: uuid("student_id").references(() => students.id, { onDelete: "set null" }),
    studentName: text("student_name").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("finance_entry_students_txn_idx").on(t.transactionId),
    index("finance_entry_students_student_idx").on(t.studentId),
    check("finance_entry_students_amount_check", sql`${t.amountPaise} > 0`),
  ],
);

/**
 * A note on a transaction: which mobile this bill is for, why it was a
 * refund. The ledger rows themselves are never edited, so the explanation
 * lives beside them, and unlike them it can be corrected. Every edit is
 * written to the audit log with the words it replaced.
 */
export const financeTransactionComments = pgTable(
  "finance_transaction_comments",
  {
    id: idColumn(),
    transactionId: uuid("transaction_id")
      .notNull()
      .references(() => financeTransactions.id, { onDelete: "restrict" }),
    body: text("body").notNull(),
    createdBy: uuid("created_by").references(() => profiles.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    editedBy: uuid("edited_by").references(() => profiles.id, { onDelete: "set null" }),
    editedAt: timestamp("edited_at", { withTimezone: true }),
  },
  (t) => [index("finance_txn_comments_txn_idx").on(t.transactionId, t.createdAt)],
);

/**
 * One pairing of a bank statement line with the ledger entry it belongs to.
 *
 * The point of the whole table: every rupee the bank shows is accounted for
 * by an entry in the books, and every entry in a bank account is proved by a
 * line on the statement. A line or entry with no active pair is an exception
 * and is listed until somebody deals with it.
 *
 * Pairs are never deleted. Undoing one sets `active = false` and records who
 * and why, so a pair that was made and later undone is still visible. A
 * `waived` row (no ledger entry) is a line somebody with authority accepted
 * as having none, and is reviewable the same way.
 */
export const bankMatches = pgTable(
  "bank_matches",
  {
    id: idColumn(),
    bankLineId: uuid("bank_line_id")
      .notNull()
      .references(() => bankStatementLines.id, { onDelete: "restrict" }),
    transactionId: uuid("transaction_id").references(() => financeTransactions.id, {
      onDelete: "restrict",
    }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "restrict" }),
    /** auto | categorised | manual | waived */
    method: text("method").$type<"auto" | "categorised" | "manual" | "waived">().notNull(),
    matchedBy: uuid("matched_by").references(() => profiles.id, { onDelete: "set null" }),
    note: text("note"),
    matchedAt: timestamp("matched_at", { withTimezone: true }).notNull().defaultNow(),
    active: boolean("active").notNull().default(true),
    unmatchedBy: uuid("unmatched_by").references(() => profiles.id, { onDelete: "set null" }),
    unmatchedAt: timestamp("unmatched_at", { withTimezone: true }),
    unmatchReason: text("unmatch_reason"),
  },
  (t) => [
    uniqueIndex("bank_matches_line_active_uq").on(t.bankLineId).where(sql`active`),
    uniqueIndex("bank_matches_txn_active_uq")
      .on(t.transactionId)
      .where(sql`active and transaction_id is not null`),
    index("bank_matches_center_idx").on(t.centerId, t.active),
    check("bank_matches_waiver_check", sql`(method = 'waived') = (transaction_id is null)`),
  ],
);

/**
 * A physical count of a cash box, set against what the books said it should
 * hold. Cash has no statement to be checked against, so the count is the
 * check. The expected figure is stored with the count, so it stays true
 * after later entries move the balance. Never edited.
 */
export const cashCounts = pgTable(
  "cash_counts",
  {
    id: idColumn(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => financeAccounts.id, { onDelete: "restrict" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "restrict" }),
    countedOn: date("counted_on").notNull(),
    countedPaise: bigint("counted_paise", { mode: "number" }).notNull(),
    expectedPaise: bigint("expected_paise", { mode: "number" }).notNull(),
    note: text("note"),
    countedBy: uuid("counted_by").references(() => profiles.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("cash_counts_account_idx").on(t.accountId, t.countedOn)],
);

/**
 * The balance somebody read off the bank's own app, set against what the
 * imported statement says it was that day. The one check that does not
 * depend on the statement file being honest.
 */
export const bankBalanceChecks = pgTable(
  "bank_balance_checks",
  {
    id: idColumn(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => financeAccounts.id, { onDelete: "restrict" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "restrict" }),
    asOf: date("as_of").notNull(),
    bankBalancePaise: bigint("bank_balance_paise", { mode: "number" }).notNull(),
    statementBalancePaise: bigint("statement_balance_paise", { mode: "number" }),
    note: text("note"),
    checkedBy: uuid("checked_by").references(() => profiles.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("bank_balance_checks_account_idx").on(t.accountId, t.asOf)],
);

export type FinanceAlertMetric = "bank_balance" | "income_fy";

/** A mark worth knowing about before money reaches it, e.g. 20 lakh or 1 crore. */
export const financeAlertRules = pgTable("finance_alert_rules", {
  id: idColumn(),
  label: text("label").notNull(),
  metric: text("metric").$type<FinanceAlertMetric>().notNull(),
  limitPaise: bigint("limit_paise", { mode: "number" }).notNull(),
  /** Warn when the figure reaches this share of the mark. */
  warnPercent: integer("warn_percent").notNull().default(90),
  isActive: boolean("is_active").notNull().default(true),
  ...timestamps(),
  ...softDelete(),
});

/** Which stage of which mark has already been announced, so it is said once. */
export const financeAlertState = pgTable(
  "finance_alert_state",
  {
    ruleId: uuid("rule_id")
      .notNull()
      .references(() => financeAlertRules.id, { onDelete: "cascade" }),
    periodKey: text("period_key").notNull(),
    stage: text("stage").$type<"warn" | "reached">().notNull(),
    notifiedAt: timestamp("notified_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.ruleId, t.periodKey, t.stage] })],
);
