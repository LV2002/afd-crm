/**
 * What the Finance Insights page is asked to show, read from the address bar.
 *
 * Everything is in the URL so a view can be bookmarked, sent to somebody, or
 * reopened next month. Pure, so every rule here (presets, the comparison
 * period, which grain a chart uses) is testable without a database.
 *
 * Dates are `YYYY-MM-DD` strings throughout and are only ever compared or
 * stepped in UTC, so a server in any time zone gives the same answer.
 */

export type Basis = "cash" | "period";
export type Granularity = "day" | "week" | "month";
export type Compare = "previous" | "year" | "none";

export const PRESETS = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "last7", label: "Last 7 days" },
  { id: "last30", label: "Last 30 days" },
  { id: "last90", label: "Last 90 days" },
  { id: "month", label: "This month" },
  { id: "lastmonth", label: "Last month" },
  { id: "quarter", label: "This quarter" },
  { id: "fy", label: "This financial year" },
  { id: "lastfy", label: "Last financial year" },
  { id: "all", label: "All time" },
] as const;
export type PresetId = (typeof PRESETS)[number]["id"];

export interface InsightsFilter {
  from: string;
  to: string;
  /** Which preset the range came from, when it did, so the right button can look pressed. */
  preset: PresetId | null;
  /** "cash": the day the money moved. "period": the month the entry says it is FOR. */
  basis: Basis;
  granularity: Granularity | "auto";
  compare: Compare;
  centerIds: string[];
  accountIds: string[];
  categories: string[];
  kinds: Array<"fee" | "other_income" | "expense">;
  courses: string[];
  sources: string[];
  methods: string[];
  /** Words in the description, reference or student's name. */
  q: string;
  /** Absolute rupee amounts, in paise. */
  minPaise: number | null;
  maxPaise: number | null;
}

