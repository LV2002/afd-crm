import Link from "next/link";

import { formatDateIST } from "@/lib/format/date";
import type { FlowTracking } from "@/lib/whatsapp/automation-report";
import { formatTotal } from "@/lib/whatsapp/pricing";

/**
 * "Is this automation actually sending, and what is it costing?" answered in
 * one place at the top of the automation: a plain verdict first, then the
 * numbers behind it and the reasons anything failed.
 *
 * A server component with no state: everything here is counted from the
 * automation's own run record and Meta's delivery reports.
 */
export function TrackingPanel({ tracking, isActive }: { tracking: FlowTracking; isActive: boolean }) {
  const failed = tracking.refused + tracking.notDelivered;
  const verdict = !isActive
    ? { tone: "amber", text: "This automation is switched off, so nothing is being sent." }
    : tracking.sent === 0 && failed === 0
      ? { tone: "amber", text: `Nothing has gone out in the last ${tracking.days} days. If people have been added since you switched it on, check the "Starts by itself" box above.` }
      : failed > 0 && failed >= tracking.sent
        ? { tone: "red", text: "Messages are not getting through. See the reasons below." }
        : failed > 0
          ? { tone: "amber", text: `Sending, but ${failed} message${failed === 1 ? "" : "s"} did not get through. See the reasons below.` }
          : { tone: "green", text: "Working: messages are going out and reaching people." };

  const tones: Record<string, string> = {
    green: "border-green-600/30 bg-green-50 text-green-900 dark:bg-green-950/30 dark:text-green-200",
    amber: "border-amber-600/30 bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200",
    red: "border-red-600/30 bg-red-50 text-red-900 dark:bg-red-950/30 dark:text-red-200",
  };

  const stats: Array<[string, string]> = [
    ["Sent", tracking.sent.toLocaleString("en-IN")],
    ["Delivered", tracking.delivered.toLocaleString("en-IN")],
    ["Read", tracking.read.toLocaleString("en-IN")],
    ["Did not get through", failed.toLocaleString("en-IN")],
    ["Cost", formatTotal(tracking.cost)],
  ];

  return (
    <section className="flex max-w-2xl flex-col gap-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold">Is it sending? · last {tracking.days} days</h3>
        <Link href="/whatsapp/flows/report" className="text-xs underline">
          Sent &amp; cost report
        </Link>
      </div>

      <p className={`rounded-md border px-3 py-2 text-sm ${tones[verdict.tone]}`}>{verdict.text}</p>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {stats.map(([label, value]) => (
          <div key={label} className="rounded-md bg-muted/50 p-2">
            <p className="text-xs text-muted-foreground">{label}</p>
            <p className="text-lg font-semibold">{value}</p>
          </div>
        ))}
      </div>

      <p className="text-xs text-muted-foreground">
        {tracking.lastSentAt ? `Last message sent ${formatDateIST(tracking.lastSentAt, "d MMM yyyy, h:mm a")}. ` : "No message sent yet. "}
        Sent is counted the moment a message leaves; delivered, read and cost come from WhatsApp a little later, so the
        newest messages can show as sent with the rest to follow.
        {tracking.billable > 0 ? ` ${tracking.billable} billed.` : ""}
      </p>

      {tracking.reasons.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">Why messages did not get through</p>
          <ul className="list-inside list-disc text-sm text-muted-foreground">
            {tracking.reasons.map((r) => (
              <li key={r.reason}>
                {r.reason} <span className="text-foreground">· {r.count}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
