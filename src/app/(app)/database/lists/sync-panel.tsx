"use client";

import { RefreshCw } from "lucide-react";
import { useActionState } from "react";

import { FormMessage } from "@/components/layout/form-message";
import { Button } from "@/components/ui/button";

import { syncProfileDatabases, type DatabaseFormState } from "../actions";

/** What the profile forms put into the databases, and a button to do it now instead of at the next hourly check. */
export function ProfileSyncPanel({ artTeachersList, canManage }: { artTeachersList: string | null; canManage: boolean }) {
  const [state, action, pending] = useActionState(
    async () => syncProfileDatabases(),
    {} as DatabaseFormState,
  );
  return (
    <section className="flex flex-col gap-2 rounded-lg border p-4 text-sm">
      <h2 className="font-medium">Filled in from student profile forms</h2>
      <ul className="list-inside list-disc text-muted-foreground">
        <li>
          <strong className="text-foreground">Students · batch</strong> and <strong className="text-foreground">Parents · batch</strong>:
          one pair for every batch, made automatically. Only students who are active in that batch; they come off when
          the student leaves.
        </li>
        <li>
          <strong className="text-foreground">Art teachers</strong>:{" "}
          {artTeachersList ? (
            <>
              added to <strong className="text-foreground">{artTeachersList}</strong> from every form.
            </>
          ) : (
            <>no list chosen yet. Open your art teachers list below and tick &ldquo;This is the art teachers list&rdquo;.</>
          )}
        </li>
      </ul>
      <p className="text-xs text-muted-foreground">
        Checked automatically every hour and whenever a form is submitted. Parents and art teachers need a phone number on the
        form to be added.
      </p>
      {canManage && (
        <form action={action} className="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" variant="outline" disabled={pending}>
            <RefreshCw className="size-4" />
            {pending ? "Working…" : "Fill the databases now"}
          </Button>
          <FormMessage error={state.error} success={state.success} />
        </form>
      )}
    </section>
  );
}
