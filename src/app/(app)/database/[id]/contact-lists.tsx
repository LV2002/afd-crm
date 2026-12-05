"use client";

import { X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";

import { changeListMembership } from "../actions";

/**
 * The lists one person is on: take them off any of them, or put them on another.
 * Only the membership changes; they stay in the database either way.
 */
export function ContactLists({
  contactId,
  memberOf,
  addable,
  canManage,
}: {
  contactId: string;
  memberOf: Array<{ id: string; name: string }>;
  /** Lists they could be put on: not already on it, and not filled in automatically. */
  addable: Array<{ id: string; name: string }>;
  canManage: boolean;
}) {
  const router = useRouter();
  const [target, setTarget] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function remove(listId: string, name: string) {
    if (!window.confirm(`Take this person off “${name}”? They stay in the database and on their other lists.`)) return;
    startTransition(async () => {
      const out = await changeListMembership({ contactIds: [contactId], mode: "remove", fromListId: listId, confirmed: true });
      setMessage(out.error ?? out.success ?? null);
      router.refresh();
    });
  }

  function add() {
    startTransition(async () => {
      const base = { contactIds: [contactId], mode: "add" as const, toListId: target };
      const check = await changeListMembership({ ...base, dryRun: true });
      if (check.error) return setMessage(check.error);
      const p = check.preview;
      const name = addable.find((l) => l.id === target)?.name;
      const warnings: string[] = [];
      if (p && p.noConsentYet > 0) warnings.push(`They are not on any list marked as agreed to WhatsApp. Putting them on “${name}” says they agreed.`);
      if (p && p.watchedBy.length > 0) warnings.push(`They will get the first message of: ${p.watchedBy.join(", ")}.`);
      if (warnings.length > 0 && !window.confirm(`Add to “${name}”?\n\n${warnings.join("\n\n")}`)) return;
      const out = await changeListMembership({ ...base, confirmed: true });
      setMessage(out.error ?? out.success ?? null);
      if (!out.error) setTarget("");
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border p-4">
      <h3 className="text-sm font-semibold">Lists</h3>
      {memberOf.length === 0 ? (
        <p className="text-sm text-muted-foreground">On no list.</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {memberOf.map((l) => (
            <li key={l.id} className="flex items-center gap-1 rounded-full border bg-card py-1 pl-3 pr-1 text-sm">
              {l.name}
              {canManage && (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => remove(l.id, l.name)}
                  aria-label={`Take off ${l.name}`}
                  className="rounded-full p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canManage && addable.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Combobox
            options={addable.map((l) => ({ value: l.id, label: l.name }))}
            value={target}
            onChange={setTarget}
            placeholder="Add to another list"
            searchPlaceholder="Type a list name…"
            size="sm"
            className="w-64"
          />
          <Button size="sm" variant="outline" disabled={pending || !target} onClick={add}>
            Add
          </Button>
        </div>
      )}
      {message && <p className="text-sm text-muted-foreground">{message}</p>}
    </div>
  );
}
