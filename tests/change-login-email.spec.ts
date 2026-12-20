import { describe, expect, it } from "vitest";

import { changeLoginEmail, normaliseEmail, type ChangeEmailDeps } from "../src/lib/users/change-email";

/** Records what was written to each place, and lets a test make either write fail. */
function fakes(over: Partial<{ auth: { error: string | null; taken?: boolean }[]; profile: { error: string | null; rows: number } }> = {}) {
  const calls: string[] = [];
  const authAnswers = [...(over.auth ?? [])];
  const deps: ChangeEmailDeps = {
    updateAuth: async (_id, email) => {
      calls.push(`auth:${email}`);
      return authAnswers.shift() ?? { error: null };
    },
    updateProfile: async (_id, email) => {
      calls.push(`profile:${email}`);
      return over.profile ?? { error: null, rows: 1 };
    },
  };
  return { deps, calls };
}
const input = { userId: "u1", currentEmail: "old@afdindia.com", newEmail: "new@afdindia.com" };

describe("tidying an address", () => {
  it("lowercases and trims, and refuses what is not an address", () => {
    expect(normaliseEmail("  Ann.Joseph@AFDIndia.COM ")).toBe("ann.joseph@afdindia.com");
    expect(normaliseEmail("not an email")).toBeNull();
    expect(normaliseEmail("")).toBeNull();
    expect(normaliseEmail("a@b")).toBeNull();
  });
});

describe("changing a login email", () => {
  it("sets the sign-in address first and then the profile, both to the tidied address", async () => {
    const { deps, calls } = fakes();
    const r = await changeLoginEmail(deps, { ...input, newEmail: "  NEW@afdindia.com " });
    expect(r).toEqual({ ok: true, email: "new@afdindia.com" });
    expect(calls).toEqual(["auth:new@afdindia.com", "profile:new@afdindia.com"]);
  });

  it("refuses a bad address, or the same one in a different case, without touching anything", async () => {
    for (const newEmail of ["nope", "OLD@afdindia.com", " old@afdindia.com "]) {
      const { deps, calls } = fakes();
      const r = await changeLoginEmail(deps, { ...input, newEmail });
      expect(r.ok).toBe(false);
      expect(calls).toEqual([]);
    }
  });

  it("says plainly when another account already uses the address, and leaves the profile alone", async () => {
    const { deps, calls } = fakes({ auth: [{ error: "A user with this email address has already been registered", taken: true }] });
    const r = await changeLoginEmail(deps, input);
    expect(r).toEqual({ ok: false, error: "Another account already uses that email address." });
    expect(calls).toEqual(["auth:new@afdindia.com"]);
  });

  it("passes on any other sign-in error as it is", async () => {
    const { deps } = fakes({ auth: [{ error: "Email rate limit exceeded" }] });
    expect(await changeLoginEmail(deps, input)).toEqual({ ok: false, error: "Email rate limit exceeded" });
  });

  it("puts the sign-in address back when the profile cannot be updated", async () => {
    const { deps, calls } = fakes({ profile: { error: "boom", rows: 0 } });
    const r = await changeLoginEmail(deps, input);
    expect(r).toEqual({ ok: false, error: "boom Nothing was changed." });
    expect(calls).toEqual(["auth:new@afdindia.com", "profile:new@afdindia.com", "auth:old@afdindia.com"]);
  });

  it("treats zero rows updated as a failure, which is how row-level security says no", async () => {
    const { deps, calls } = fakes({ profile: { error: null, rows: 0 } });
    const r = await changeLoginEmail(deps, input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/access.*Nothing was changed/);
    expect(calls.at(-1)).toBe("auth:old@afdindia.com");
  });

  it("flags the account as inconsistent, naming both addresses, when the undo also fails", async () => {
    const { deps } = fakes({ auth: [{ error: null }, { error: "network down" }], profile: { error: null, rows: 0 } });
    const r = await changeLoginEmail(deps, input);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.inconsistent).toBe(true);
      expect(r.error).toContain("new@afdindia.com");
      expect(r.error).toContain("old@afdindia.com");
    }
  });
});
