import { and, gte, isNotNull, isNull, lte, type SQL } from "drizzle-orm";

import { enrolments } from "@/lib/db/schema";

/**
 * THE ADMISSION DATE RULE (CLAUDE.md § The admission date rule).
 *
 * An admission is recognised on the day it is confirmed — the day the lead is
 * marked Took admission, `enrolments.sales_to_accounts_at` — on every screen,
 * report, filter and integration, however old the inquiry. Leads are counted
 * by the day they enquired; admissions by the day they were confirmed. Never
 * count a "won" by the lead's created date.
 *
 * This module is the one place that says so in code, so a report does not
 * re-derive it (and quietly get it wrong, as the Insights page did).
 */

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Start of an India-time day, as an instant. `null` for anything that is not `yyyy-MM-dd`. */
export function istDayStart(day: string | null | undefined): Date | null {
  return day && DAY.test(day) ? new Date(`${day}T00:00:00+05:30`) : null;
}

/** The last millisecond of an India-time day. */
export function istDayEnd(day: string | null | undefined): Date | null {
  return day && DAY.test(day) ? new Date(`${day}T23:59:59.999+05:30`) : null;
}

/** `yyyy-MM` of an instant, in India time: the month an admission is recognised in. */
export function istMonthOf(instant: Date | string): string {
  const date = typeof instant === "string" ? new Date(instant) : instant;
  return new Date(date.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 7);
}

/**
 * The admissions confirmed inside a window of India-time days (either end open):
 * live rows only, and past the sales-to-accounts gate. A dropped admission is
 * kept (it is filtered separately) so a report can say how many have since left.
 */
export function admissionsConfirmedBetween(from?: string | null, to?: string | null): SQL {
  const start = istDayStart(from);
  const end = istDayEnd(to);
  return and(
    isNull(enrolments.deletedAt),
    isNotNull(enrolments.salesToAccountsAt),
    start ? gte(enrolments.salesToAccountsAt, start) : undefined,
    end ? lte(enrolments.salesToAccountsAt, end) : undefined,
  ) as SQL;
}
