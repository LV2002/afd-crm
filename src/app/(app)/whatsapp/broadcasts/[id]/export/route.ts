import { writeAuditLog } from "@/lib/audit/log";
import { can, getCurrentUser } from "@/lib/auth/session";
import { csvEscape } from "@/lib/format/csv";
import { formatDateIST } from "@/lib/format/date";
import { maskPhone } from "@/lib/leads/mask-phone";
import { createClient } from "@/lib/supabase/server";
import { OUTCOME_LABEL, applyShow, outcomeOf, parseShow, reasonFor } from "@/lib/whatsapp/broadcast-recipients";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Row {
  phone: string;
  status: "queued" | "sent" | "failed";
  variant: "a" | "b";
  error_message: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  replied_at: string | null;
  failed_at: string | null;
  lead: { student_name: string } | null;
  contact: { name: string } | null;
  student: { full_name: string } | null;
}

/**
 * The people on one broadcast screen, as a spreadsheet: who it reached, who it
 * did not, and why. Every export is audited (CLAUDE.md #5). Full numbers only
 * for somebody who may reveal them (#6); everybody else gets the masked form,
 * as the on-screen list does. Run under the person's own session, so what they
 * can read is what RLS lets them read.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user || !can(user, "whatsapp.campaign")) return new Response("Not allowed", { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return new Response("Not found", { status: 404 });

  const show = parseShow(new URL(request.url).searchParams.get("show"));
  const fullNumbers = can(user, "lead.reveal_phone");
  const supabase = await createClient();

  const { data: broadcast } = await supabase.from("whatsapp_broadcasts").select("id, name").eq("id", id).maybeSingle<{ id: string; name: string }>();
  if (!broadcast) return new Response("Not found", { status: 404 });

  const rows: Row[] = [];
  // PostgREST answers at most 1,000 rows at a time, however large the broadcast.
  for (let from = 0; ; from += 1000) {
    const { data, error } = await applyShow(
      supabase
        .from("whatsapp_broadcast_recipients")
        .select(
          "phone, status, variant, error_message, sent_at, delivered_at, read_at, replied_at, failed_at, lead:leads(student_name), contact:contacts(name), student:students(full_name)",
        )
        .eq("broadcast_id", id),
      show,
    )
      .order("id")
      .range(from, from + 999)
      .returns<Row[]>();
    if (error) return new Response("Could not read the list", { status: 500 });
    rows.push(...(data ?? []));
    if ((data ?? []).length < 1000) break;
  }

  const when = (iso: string | null) => (iso ? formatDateIST(iso, "yyyy-MM-dd HH:mm") : "");
  const lines = [
    ["Name", "Number", "Result", "Why", "Sent", "Delivered", "Read", "Replied", "Version"].map(csvEscape).join(","),
    ...rows.map((r) => {
      const outcome = outcomeOf(r);
      return [
        r.lead?.student_name ?? r.contact?.name ?? r.student?.full_name ?? "",
        fullNumbers ? r.phone : maskPhone(r.phone),
        OUTCOME_LABEL[outcome],
        reasonFor(outcome, r.error_message),
        when(r.sent_at),
        when(r.delivered_at),
        when(r.read_at),
        when(r.replied_at),
        r.variant.toUpperCase(),
      ]
        .map((v) => csvEscape(String(v)))
        .join(",");
    }),
  ];

  await writeAuditLog(supabase, {
    actorId: user.id,
    action: "whatsapp.broadcast_export",
    entityType: "whatsapp_broadcasts",
    entityId: id,
    after: { show, rows: rows.length, fullNumbers },
  });

  const safeName = broadcast.name.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 60) || "broadcast";
  return new Response(`﻿${lines.join("\n")}\n`, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${safeName}-${show}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