type Params = Record<string, string | string[] | undefined>;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(v: string): boolean {
  if (!ISO.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const utc = (iso: string) => new Date(`${iso}T00:00:00Z`);
const fmt = (d: Date) => d.toISOString().slice(0, 10);

export function addDays(iso: string, n: number): string {
  const d = utc(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return fmt(d);
}
export function addMonths(iso: string, n: number): string {
  const d = utc(iso);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fmt(d);
}
export function daysInclusive(from: string, to: string): number {
  return Math.round((utc(to).getTime() - utc(from).getTime()) / 86_400_000) + 1;
}
export function monthStart(iso: string): string {
  return `${iso.slice(0, 7)}-01`;
}
export function monthEnd(iso: string): string {
  const d = utc(iso);
  return fmt(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
}
const isWholeMonths = (from: string, to: string) => from.endsWith("-01") && to === monthEnd(to);

/** First day of the financial year containing `iso`, for a year that starts in `startMonth` (4 = April). */
export function fiscalYearStart(iso: string, startMonth: number): string {
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const startYear = m >= startMonth ? y : y - 1;
  return `${startYear}-${String(startMonth).padStart(2, "0")}-01`;
}

export function presetRange(id: PresetId, today: string, fyStartMonth: number): { from: string; to: string } {
  switch (id) {
    case "today":
      return { from: today, to: today };
    case "yesterday": {
      const y = addDays(today, -1);
      return { from: y, to: y };
    }
    case "last7":
      return { from: addDays(today, -6), to: today };
    case "last30":
      return { from: addDays(today, -29), to: today };
    case "last90":
      return { from: addDays(today, -89), to: today };
    case "month":
      return { from: monthStart(today), to: today };
    case "lastmonth": {
      const first = addMonths(monthStart(today), -1);
      return { from: first, to: monthEnd(first) };
    }
    case "quarter": {
      const m = Number(today.slice(5, 7));
      const qStart = Math.floor((m - 1) / 3) * 3 + 1;
      return { from: `${today.slice(0, 4)}-${String(qStart).padStart(2, "0")}-01`, to: today };
    }
    case "fy":
      return { from: fiscalYearStart(today, fyStartMonth), to: today };
    case "lastfy": {
      const start = addMonths(fiscalYearStart(today, fyStartMonth), -12);
      return { from: start, to: addDays(addMonths(start, 12), -1) };
    }
    case "all":
      return { from: "2000-01-01", to: today };
  }
}

const one = (p: Params, k: string): string => {
  const v = p[k];
  return (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
};
const many = (p: Params, k: string): string[] => {
  const v = p[k];
  const list = Array.isArray(v) ? v : v === undefined ? [] : [v];
  return [...new Set(list.map((x) => x.trim()).filter(Boolean))];
};
const rupeesToPaise = (raw: string): number | null => {
  const n = Number(raw.replace(/,/g, ""));
  return raw && Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};

export function parseInsightsFilter(params: Params, today: string, fyStartMonth: number): InsightsFilter {
  const presetParam = one(params, "preset");
  const preset = PRESETS.find((p) => p.id === presetParam)?.id ?? null;
  let from = one(params, "from");
  let to = one(params, "to");
  let usedPreset: PresetId | null = null;

  if (isIsoDate(from) && isIsoDate(to)) {
    if (from > to) [from, to] = [to, from];
  } else {
    usedPreset = preset ?? "month";
    ({ from, to } = presetRange(usedPreset, today, fyStartMonth));
  }

  const basis: Basis = one(params, "basis") === "period" ? "period" : "cash";
  const g = one(params, "grain");
  const c = one(params, "compare");
  const kinds = many(params, "kind").filter((k): k is "fee" | "other_income" | "expense" => k === "fee" || k === "other_income" || k === "expense");

  return {
    from,
    to,
    preset: usedPreset,
    basis,
    granularity: g === "day" || g === "week" || g === "month" ? g : "auto",
    compare: c === "year" || c === "none" ? c : "previous",
    centerIds: many(params, "center"),
    accountIds: many(params, "account"),
    categories: many(params, "category"),
    kinds,
    courses: many(params, "course"),
    sources: many(params, "source"),
    methods: many(params, "method"),
    q: one(params, "q").slice(0, 100),
    minPaise: rupeesToPaise(one(params, "min")),
    maxPaise: rupeesToPaise(one(params, "max")),
  };
}

/** The grain a chart uses when nobody chose: days for a month or less, weeks to about half a year, then months. */
export function resolveGranularity(filter: Pick<InsightsFilter, "from" | "to" | "basis" | "granularity">): Granularity {
  // An entry that says which month it is FOR has no day to place it on.
  if (filter.basis === "period") return "month";
  if (filter.granularity !== "auto") return filter.granularity;
  const days = daysInclusive(filter.from, filter.to);
  return days <= 45 ? "day" : days <= 190 ? "week" : "month";
}

/**
 * The period to compare with. A run of whole months is compared with the same
 * number of months just before it (so March compares with February, not with
 * "the 31 days before"); anything else with the same number of days before.
 */
export function comparisonRange(filter: Pick<InsightsFilter, "from" | "to" | "compare">): { from: string; to: string } | null {
  if (filter.compare === "none") return null;
  if (filter.compare === "year") return { from: addMonths(filter.from, -12), to: addMonths(filter.to, -12) };
  if (isWholeMonths(filter.from, filter.to)) {
    const months = (Number(filter.to.slice(0, 4)) - Number(filter.from.slice(0, 4))) * 12 + Number(filter.to.slice(5, 7)) - Number(filter.from.slice(5, 7)) + 1;
    const from = addMonths(filter.from, -months);
    return { from, to: monthEnd(addMonths(filter.from, -1)) };
  }
  const len = daysInclusive(filter.from, filter.to);
  return { from: addDays(filter.from, -len), to: addDays(filter.from, -1) };
}

const LIST_KEYS = [
  ["center", "centerIds"],
  ["account", "accountIds"],
  ["category", "categories"],
  ["kind", "kinds"],
  ["course", "courses"],
  ["source", "sources"],
  ["method", "methods"],
] as const;

/** The query string for a filter, with some parts changed: how presets, tabs and "clear" build their links. */
export function filterQuery(filter: InsightsFilter, change: Record<string, string | null> = {}): string {
  const p = new URLSearchParams();
  const put = (k: string, v: string | null | undefined) => {
    if (v) p.set(k, v);
  };
  if (filter.preset) put("preset", filter.preset);
  else {
    put("from", filter.from);
    put("to", filter.to);
  }
  if (filter.basis !== "cash") put("basis", filter.basis);
  if (filter.granularity !== "auto") put("grain", filter.granularity);
  if (filter.compare !== "previous") put("compare", filter.compare);
  for (const [param, key] of LIST_KEYS) for (const v of filter[key]) p.append(param, v);
  put("q", filter.q);
  if (filter.minPaise !== null) put("min", String(filter.minPaise / 100));
  if (filter.maxPaise !== null) put("max", String(filter.maxPaise / 100));
  for (const [k, v] of Object.entries(change)) {
    if (v === null) p.delete(k);
    else p.set(k, v);
  }
  const qs = p.toString();
  return qs ? `?${qs}` : "";
}

/** How many filters beyond the date range are switched on, for the "More filters" label. */
export function activeFilterCount(filter: InsightsFilter): number {
  return (
    LIST_KEYS.reduce((n, [, key]) => n + (filter[key].length > 0 ? 1 : 0), 0) +
    (filter.q ? 1 : 0) +
    (filter.minPaise !== null ? 1 : 0) +
    (filter.maxPaise !== null ? 1 : 0)
  );
}
