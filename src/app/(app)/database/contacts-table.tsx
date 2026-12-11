"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

import { changeListMembership, moveContactsToLeads, revealContactPhone, type ListChange, type PromoteRowResult } from "./actions";

export interface ContactRow {
  id: string;
  name: string;
  maskedPhone: string | null;
  hasPhone: boolean;
  email: string | null;
  className: string | null;
  city: string | null;
  lists: string[];
  /** Already moved or merged into this lead. */
  linked: { leadId: string; leadNumber: number; how: string | null } | null;
  /** The same person is a lead already, but no move or merge has been done from here. */
  match: { leadId: string; leadNumber: number; counsellor: string | null } | null;
}

export interface ListOption {
  id: string;
  name: string;
  /** Filled in automatically from profile forms: people can leave it but not be put on it by hand. */
  automatic: boolean;
}

export function ContactsTable({
  rows,
  canPromote,
  canReveal,
  canManage,
  lists = [],
  currentList = null,
  sort = null,
  sortHrefs = {},
}: {
  rows: ContactRow[];
  canPromote: boolean;
  canReveal: boolean;
  canManage: boolean;
  lists?: ListOption[];
  /** The list being viewed, when one is chosen: what "remove" and "move" take people off. */
  currentList?: { id: string; name: string } | null;
  /** The column the list is sorted by, and which way. */
  sort?: { key: string; dir: "asc" | "desc" } | null;
  /** Where clicking each sortable header goes. A column with no entry is not sortable. */
  sortHrefs?: Record<string, string>;
}) {
  const router = useRouter();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [report, setReport] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [target, setTarget] = useState("");
  const [listReport, setListReport] = useState<string | null>(null);

  // Only people who can be acted on are tickable: not already linked, and
  // with a phone number, which a lead requires.
  const tickable = rows.filter((r) => !r.linked && r.hasPhone);
  // Moving into the leads only applies to the ticked people who can be moved.
  const selected = tickable.filter((r) => picked.has(r.id));
  const mergeCount = selected.filter((r) => r.match).length;
  // For the list tools anybody on the page can be ticked, a lead or not.
  const everyone = rows.filter((r) => picked.has(r.id));
  const canTick = canPromote || canManage;
  const targets = lists.filter((l) => !l.automatic && l.id !== currentList?.id);

  function changeLists(mode: ListChange) {
    setListReport(null);
    const ids = everyone.map((r) => r.id);
    const base = { contactIds: ids, mode, fromListId: currentList?.id ?? null, toListId: target || null };
    startTransition(async () => {
      // First ask what it would do: consent and automations matter before the fact, not after.
      const check = await changeListMembership({ ...base, dryRun: true });
      if (check.error) return setListReport(check.error);
      const p = check.preview;
      const toName = lists.find((l) => l.id === target)?.name;
      const warnings: string[] = [];
      if (p && p.noConsentYet > 0 && toName) warnings.push(`${p.noConsentYet} of them are not on any list marked as agreed to WhatsApp. Putting them on “${toName}” says they agreed.`);
      if (p && p.watchedBy.length > 0) warnings.push(`Anyone newly added will get the first message of: ${p.watchedBy.join(", ")}.`);
      if (p?.fromIsAutomatic) warnings.push("The list you are taking them off fills itself from profile forms, so active students may be put back within the hour.");
      const what = mode === "remove" ? `Take ${ids.length} off “${currentList?.name}”` : mode === "move" ? `Move ${ids.length} from “${currentList?.name}” to “${toName}”` : `Add ${ids.length} to “${toName}”`;
      if (!window.confirm(`${what}?${warnings.length ? `\n\n${warnings.join("\n\n")}` : "\n\nNobody is deleted from the database."}`)) return;
      const done = await changeListMembership({ ...base, confirmed: true });
      setListReport(done.error ?? done.success ?? null);
      if (!done.error) {
        setPicked(new Set());
        router.refresh();
      }
    });
  }

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  function run(ids: string[]) {
    setReport(null);
    startTransition(async () => {
      const outcome = await moveContactsToLeads(ids);
      if (outcome.error) {
        setReport(outcome.error);
        return;
      }
      setReport(summarise(outcome.results ?? []));
      setPicked(new Set());
      router.refresh();
    });
  }

  async function reveal(id: string) {
    const result = await revealContactPhone(id);
    if (result.phone) setRevealed((r) => ({ ...r, [id]: result.phone as string }));
  }

  if (rows.length === 0) {
    return (
      <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
        Nobody here yet.{canManage && " Add a contact, or import a file."}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {canManage && everyone.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border p-3">
          <span className="text-sm">{everyone.length} selected</span>
          {currentList && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => changeLists("remove")}>
              Remove from {currentList.name}
            </Button>
          )}
          <Combobox
            options={targets.map((l) => ({ value: l.id, label: l.name }))}
            value={target}
            onChange={setTarget}
            placeholder="Choose another list"
            searchPlaceholder="Type a list name…"
            size="sm"
            className="w-64"
          />
          {currentList && (
            <Button size="sm" disabled={pending || !target} onClick={() => changeLists("move")}>
              Move to it
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={pending || !target} onClick={() => changeLists("add")}>
            Also add to it
          </Button>
          {listReport && <span className="basis-full text-sm text-muted-foreground">{listReport}</span>}
        </div>
      )}
      {canManage && everyone.length === 0 && listReport && <p className="text-sm text-muted-foreground">{listReport}</p>}

      {canPromote && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border p-3">
          <span className="text-sm">
            {selected.length === 0
              ? "Tick people to move them into the leads"
              : `${selected.length} selected${mergeCount > 0 ? ` · ${mergeCount} already a lead (will merge)` : ""}`}
          </span>
          <Button size="sm" disabled={pending || selected.length === 0} onClick={() => run(selected.map((r) => r.id))}>
            {pending ? "Working…" : selected.length > 0 && mergeCount === selected.length ? "Merge selected" : "Move selected to leads"}
          </Button>
          {report && <span className="text-sm text-muted-foreground">{report}</span>}
        </div>
      )}
      {!canPromote && report && <p className="text-sm text-muted-foreground">{report}</p>}

      <Table>
        <TableHeader>
          <TableRow>
            {canTick && (
              <TableHead className="w-8">
                <input
                  type="checkbox"
                  aria-label="Select everybody on this page"
                  checked={rows.length > 0 && rows.every((r) => picked.has(r.id))}
                  onChange={(event) => setPicked(event.target.checked ? new Set(rows.map((r) => r.id)) : new Set())}
                />
              </TableHead>
            )}
            <SortableHead id="name" label="Name" sort={sort} hrefs={sortHrefs} />
            <SortableHead id="phone" label="Phone" sort={sort} hrefs={sortHrefs} />
            <SortableHead id="class" label="Class" sort={sort} hrefs={sortHrefs} />
            <SortableHead id="city" label="City" sort={sort} hrefs={sortHrefs} />
            <TableHead title="A person can be on several lists, so this column can't be sorted. Use the list filter above instead.">Lists</TableHead>
            <SortableHead id="lead" label="Lead?" sort={sort} hrefs={sortHrefs} />
            {canPromote && <TableHead className="text-right" />}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            const actionable = !r.linked && r.hasPhone;
            return (
              <TableRow key={r.id}>
                {canTick && (
                  <TableCell>
                    <input
                      type="checkbox"
                      aria-label={`Select ${r.name}`}
                      checked={picked.has(r.id)}
                      onChange={() => toggle(r.id)}
                    />
                  </TableCell>
                )}
                <TableCell>
                  <Link href={`/database/${r.id}`} className="font-medium hover:underline">
                    {r.name}
                  </Link>
                  {r.email && <div className="text-xs text-muted-foreground">{r.email}</div>}
                </TableCell>
                <TableCell className="whitespace-nowrap">
                  {revealed[r.id] ?? r.maskedPhone ?? <span className="text-muted-foreground">—</span>}
                  {canReveal && r.hasPhone && !revealed[r.id] && (
                    <button type="button" onClick={() => reveal(r.id)} className="ml-2 text-xs underline">
                      Show
                    </button>
                  )}
                </TableCell>
                <TableCell>{r.className ?? <span className="text-muted-foreground">—</span>}</TableCell>
                <TableCell>{r.city ?? <span className="text-muted-foreground">—</span>}</TableCell>
                <TableCell className="max-w-56 text-xs text-muted-foreground">{r.lists.join(", ")}</TableCell>
                <TableCell>
                  {r.linked ? (
                    <Badge variant="secondary">
                      <Link href={`/leads/${r.linked.leadId}`}>
                        {r.linked.how === "merged" ? "Merged" : "Moved"} · Lead #{r.linked.leadNumber}
                      </Link>
                    </Badge>
                  ) : r.match ? (
                    <Badge variant="outline" title={r.match.counsellor ? `With ${r.match.counsellor}` : "Unassigned"}>
                      Already a lead · #{r.match.leadNumber}
                    </Badge>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                {canPromote && (
                  <TableCell className="text-right">
                    {actionable ? (
                      <Button size="sm" variant="outline" disabled={pending} onClick={() => run([r.id])}>
                        {r.match ? "Merge" : "Move to leads"}
                      </Button>
                    ) : !r.linked && !r.hasPhone ? (
                      <span className="text-xs text-muted-foreground">Needs a phone</span>
                    ) : null}
                  </TableCell>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function SortableHead({
  id,
  label,
  sort,
  hrefs,
}: {
  id: string;
  label: string;
  sort: { key: string; dir: "asc" | "desc" } | null;
  hrefs: Record<string, string>;
}) {
  const active = sort?.key === id;
  return (
    <TableHead aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      <Link href={hrefs[id] ?? "#"} className="inline-flex items-center gap-1 hover:underline" title={`Sort by ${label.toLowerCase()}`}>
        {label}
        <span aria-hidden className={active ? "text-foreground" : "text-muted-foreground/50"}>
          {active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}
        </span>
      </Link>
    </TableHead>
  );
}

function summarise(results: PromoteRowResult[]): string {
  let moved = 0;
  let merged = 0;
  const failures: string[] = [];
  for (const { result } of results) {
    if (!result.ok) failures.push(result.error);
    else if (result.how === "moved") moved++;
    else merged++;
  }
  const parts: string[] = [];
  if (moved) parts.push(`${moved} moved into the leads`);
  if (merged) parts.push(`${merged} merged with an existing lead`);
  if (failures.length) parts.push(`${failures.length} could not be done: ${failures[0]}`);
  return parts.join(" · ") || "Nothing to do.";
}
