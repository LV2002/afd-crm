"use client";

import { useActionState, useTransition } from "react";
import { useRouter } from "next/navigation";

import { FormMessage } from "@/components/layout/form-message";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { archiveList, createList, updateList, type DatabaseFormState } from "../actions";

const initial: DatabaseFormState = {};

export interface ListValues {
  id?: string;
  name: string;
  source: string;
  description: string;
  centerId: string;
  useForAds: boolean;
  useForWhatsapp: boolean;
  /** What fills it by itself from profile forms. Empty for an ordinary list. */
  autoRole?: "" | "students" | "parents" | "art_teachers";
}

export function ListForm({
  values,
  sources,
  centers,
  canManage,
}: {
  values: ListValues;
  sources: Array<{ value: string; label: string }>;
  centers: Array<{ value: string; label: string }>;
  canManage: boolean;
}) {
  const router = useRouter();
  const [state, action, pending] = useActionState(values.id ? updateList : createList, initial);
  const [archiving, startArchive] = useTransition();
  const select = "h-10 rounded-md border border-input bg-card px-3 text-sm disabled:opacity-60";

  return (
    <form action={action} className="flex flex-col gap-4 rounded-lg border bg-card p-5">
      {values.id && <input type="hidden" name="id" value={values.id} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="List name" htmlFor={`name-${values.id ?? "new"}`} required>
          <Input id={`name-${values.id ?? "new"}`} name="name" defaultValue={values.name} required disabled={!canManage} placeholder="St Xavier's seminar, Nov 2026" />
        </Field>
        <Field label="Where they came from" hint="Becomes the lead's source if one of them is moved into the leads.">
          <select name="source" defaultValue={values.source} className={select} disabled={!canManage}>
            <option value="">Not set</option>
            {sources.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Centre (optional)">
          <select name="centerId" defaultValue={values.centerId} className={select} disabled={!canManage}>
            <option value="">Any</option>
            {centers.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Notes">
          <Input name="description" defaultValue={values.description} disabled={!canManage} placeholder="e.g. 12th-class aptitude test, 180 students" />
        </Field>
      </div>

      {values.autoRole === "students" || values.autoRole === "parents" ? (
        <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          Filled in automatically from student profile forms: the <strong>{values.autoRole}</strong> of one batch, active
          students only. People come off when the student leaves the batch. Please don&rsquo;t add people to it by hand.
        </p>
      ) : (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" name="autoRole" value="art_teachers" defaultChecked={values.autoRole === "art_teachers"} disabled={!canManage} className="mt-1" />
          <span>
            This is the <strong>art teachers</strong> list
            <span className="block text-muted-foreground">
              Any art teacher a student puts on their profile form is added here automatically. Only one list can be this.
            </span>
          </span>
        </label>
      )}

      <div className="flex flex-col gap-2 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" name="useForAds" defaultChecked={values.useForAds} disabled={!canManage} />
          May be used for Meta and Google retargeting
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" name="useForWhatsapp" defaultChecked={values.useForWhatsapp} disabled={!canManage} />
          These people agreed to WhatsApp messages
          <span className="text-muted-foreground">
            — recorded now; sending broadcasts to the database is not switched on yet, and will only ever use lists with this ticked
          </span>
        </label>
      </div>

      {canManage && (
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={pending} size="sm">
            {pending ? "Saving…" : values.id ? "Save" : "Create the list"}
          </Button>
          {values.id && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={archiving}
              onClick={() => {
                if (!window.confirm("Archive this list? Its people stay in the database; the list just stops being offered.")) return;
                startArchive(async () => {
                  await archiveList(values.id as string);
                  router.refresh();
                });
              }}
            >
              Archive
            </Button>
          )}
          <FormMessage error={state.error} success={state.success} />
        </div>
      )}
    </form>
  );
}
