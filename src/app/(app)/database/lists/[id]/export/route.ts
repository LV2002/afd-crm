import { writeAuditLog } from "@/lib/audit/log";
import { can, getCurrentUser } from "@/lib/auth/session";
import { buildWorkbook, fileStem, type ExportColumn } from "@/lib/contacts/export-workbook";
import { leadStateFor } from "@/lib/contacts/lead-matches";
import { formatFieldValue } from "@/lib/fields/format-field-value";
import { getFieldSchema } from "@/lib/fields/get-field-schema";
import { OPTION_BEARING_TYPES, resolveFieldOptions, type FieldOption } from "@/lib/fields/resolve-field-options";
import { formatDateIST } from "@/lib/format/date";
import { maskPhone } from "@/lib/leads/mask-phone";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A safety stop, not a target: the biggest list is a fraction of this. */
const ROW_LIMIT = 100_000;

interface DbContact {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  fields: Record<string, unknown> | null;
  lead_id: string | null;
  linked_how: string | null;
  created_at: string;
  contact_list_members: Array<{ list_id: string }>;
}

/**
 * One database list as an Excel file.
 *
 * CLAUDE.md #5: every export is audited. #6: full phone numbers only for
 * somebody who may reveal them (`lead.reveal_phone`); everyone else gets the
 * masked form, as on screen. Needs `contact.export`, which is not part of
 * `contact.read` on purpose: looking at the database is not the same as being
 * able to carry all of it away. Run under the person's own session, so what
 * they can read is what RLS lets them read.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user || !can(user, "contact.export")) return new Response("Not allowed", { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return new Response("Not found", { status: 404 });

  const fullNumbers = can(user, "lead.reveal_phone");
  const supabase = await createClient();

  const { data: list } = await supabase
    .from("contact_lists")
    .select("id, name")
    .eq("id", id)
    .is("archived_at", null)
    .maybeSingle<{ id: string; name: string }>();
  if (!list) return new Response("Not found", { status: 404 });

  const contacts: DbContact[] = [];
  // PostgREST answers at most 1,000 rows at a time, however large the list.
  for (let from = 0; contacts.length < ROW_LIMIT; from += 1000) {
    const { data, error } = await supabase
      .from("contacts")
      .select("id, name, phone, email, fields, lead_id, linked_how, created_at, contact_list_members!inner(list_id)")
      .eq("contact_list_members.list_id", id)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .order("id")
      .range(from, from + 999)
      .returns<DbContact[]>();
    if (error) return new Response("Could not read the list", { status: 500 });
    contacts.push(...(data ?? []));
    if ((data ?? []).length < 1000) break;
  }
  if (contacts.length >= ROW_LIMIT) return new Response("This list is too large to export in one file.", { status: 413 });

  // The details people hold about a contact live in `fields`, keyed like the
  // lead fields; label them the way the lead screens do.
  const schema = await getFieldSchema(supabase, "lead", user);
  const used = new Set<string>();
  for (const c of contacts) for (const [k, v] of Object.entries(c.fields ?? {})) if (v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)) used.add(k);
  const known = schema.filter((f) => used.has(f.key) && f.key !== "student_name" && f.key !== "email");
  const knownKeys = new Set(known.map((f) => f.key));
  const unknown = [...used].filter((k) => !knownKeys.has(k) && k !== "custom").sort();
  const optionEntries = await Promise.all(
    known.filter((f) => OPTION_BEARING_TYPES.has(f.type)).map(async (f) => [f.key, await resolveFieldOptions(supabase, f)] as const),
  );
  const options: Record<string, FieldOption[]> = Object.fromEntries(optionEntries);

  // Which are leads already is worked out when asked, not stored.
  const leadState = new Map<string, Awaited<ReturnType<typeof leadStateFor>> extends Map<string, infer V> ? V : never>();
  for (let i = 0; i < contacts.length; i += 500) {
    const batch = contacts.slice(i, i + 500);
    const state = await leadStateFor(batch.map((c) => ({ id: c.id, phone: c.phone, email: c.email, leadId: c.lead_id })));
    for (const [k, v] of state) leadState.set(k, v);
  }

  const clean = (v: string) => (v === "—" ? "" : v);
  // Any number, however it is stored, follows the same rule as the main one.
  const number = (v: unknown) => (typeof v === "string" && v ? (fullNumbers ? v : maskPhone(v)) : "");
  const looksLikePhone = (key: string) => /phone|mobile|whatsapp|contact_no|number/i.test(key);
  const columns: ExportColumn[] = [
    { header: "Name", width: 28 },
    { header: "Phone", width: 18 },
    { header: "Email", width: 28 },
    ...known.map((f) => ({ header: f.label, width: 20 })),
    ...unknown.map((k) => ({ header: k, width: 20 })),
    { header: "Lead?", width: 24 },
    { header: "Added", width: 14 },
  ];
  const rows = contacts.map((c) => {
    const s = leadState.get(c.id);
    const lead = s?.linked
      ? `${c.linked_how === "merged" ? "Merged" : "Moved"} · Lead #${s.linked.leadNumber}`
      : s?.match
        ? `Already a lead · #${s.match.leadNumber}`
        : "";
    const f = c.fields ?? {};
    return [
      c.name,
      c.phone ? (fullNumbers ? c.phone : maskPhone(c.phone)) : "",
      c.email ?? "",
      ...known.map((field) => (field.type === "phone" ? number(f[field.key]) : clean(formatFieldValue(field, f[field.key], options)))),
      ...unknown.map((k) => (f[k] === null || f[k] === undefined ? "" : looksLikePhone(k) ? number(String(f[k])) : String(f[k]))),
      lead,
      formatDateIST(c.created_at, "yyyy-MM-dd"),
    ];
  });

  const file = await buildWorkbook({ title: list.name, columns, rows });

  await writeAuditLog(supabase, {
    actorId: user.id,
    action: "contact.export",
    entityType: "contact_lists",
    entityId: id,
    after: { list: list.name, rows: rows.length, fullNumbers },
  });

  return new Response(new Uint8Array(file), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${fileStem(list.name)}-${new Date().toISOString().slice(0, 10)}.xlsx"`,
      "Cache-Control": "no-store",
    },
  });
}
