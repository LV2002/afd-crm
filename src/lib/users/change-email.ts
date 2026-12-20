import { z } from "zod";

/**
 * Changing the address somebody signs in with.
 *
 * The login email lives in two places that must agree: Supabase Auth
 * (`auth.users.email`, what the sign-in form checks) and the CRM's own
 * `profiles.email` (what screens show and notifications use). Changing only
 * one leaves the person unable to sign in, or an account that says one thing
 * and does another, so this does both and undoes the first if the second
 * fails.
 *
 * Pure: the two writes are handed in, so the order, the refusals and the
 * rollback can be tested without a Supabase.
 */

export interface ChangeEmailDeps {
  /** Sets the sign-in address in Supabase Auth. `taken` is true when somebody else already uses it. */
  updateAuth(userId: string, email: string): Promise<{ error: string | null; taken?: boolean }>;
  /** Sets `profiles.email`. Must report `rows: 0` (not success) when nothing was updated, which is what RLS does silently. */
  updateProfile(userId: string, email: string): Promise<{ error: string | null; rows: number }>;
}

export type ChangeEmailResult =
  | { ok: true; email: string }
  | {
      ok: false;
      error: string;
      /** The Auth address and the profile address now differ and could not be put back. Needs a person. */
      inconsistent?: boolean;
    };

const emailSchema = z.string().trim().toLowerCase().email();

/** Addresses compare case-insensitively: Ann@x.com and ann@x.com are one mailbox. */
export function normaliseEmail(raw: string): string | null {
  const parsed = emailSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function changeLoginEmail(
  deps: ChangeEmailDeps,
  input: { userId: string; currentEmail: string; newEmail: string },
): Promise<ChangeEmailResult> {
  const email = normaliseEmail(input.newEmail);
  if (!email) return { ok: false, error: "Enter a valid email address." };
  if (email === input.currentEmail.trim().toLowerCase()) {
    return { ok: false, error: "That is already their login email." };
  }

  const auth = await deps.updateAuth(input.userId, email);
  if (auth.error) {
    return {
      ok: false,
      error: auth.taken ? "Another account already uses that email address." : auth.error,
    };
  }

  const profile = await deps.updateProfile(input.userId, email);
  if (profile.error || profile.rows !== 1) {
    // Put the sign-in address back, so the account is exactly as it was.
    const undo = await deps.updateAuth(input.userId, input.currentEmail.trim());
    const why = profile.error ?? "You don't have access to change that person's record.";
    if (undo.error) {
      return {
        ok: false,
        inconsistent: true,
        error: `${why} The sign-in address was changed and could not be put back (${undo.error}). Their login is now ${email} while the CRM still shows ${input.currentEmail}; fix it in Supabase.`,
      };
    }
    return { ok: false, error: `${why} Nothing was changed.` };
  }

  return { ok: true, email };
}
