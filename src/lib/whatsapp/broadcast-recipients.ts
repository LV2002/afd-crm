/**
 * Who a broadcast reached, who it did not, and why — one person at a time.
 *
 * The broadcasts list showed totals and grouped reasons. Neither answers the
 * question people actually have: "did THIS person get it, and if not, what do
 * I do?" Each recipient has one plain result, worked out here once so the
 * screen, the filter counts and the CSV cannot disagree.
 */

export type Outcome = "read" | "delivered" | "not_delivered" | "not_sent" | "sent" | "waiting";

export interface RecipientState {
  status: "queued" | "sent" | "failed";
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
}

/**
 * - **read / delivered**: it reached their phone.
 * - **not_delivered**: Meta took it and then could not deliver it (not on WhatsApp, the marketing cap…).
 * - **not_sent**: it never left — Meta refused it, they opted out, or they already had this message.
 * - **sent**: Meta took it and has not reported back yet (the phone may be off).
 * - **waiting**: still queued.
 */
export function outcomeOf(r: RecipientState): Outcome {
  if (r.status === "failed") return "not_sent";
  if (r.read_at) return "read";
  if (r.delivered_at) return "delivered";
  if (r.failed_at) return "not_delivered";
  if (r.status === "sent") return "sent";
  return "waiting";
}

export const OUTCOME_LABEL: Record<Outcome, string> = {
  read: "Read",
  delivered: "Delivered",
  not_delivered: "Not delivered",
  not_sent: "Not sent",
  sent: "Sent, no report yet",
  waiting: "Waiting to send",
};

/** What each person is told, when the recipient has no reason of its own. */
export function reasonFor(outcome: Outcome, errorMessage: string | null): string {
  const said = (errorMessage ?? "").trim();
  if (said && (outcome === "not_delivered" || outcome === "not_sent")) return said;
  if (outcome === "sent") return "Meta has accepted it but not yet said it arrived. The phone may be off or offline; this can take hours.";
  if (outcome === "waiting") return "Queued; it goes out on the next run.";
  return "";
}

export const SHOWS = ["all", "delivered", "read", "replied", "problem", "sent", "waiting"] as const;
export type Show = (typeof SHOWS)[number];

export const SHOW_LABEL: Record<Show, string> = {
  all: "Everyone",
  delivered: "Delivered",
  read: "Read",
  replied: "Replied",
  problem: "Did not get through",
  sent: "No report yet",
  waiting: "Waiting",
};

export function parseShow(value: string | null | undefined): Show {
  return (SHOWS as readonly string[]).includes(value ?? "") ? (value as Show) : "all";
}

/** The few PostgREST filter calls this needs. Kept structural, and loose about what each returns, so the deeply generic builder type does not have to be spelled out. */
interface Chain {
  not(column: string, operator: string, value: null): Chain;
  is(column: string, value: null): Chain;
  eq(column: string, value: string): Chain;
  or(filter: string): Chain;
}

/** Narrows a recipients query to one of the filters. */
export function applyShow<Q extends object>(query: Q, show: Show): Q {
  const q = query as unknown as Chain;
  switch (show) {
    case "delivered":
      return q.not("delivered_at", "is", null) as unknown as Q;
    case "read":
      return q.not("read_at", "is", null) as unknown as Q;
    case "replied":
      return q.not("replied_at", "is", null) as unknown as Q;
    case "problem":
      // Refused or skipped, or accepted by Meta and then not delivered.
      return q.or("status.eq.failed,and(failed_at.not.is.null,delivered_at.is.null)") as unknown as Q;
    case "sent":
      return q.eq("status", "sent").is("delivered_at", null).is("failed_at", null) as unknown as Q;
    case "waiting":
      return q.eq("status", "queued") as unknown as Q;
    default:
      return query;
  }
}
