"use client";

import { useRouter } from "next/navigation";

import { Combobox, type ComboboxOption } from "@/components/ui/combobox";

/**
 * Choose one database from a dropdown you can type into, instead of a wall of
 * buttons — with twenty lists (and a pair more for every batch) the buttons
 * pushed the contacts off the screen.
 *
 * Choosing navigates, so the choice is in the address and survives a refresh
 * or a shared link. `params` are the other filters (search text, status, page
 * size) to carry along; the page number is dropped, because page 3 of one list
 * is not page 3 of another.
 */
export function ListPicker({
  options,
  current,
  basePath,
  params = {},
  allLabel,
  placeholder = "Choose a database",
  paramName = "list",
}: {
  options: ComboboxOption[];
  current: string;
  basePath: string;
  params?: Record<string, string | number | undefined>;
  /** The "no filter" entry, e.g. "Everyone". Leave out when one must be chosen. */
  allLabel?: string;
  placeholder?: string;
  paramName?: string;
}) {
  const router = useRouter();
  const all: ComboboxOption[] = allLabel ? [{ value: "", label: allLabel }, ...options] : options;

  return (
    <Combobox
      options={all}
      value={current}
      placeholder={placeholder}
      searchPlaceholder="Type a database name…"
      className="w-80 max-w-full"
      aria-describedby={undefined}
      onChange={(value) => {
        const qs = new URLSearchParams();
        for (const [key, v] of Object.entries(params)) if (v !== undefined && v !== "" && key !== "page") qs.set(key, String(v));
        if (value) qs.set(paramName, value);
        const query = qs.toString();
        router.push(query ? `${basePath}?${query}` : basePath);
      }}
    />
  );
}
