import { describe, expect, it } from "vitest";

import { getLedgerEntries } from "../src/lib/finance/get-finance";

/** A stand-in for the Supabase query builder that records every filter applied, and answers one empty page. */
function recorder() {
  const calls: Array<[string, ...unknown[]]> = [];
  const q: unknown = new Proxy(
    {},
    {
      get: (_t, name: string) => {
        if (name === "then") return undefined;
        if (name === "returns") return () => Promise.resolve({ data: [], error: null });
        return (...args: unknown[]) => {
          calls.push([name, ...args]);
          return q;
        };
      },
    },
  );
  return { client: { from: () => q } as never, calls };
}

describe("reading a category's entries", () => {
  it("asks only for that category, and for the dates, when given", async () => {
    const { client, calls } = recorder();
    await getLedgerEntries(client, { category: "Late Fee / Penalty Collected", from: "2026-04-01", to: "2026-12-31" });
    expect(calls).toContainEqual(["eq", "category", "Late Fee / Penalty Collected"]);
    expect(calls).toContainEqual(["gte", "occurred_on", "2026-04-01"]);
    expect(calls).toContainEqual(["lte", "occurred_on", "2026-12-31"]);
  });
  it("does not filter by category when none is given", async () => {
    const { client, calls } = recorder();
    await getLedgerEntries(client, {});
    expect(calls.some(([name, col]) => name === "eq" && col === "category")).toBe(false);
  });
});
