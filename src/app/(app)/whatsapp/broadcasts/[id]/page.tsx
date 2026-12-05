import Link from "next/link";
import { notFound } from "next/navigation";

import { AccessDenied } from "@/components/layout/access-denied";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { can, getCurrentUser } from "@/lib/auth/session";
import { formatDateIST } from "@/lib/format/date";
import { maskPhone } from "@/lib/leads/mask-phone";
import { createClient } from "@/lib/supabase/server";
import {
  OUTCOME_LABEL,
  SHOWS,
  SHOW_LABEL,
  applyShow,
  outcomeOf,
  parseShow,
  reasonFor,
  type Outcome,
} from "@/lib/whatsapp/broadcast-recipients";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 100;

interface RecipientRow {
  id: string;
  phone: string;
  status: "queued" | "sent" | "failed";
  variant: "a" | "b";
  error_message: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  replied_at: string | null;
  failed_at: string | null;
  lead: { id: string; student_name: string } | null;
  contact: { id: string; name: string } | null;
  student: { id: string; full_name: string } | null;
}

const OUTCOME_TONE: Record<Outcome, "default" | "secondary" | "destructive" | "outline"> = {
  read: "default",
  delivered: "default",
  not_delivered: "destructive",
  not_sent: "destructive",
  sent: "secondary",
  waiting: "outline",
};

/**
 * One broadcast, person by person: who it reached, who it did not, and why.
 *
 * Phone numbers are masked here, as everywhere a list of people is shown
 * (CLAUDE.md #6). The download carries the full numbers only for somebody
 * who may reveal them, and writes an audit row either way.
 */
export default async function BroadcastRecipientsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getCurrentUser();
  if (!user || !can(user, "whatsapp.campaign")) return <AccessDenied />;

  const { id } = await params;
  const query = await searchParams;
  const show = parseShow(typeof query.show === "string" ? query.show : null);
  const page = Math.max(1, Number(typeof query.page === "string" ? query.page : 1) || 1);

  const supabase = await createClient();
  const { data: broadcast } = await supabase
    .from("whatsapp_broadcasts")
    .select("id, name, template_name, template_name_b, total_recipients, started_at, scheduled_for")
    .eq("id", id)
    .maybeSingle<{ id: string; name: string; template_name: string; template_name_b: string | null; total_recipients: number; started_at: string | null; scheduled_for: string | null }>();
  if (!broadcast) notFound();

  const base = () => supabase.from("whatsapp_broadcast_recipients").select("id", { count: "exact", head: true }).eq("broadcast_id", id);
  const [counts, { data, count }] = await Promise.all([
    Promise.all(SHOWS.map(async (key) => [key, (await applyShow(base(), key)).count ?? 0] as const)),
    applyShow(
      supabase
        .from("whatsapp_broadcast_recipients")
        .select(
          "id, phone, status, variant, error_message, sent_at, delivered_at, read_at, replied_at, failed_at, lead:leads(id, student_name), contact:contacts(id, name), student:students(id, full_name)",
          { count: "exact" },
        )
        .eq("broadcast_id", id),
      show,
    )
      .order("sent_at", { ascending: false, nullsFirst: false })
      .order("id")
      .range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1)
      .returns<RecipientRow[]>(),
  ]);
  const countOf = new Map(counts);
  const rows = data ?? [];
  const lastPage = Math.max(1, Math.ceil((count ?? 0) / PAGE_SIZE));
  const hrefFor = (next: { show?: string; page?: number }) => {
    const p = new URLSearchParams();
    const s = next.show ?? show;
    if (s !== "all") p.set("show", s);
    if ((next.page ?? 1) > 1) p.set("page", String(next.page));
    const qs = p.toString();
    return `/whatsapp/broadcasts/${id}${qs ? `?${qs}` : ""}`;
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link href="/whatsapp/broadcasts" className="text-sm text-muted-foreground underline">
            ← All broadcasts
          </Link>
          <h2 className="text-lg font-semibold">{broadcast.name}</h2>
          <p className="text-sm text-muted-foreground">
            Template {broadcast.template_name}
            {broadcast.template_name_b ? ` and ${broadcast.template_name_b} (A/B test)` : ""} ·{" "}
            {broadcast.total_recipients.toLocaleString("en-IN")} people
            {broadcast.started_at ? ` · started ${formatDateIST(broadcast.started_at, "d MMM yyyy, h:mm a")}` : ""}
          </p>
        </div>
        <a
          href={`/whatsapp/broadcasts/${id}/export${show !== "all" ? `?show=${show}` : ""}`}
          className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent"
        >
          Download this list (CSV)
        </a>
      </div>

      <div className="flex flex-wrap gap-2 text-sm">
        {SHOWS.map((key) => (
          <Link
            key={key}
            href={hrefFor({ show: key })}
            className={cn(
              "rounded-full border px-3 py-1",
              key === show ? "border-foreground bg-foreground text-background" : "text-muted-foreground hover:bg-accent/50",
              key === "problem" && countOf.get(key) && key !== show ? "border-destructive/50 text-destructive" : "",
            )}
          >
            {SHOW_LABEL[key]} <span className="opacity-70">({(countOf.get(key) ?? 0).toLocaleString("en-IN")})</span>
          </Link>
        ))}
      </div>

      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">Nobody in this group.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Person</TableHead>
              <TableHead>Number</TableHead>
              <TableHead>Result</TableHead>
              <TableHead>Why</TableHead>
              <TableHead>When</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => {
              const outcome = outcomeOf(r);
              const who = r.lead
                ? { name: r.lead.student_name, href: `/leads/${r.lead.id}` }
                : r.contact
                  ? { name: r.contact.name, href: `/database/${r.contact.id}` }
                  : r.student
                    ? { name: r.student.full_name, href: null }
                    : { name: "—", href: null };
              return (
                <TableRow key={r.id}>
                  <TableCell className="font-medium">
                    {who.href ? (
                      <Link href={who.href} className="hover:underline">
                        {who.name}
                      </Link>
                    ) : (
                      who.name
                    )}
                    {broadcast.template_name_b && <span className="ml-1 text-xs font-normal text-muted-foreground">· version {r.variant.toUpperCase()}</span>}
                    {r.replied_at && <span className="ml-1 text-xs font-normal text-muted-foreground">· replied</span>}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-sm">{maskPhone(r.phone)}</TableCell>
                  <TableCell>
                    <Badge variant={OUTCOME_TONE[outcome]}>{OUTCOME_LABEL[outcome]}</Badge>
                  </TableCell>
                  <TableCell className="max-w-md text-xs text-muted-foreground">{reasonFor(outcome, r.error_message)}</TableCell>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                    {r.read_at
                      ? `Read ${formatDateIST(r.read_at, "d MMM, h:mm a")}`
                      : r.delivered_at
                        ? `Delivered ${formatDateIST(r.delivered_at, "d MMM, h:mm a")}`
                        : r.failed_at
                          ? `Failed ${formatDateIST(r.failed_at, "d MMM, h:mm a")}`
                          : r.sent_at
                            ? `Sent ${formatDateIST(r.sent_at, "d MMM, h:mm a")}`
                            : "—"}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      {lastPage > 1 && (
        <div className="flex items-center gap-3 text-sm">
          {page > 1 && (
            <Link href={hrefFor({ page: page - 1 })} className="underline">
              ← Previous
            </Link>
          )}
          <span className="text-muted-foreground">
            Page {page} of {lastPage}
          </span>
          {page < lastPage && (
            <Link href={hrefFor({ page: page + 1 })} className="underline">
              Next →
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
