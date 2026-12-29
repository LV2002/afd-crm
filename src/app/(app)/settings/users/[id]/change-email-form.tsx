"use client";

import { AtSign } from "lucide-react";
import { useActionState } from "react";

import { FormMessage } from "@/components/layout/form-message";
import { ConfirmSubmit } from "@/components/ui/confirm-submit";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { changeUserEmail, type UserFormState } from "../actions";

const initialState: UserFormState = {};

/**
 * Changing the address somebody signs in with.
 *
 * Behind a confirmation because the old address stops working the moment it
 * succeeds, and nobody is emailed: if the admin does not tell the person, they
 * are locked out of an address they still read. Held by the same permission as
 * a password reset, for the same reason (control of the address is control of
 * the account).
 */
export function ChangeEmailForm({ userId, fullName, email }: { userId: string; fullName: string; email: string }) {
  const [state, action, pending] = useActionState(changeUserEmail.bind(null, userId), initialState);

  return (
    <form action={action} className="flex max-w-md flex-col gap-4 rounded-lg border p-4">
      <div>
        <h2 className="text-sm font-semibold">Change login email</h2>
        <p className="text-sm text-muted-foreground">
          Currently <span className="font-medium text-foreground">{email}</span>. The CRM does not email anyone about this, so tell{" "}
          {fullName.split(" ")[0]} yourself.
        </p>
      </div>

      <Field label="New login email" htmlFor="new-email" required>
        <Input id="new-email" name="email" type="email" autoComplete="off" required />
      </Field>

      <div className="flex items-center gap-3">
        <ConfirmSubmit
          label="Change email"
          icon={<AtSign className="size-4" />}
          title={`Change ${fullName}'s login email?`}
          body="They must sign in with the new address from now on. The old one stops working immediately, but anyone already signed in stays signed in until their session ends. This is recorded in the audit log."
          confirmLabel="Change it"
          variant="destructive"
          pending={pending}
          pendingLabel="Changing…"
        />
        <FormMessage error={state.error} success={state.success} />
      </div>
    </form>
  );
}
