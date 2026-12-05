import Link from "next/link";

import { AccessDenied } from "@/components/layout/access-denied";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { can, getCurrentUser } from "@/lib/auth/session";
import { formatDateIST } from "@/lib/format/date";
import { describeSchedule } from "@/lib/whatsapp/schedule";
import { createClient } from "@/lib/supabase/server";
import { broadcastFunnels, pct } from "@/lib/whatsapp/broadcast-funnel";
import { broadcastFailureReasons } from "@/lib/whatsapp/broadcast-failures";

import { CancelBroadcastButton } from "./cancel-button";

interface BroadcastRow {
  id: string;
  name: string;
  template_name: string;
  template_name_b: string | null;
  status: "draft" | "scheduled" | "sending" | "completed" | "failed" | "cancelled";
  audience_entity: "lead" | "student" | "contact";
  total_recipients: number;
  sent_count: number;
  failed_count: number;
  started_at: string | null;
  scheduled_for: string | null;
}

const STATUS_VARIANT: Record<BroadcastRow["status"], "default" | "secondary" | "destructive"> = {
  draft: "secondary",
  scheduled: "secondary",
  sending: "default",
  completed: "default",
  failed: "destructive",
  // A person stopped it. Not "destructive" — nothing went wrong, somebody
  // changed their mind, and colouring a decision like a fault is how a
  // dashboard trains people to ignore red.
  cancelled: "secondary",
};

export default async function WhatsAppBroadcastsPage() {
  const user = await getCurrentUser();
  if (!user || !can(user, "whatsapp.campaign")) return <AccessDenied />;

  const supabase = await createClient();
  const { data: broadcasts } = await supabase
    .from("whatsapp_broadcasts")
    .select(
      "id, name, template_name, template_name_b, status, audience_entity, total_recipients, sent_count, failed_count, started_at, scheduled_for",
    )
    .order("created_at", { ascending: false })
    .returns<BroadcastRow[]>();

  // Why the failures failed. Recorded on every recipient since broadcasts
  // shipped, and shown on no screen until now — so a red "(1 failed)" was
  // the end of what anybody could learn, while Meta's own refusal sat in
  // the database.
  const failures = await broadcastFailureReasons(
    supabase,
    (broadcasts ?? []).filter((b) => b.failed_count > 0).map((b) => b.id),
  );

  const funnels = await broadcastFunnels(
    supabase,
    (broadcasts ?? []).filter((b) => b.sent_count > 0).slice(0, 25).map((b) => b.id),
  );

  const abIds = (broadcasts ?? []).filter((b) => b.template_name_b && b.sent_count > 0).slice(0, 25).map((b) => b.id);
  const [funnelA, funnelB] = await Promise.all([broadcastFunnels(supabase, abIds, "a"), broadcastFunnels(supabase, abIds, "b")]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <p className="max-w-2xl text-sm text-muted-foreground">
          An approved template sent to a slice of your leads, students or database, picked with the same
          filters as Insights. Each message can carry that person&rsquo;s own name and details. Send
          it now or set a time; a background job sends a few at a time, so refresh to see progress.
        </p>
        <Button asChild>
          <Link href="/whatsapp/broadcasts/new">New broadcast</Link>
        </Button>
      </div>

      {!broadcasts || broadcasts.length === 0 ? (
        <p className="text-sm text-muted-foreground">No broadcasts sent yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Template</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Progress</TableHead>
              <TableHead>When</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {broadcasts.map((b) => (
              <TableRow key={b.id}>
                <TableCell className="font-medium">
                  <Link href={`/whatsapp/broadcasts/${b.id}`} className="underline-offset-2 hover:underline">
                    {b.name}
                  </Link>
                  <p className="text-xs font-normal text-muted-foreground">See who got it</p>
                </TableCell>
                <TableCell>
                  {b.template_name}
                  {b.template_name_b && <p className="text-xs text-muted-foreground">A/B test with {b.template_name_b}</p>}
                </TableCell>
                <TableCell>
                  <Badge variant={STATUS_VARIANT[b.status]}>{b.status}</Badge>
                </TableCell>
                <TableCell>
                  {b.sent_count + b.failed_count} / {b.total_recipients}
                  {b.template_name_b && funnelA.get(b.id) && funnelB.get(b.id) && (
                    <div className="mt-1 text-xs font-normal text-muted-foreground">
                      {(["A", "B"] as const).map((label) => {
                        const f = (label === "A" ? funnelA : funnelB).get(b.id)!;
                        return (
                          <p key={label}>
                            Version {label}: sent {f.sent} · read {pct(f.read, f.sent)}% · replied {pct(f.replied, f.sent)}%
                          </p>
                        );
                      })}
                    </div>
                  )}
                  {!b.template_name_b && funnels.get(b.id) && (
                    <p className="mt-1 text-xs font-normal text-muted-foreground">
                      Delivered {funnels.get(b.id)!.delivered} ({pct(funnels.get(b.id)!.delivered, funnels.get(b.id)!.sent)}%) ·
                      Read {funnels.get(b.id)!.read} ({pct(funnels.get(b.id)!.read, funnels.get(b.id)!.sent)}%) ·
                      Replied {funnels.get(b.id)!.replied} ({pct(funnels.get(b.id)!.replied, funnels.get(b.id)!.sent)}%)
                    </p>
                  )}
                  {b.failed_count > 0 && (
                    <span className="text-destructive"> ({b.failed_count} failed)</span>
                  )}
                  {/*
                    Meta's wording, unedited. Paraphrasing a platform's
                    refusal is how a searchable error becomes an
                    unsearchable one, and this is the string somebody will
                    paste into Meta's own documentation.
                  */}
                  {(failures.get(b.id) ?? []).map((failure) => (
                    <p
                      key={failure.reason}
                      className="mt-1 max-w-md text-xs font-normal text-muted-foreground"
                    >
                      {failure.reason}
                      {failure.count > 1 && ` (${failure.count})`}
                    </p>
                  ))}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {b.status === "scheduled" && b.scheduled_for
                    ? `Goes out ${describeSchedule(b.scheduled_for)}`
                    : b.started_at
                      ? formatDateIST(b.started_at, "d MMM yyyy, h:mm a")
                      : "—"}
                </TableCell>
                <TableCell className="text-right">
                  {(b.status === "scheduled" || b.status === "sending") && (
                    <CancelBroadcastButton
                      broadcastId={b.id}
                      scheduled={b.status === "scheduled"}
                    />
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
