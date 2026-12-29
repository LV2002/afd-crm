import Link from "next/link";

import { activeFilterCount, filterQuery, PRESETS, type InsightsFilter } from "@/lib/finance/insights-filter";
import type { FilterOptions } from "@/lib/finance/insights-query";
import { METHOD_LABEL, SOURCE_LABEL } from "@/lib/finance/insights-math";
import { cn } from "@/lib/utils";

/**
 * Every way the period can be cut. A plain GET form (no script), so a view is
 * just an address: bookmark it, send it, come back to it next month.
 */

function CheckGroup({
  name,
  legend,
  options,
  selected,
}: {
  name: string;
  legend: string;
  options: Array<{ value: string; label: string }>;
  selected: string[];
}) {
  if (options.length === 0) return null;
  return (
    <fieldset className="flex min-w-48 flex-col gap-1.5">
      <legend className="mb-1 text-xs font-medium text-muted-foreground">{legend}</legend>
      <div className="flex max-h-40 flex-col gap-1 overflow-auto pr-2">
        {options.map((o) => (
          <label key={o.value} className="flex items-center gap-2 text-sm">
            <input type="checkbox" name={name} value={o.value} defaultChecked={selected.includes(o.value)} />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

const select = "h-9 rounded-md border bg-background px-2 text-sm";

export function InsightsFilters({ filter, options }: { filter: InsightsFilter; options: FilterOptions }) {
  const active = activeFilterCount(filter);
  return (
    <form method="get" className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick ranges">
        {PRESETS.map((p) => (
          <Link
            key={p.id}
            href={`/finance/insights${filterQuery(filter, { preset: p.id, from: null, to: null })}`}
            className={cn(
              "rounded-full border px-3 py-1 text-xs hover:bg-accent/50",
              filter.preset === p.id && "border-foreground bg-accent font-medium",
            )}
          >
            {p.label}
          </Link>
        ))}
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          From
          <input type="date" name="from" defaultValue={filter.from} className={cn(select, "text-foreground")} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          To
          <input type="date" name="to" defaultValue={filter.to} className={cn(select, "text-foreground")} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Count each entry on
          <select name="basis" defaultValue={filter.basis} className={cn(select, "text-foreground")}>
            <option value="cash">The day the money moved</option>
            <option value="period">The month it is for</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Chart by
          <select name="grain" defaultValue={filter.granularity} className={cn(select, "text-foreground")}>
            <option value="auto">Automatic</option>
            <option value="day">Day</option>
            <option value="week">Week</option>
            <option value="month">Month</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Compare with
          <select name="compare" defaultValue={filter.compare} className={cn(select, "text-foreground")}>
            <option value="previous">The period before</option>
            <option value="year">The same dates last year</option>
            <option value="none">Nothing</option>
          </select>
        </label>
      </div>

      <details open={active > 0} className="rounded-md border p-3">
        <summary className="cursor-pointer text-sm font-medium">
          More filters{active > 0 ? ` — ${active} on` : ""}
          <span className="ml-2 text-xs font-normal text-muted-foreground">
            centre, account, category, kind, course, how it was entered, how it was paid, words, amount
          </span>
        </summary>
        <div className="mt-3 flex flex-wrap gap-x-8 gap-y-4">
          <CheckGroup name="center" legend="Centre" options={options.centers.map((c) => ({ value: c.id, label: c.name }))} selected={filter.centerIds} />
          <CheckGroup name="account" legend="Account" options={options.accounts.map((a) => ({ value: a.id, label: a.name }))} selected={filter.accountIds} />
          <CheckGroup
            name="kind"
            legend="Kind"
            options={[
              { value: "fee", label: "Student fees" },
              { value: "other_income", label: "Other income" },
              { value: "expense", label: "Expense" },
            ]}
            selected={filter.kinds}
          />
          <CheckGroup name="category" legend="Category" options={options.categories.map((c) => ({ value: c, label: c }))} selected={filter.categories} />
          <CheckGroup name="course" legend="Course (fees)" options={options.courses.map((c) => ({ value: c, label: c }))} selected={filter.courses} />
          <CheckGroup name="source" legend="How it was entered" options={options.sources.map((v) => ({ value: v, label: SOURCE_LABEL[v] ?? v }))} selected={filter.sources} />
          <CheckGroup name="method" legend="How a fee was paid" options={options.methods.map((v) => ({ value: v, label: METHOD_LABEL[v] ?? v }))} selected={filter.methods} />
        </div>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Words in the description, reference or student&apos;s name
            <input name="q" defaultValue={filter.q} placeholder="e.g. razorpay, Anju, rent" className={cn(select, "w-72 px-3 text-foreground")} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Amount from (₹)
            <input name="min" inputMode="decimal" defaultValue={filter.minPaise !== null ? String(filter.minPaise / 100) : ""} className={cn(select, "w-28 text-foreground")} />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            to (₹)
            <input name="max" inputMode="decimal" defaultValue={filter.maxPaise !== null ? String(filter.maxPaise / 100) : ""} className={cn(select, "w-28 text-foreground")} />
          </label>
        </div>
      </details>

      <div className="flex items-center gap-3">
        <button type="submit" className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground">
          Apply
        </button>
        <Link href="/finance/insights" className="text-sm underline">
          Reset
        </Link>
      </div>
    </form>
  );
}
