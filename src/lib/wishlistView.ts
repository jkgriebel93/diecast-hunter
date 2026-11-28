// Search, value filters and sorting for the Wishlist screen.
//
// The same results bar Registry search has (`lib/registryResults.ts`), with
// one difference that shapes everything here: a wishlist already has an
// ordering of its own. The stack rank is the user's manual priority order,
// persisted by `reorderWishlist`, so a sort on this screen is only ever a
// *view* — it never rewrites the rank, and the `#n` on a card stays the
// entry's rank in the whole list no matter what is narrowing or reordering
// what's on screen.
//
// Split out of Wishlist.tsx so the pure half is unit-testable.

import type { FormOptionRow, WishlistEntry } from "@/lib/tauri";
import { inRange, parseDollars } from "@/lib/registryResults";
import { sortLabel } from "@/lib/sortOptions";
import {
  EMPTY_YEAR_RANGE,
  describeRange,
  inYearRange,
  isEmptyRange,
  type YearRange,
} from "@/lib/yearRange";
import type { FilterSummary } from "@/lib/filterPanel";

/** `rank` is the no-axis mode (DCH-35 exemption, like Registry's
 *  `registry`): the order the user dragged the list into. Every other value
 *  is the one Registry search uses for the same ordering. */
export type WishlistSortMode =
  | "rank"
  | "driver-asc"
  | "year-desc"
  | "year-asc"
  | "retail-value-desc"
  | "retail-value-asc"
  | "production-qty-asc"
  | "production-qty-desc";

export const DEFAULT_WISHLIST_SORT: WishlistSortMode = "rank";

/** The dropdown, in display order. Same fields, directions and labels as
 *  Registry search's, with the list's own ordering first where Registry has
 *  "Registry order". */
export const WISHLIST_SORT_OPTIONS: {
  value: WishlistSortMode;
  label: string;
}[] = [
  { value: "rank", label: "Stack rank" },
  { value: "driver-asc", label: sortLabel("Driver", "alpha", "asc") },
  { value: "year-desc", label: sortLabel("Year", "chronological", "desc") },
  { value: "year-asc", label: sortLabel("Year", "chronological", "asc") },
  {
    value: "retail-value-desc",
    label: sortLabel("Retail value", "numeric", "desc"),
  },
  {
    value: "retail-value-asc",
    label: sortLabel("Retail value", "numeric", "asc"),
  },
  {
    value: "production-qty-asc",
    label: sortLabel("Production qty", "numeric", "asc"),
  },
  {
    value: "production-qty-desc",
    label: sortLabel("Production qty", "numeric", "desc"),
  },
];

export function wishlistSortLabel(mode: WishlistSortMode): string {
  return WISHLIST_SORT_OPTIONS.find((o) => o.value === mode)?.label ?? mode;
}

/** An entry with its stack rank attached. The rank is taken from the full
 *  list before anything filters or sorts it, because the number on a card is
 *  its priority in the list — not its position in whatever is on screen. */
export interface RankedWishlistEntry {
  entry: WishlistEntry;
  /** 1-based; entries arrive from the backend already in rank order. */
  rank: number;
}

export function rankWishlistEntries(
  entries: WishlistEntry[],
): RankedWishlistEntry[] {
  return entries.map((entry, i) => ({ entry, rank: i + 1 }));
}

/** The pickers Registry search has, for the fields a wishlist entry carries.
 *  Registry also offers Finish, Autographed and Raced; an entry stores none
 *  of those, so there is nothing here to filter them on. */
export const WISHLIST_FACETS = [
  { key: "drivers", label: "Driver", field: "driver_name" },
  { key: "years", label: "Year", field: "year" },
  { key: "oems", label: "OEM", field: "oem" },
  { key: "scales", label: "Scale", field: "scale" },
  { key: "brands", label: "Brand", field: "brand" },
  { key: "makes", label: "Make", field: "make" },
] as const;

export type WishlistFacetKey = (typeof WISHLIST_FACETS)[number]["key"];

/** Picked values per facet. A value is the text the card shows (the year as
 *  a string) — a wishlist has no option GUIDs to key on, and doesn't need
 *  them: nothing here is sent to diecastregistry.com. */
export type WishlistFacetSelection = Record<WishlistFacetKey, string[]>;

export const EMPTY_WISHLIST_FACETS: WishlistFacetSelection = {
  drivers: [],
  years: [],
  oems: [],
  scales: [],
  brands: [],
  makes: [],
};

function facetValue(
  entry: WishlistEntry,
  field: (typeof WISHLIST_FACETS)[number]["field"],
): string | null {
  const v = entry[field];
  if (v === null || v === "") return null;
  return String(v);
}

/** The choices each picker offers: the distinct values on *this* list, not
 *  the registry's whole catalog. Registry search needs all ~2,900 drivers
 *  because it is asking what exists; a wishlist of forty cars only needs the
 *  dozen drivers on it, and an option that matches nothing is noise.
 *
 *  Years run newest-first, as every year dropdown in the app does;
 *  everything else is alphabetical. */
export function wishlistFacetOptions(
  entries: WishlistEntry[],
): Record<WishlistFacetKey, FormOptionRow[]> {
  const out = {} as Record<WishlistFacetKey, FormOptionRow[]>;
  for (const { key, field } of WISHLIST_FACETS) {
    const values = new Set<string>();
    for (const e of entries) {
      const v = facetValue(e, field);
      if (v !== null) values.add(v);
    }
    const sorted = [...values].sort((a, b) =>
      key === "years" ? Number(b) - Number(a) : a.localeCompare(b),
    );
    out[key] = sorted.map((v) => ({
      value: v,
      display: v,
      normalized: v.toLowerCase(),
    }));
  }
  return out;
}

/** The narrowing inputs exactly as typed — dollar parsing happens in
 *  `filterWishlist`, as it does for Registry's results. */
export interface WishlistFilterInputs {
  /** Free text across driver/scheme/oem/brand/scale/make/year/notes. */
  q: string;
  retailMin: string;
  retailMax: string;
  wholesaleMin: string;
  wholesaleMax: string;
  facets: WishlistFacetSelection;
  /** Additive to `facets.years`, as on Registry search: discrete years and
   *  a span answer different questions, so "1998–2003 and also 2010" is
   *  expressible. */
  yearRange: YearRange;
}

export const EMPTY_WISHLIST_FILTERS: WishlistFilterInputs = {
  q: "",
  retailMin: "",
  retailMax: "",
  wholesaleMin: "",
  wholesaleMax: "",
  facets: EMPTY_WISHLIST_FACETS,
  yearRange: EMPTY_YEAR_RANGE,
};

function facetsActive(inputs: WishlistFilterInputs): boolean {
  return (
    WISHLIST_FACETS.some(({ key }) => inputs.facets[key].length > 0) ||
    !isEmptyRange(inputs.yearRange)
  );
}

/** Picks within one facet are alternatives ("Earnhardt or Gordon"); the
 *  facets themselves all have to hold ("…in 1:24"). An entry with no value
 *  for a facet that has picks is excluded — it can't be one of them. */
function matchesFacets(
  entry: WishlistEntry,
  inputs: WishlistFilterInputs,
): boolean {
  for (const { key, field } of WISHLIST_FACETS) {
    const picked = inputs.facets[key];
    if (key === "years") {
      const ranged = !isEmptyRange(inputs.yearRange);
      if (picked.length === 0 && !ranged) continue;
      const inPicks =
        entry.year !== null && picked.includes(String(entry.year));
      const inSpan = ranged && inYearRange(entry.year, inputs.yearRange);
      if (!inPicks && !inSpan) return false;
      continue;
    }
    if (picked.length === 0) continue;
    const v = facetValue(entry, field);
    if (v === null || !picked.includes(v)) return false;
  }
  return true;
}

/** True when anything is narrowing the list. The sort is deliberately not
 *  an input: an ordering is not a filter (DCH-35), and counting it would
 *  leave **Clear filters** on screen for a list that is showing everything. */
export function wishlistFiltersActive(inputs: WishlistFilterInputs): boolean {
  return (
    inputs.q.trim() !== "" ||
    inputs.retailMin !== "" ||
    inputs.retailMax !== "" ||
    inputs.wholesaleMin !== "" ||
    inputs.wholesaleMax !== "" ||
    facetsActive(inputs)
  );
}

/** Collapse key for the part of the filter card that folds away — the
 *  pickers and the value bounds. One key for the screen, not one per list:
 *  like the filters themselves, the card's shape belongs to the screen and
 *  carries across a list switch. */
export const WISHLIST_FILTERS_KEY = "filters:wishlist";

/** What the collapsed section says when nothing in it is set. Not "Any",
 *  which `filterPanel.ts` uses for a single untouched control: this header
 *  stands in for eight of them, and "any" of what isn't answerable. */
export const NO_WISHLIST_FILTERS_SUMMARY = "None set";

/** A typed dollar bound as the summary shows it. The text is echoed as
 *  typed (less a leading `$`) rather than parsed and reformatted, so the
 *  header and the input can never disagree about what was entered. */
function dollarText(s: string): string {
  const t = s.trim();
  return t.startsWith("$") ? t : `$${t}`;
}

function valueBoundSummary(
  label: string,
  min: string,
  max: string,
): string | null {
  // Untrimmed, as `wishlistFiltersActive` tests them.
  const hasMin = min !== "";
  const hasMax = max !== "";
  if (hasMin && hasMax) return `${label} ${dollarText(min)}–${dollarText(max)}`;
  if (hasMin) return `${label} ${dollarText(min)} or more`;
  if (hasMax) return `${label} up to ${dollarText(max)}`;
  return null;
}

/**
 * What the foldable half of the filter card is doing, for its header.
 *
 * Collapsing the pickers is only honest if the header then carries what
 * they are set to — the same contract Saved Listings' sidebar sections
 * hold (DCH-47). So every control in the section that is narrowing the
 * list is named here, in the order it appears on screen. The search box is
 * deliberately absent: it stays visible above the fold, and repeating it
 * would make the header claim something is hidden that isn't.
 *
 * One pick is named, because the name is the whole answer; past one, a
 * count ("Driver: 3 selected") says more in less room than a clipped list.
 * Year can carry both picks and a span, which are additive, so it lists
 * both.
 *
 * `active` follows `wishlistFiltersActive` control for control — a typed
 * bound counts even when it doesn't parse — so the header's accent and the
 * Clear filters control can't disagree.
 */
export function wishlistPanelSummary(
  inputs: WishlistFilterInputs,
): FilterSummary {
  const parts: string[] = [];
  for (const { key, label } of WISHLIST_FACETS) {
    const picked = inputs.facets[key];
    const bits: string[] = [];
    if (picked.length === 1) bits.push(picked[0]);
    else if (picked.length > 1) bits.push(`${picked.length} selected`);
    if (key === "years") {
      const span = describeRange(inputs.yearRange);
      if (span !== null) bits.push(span);
    }
    if (bits.length > 0) parts.push(`${label}: ${bits.join(", ")}`);
  }
  for (const bound of [
    valueBoundSummary("Retail", inputs.retailMin, inputs.retailMax),
    valueBoundSummary("Wholesale", inputs.wholesaleMin, inputs.wholesaleMax),
  ]) {
    if (bound !== null) parts.push(bound);
  }
  return parts.length > 0
    ? { text: parts.join(" · "), active: true }
    : { text: NO_WISHLIST_FILTERS_SUMMARY, active: false };
}

/** Narrow the list. Returns the input array untouched when nothing is
 *  narrowing, so memo consumers keep referential equality. */
export function filterWishlist(
  ranked: RankedWishlistEntry[],
  inputs: WishlistFilterInputs,
): RankedWishlistEntry[] {
  const rMin = parseDollars(inputs.retailMin);
  const rMax = parseDollars(inputs.retailMax);
  const wMin = parseDollars(inputs.wholesaleMin);
  const wMax = parseDollars(inputs.wholesaleMax);
  const q = inputs.q.trim().toLowerCase();
  const faceted = facetsActive(inputs);
  if (
    rMin === null &&
    rMax === null &&
    wMin === null &&
    wMax === null &&
    !q &&
    !faceted
  ) {
    return ranked;
  }
  const matchesText = (e: WishlistEntry) =>
    !q ||
    [
      e.driver_name,
      e.scheme_text,
      e.oem,
      e.brand,
      e.scale,
      e.make,
      e.notes,
      e.year === null ? null : String(e.year),
    ]
      .filter(Boolean)
      .some((f) => (f as string).toLowerCase().includes(q));
  return ranked.filter(
    ({ entry }) =>
      matchesText(entry) &&
      (!faceted || matchesFacets(entry, inputs)) &&
      inRange(entry.retail_value_cents, rMin, rMax) &&
      inRange(entry.wholesale_value_cents, wMin, wMax),
  );
}

/** Order the list for display. `rank` returns the input array itself — it
 *  is already in rank order. Every other mode sorts a copy, with missing
 *  values last in both directions; ties keep their stack-rank order, so two
 *  cars of the same year still read highest-priority first. */
export function sortWishlist(
  ranked: RankedWishlistEntry[],
  mode: WishlistSortMode,
): RankedWishlistEntry[] {
  if (mode === "rank") return ranked;
  const nullsLast = (av: number | null, bv: number | null, dir: 1 | -1) => {
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return (av - bv) * dir;
  };
  const byDriver = (a: WishlistEntry, b: WishlistEntry) => {
    if (a.driver_name === null && b.driver_name === null) return 0;
    if (a.driver_name === null) return 1;
    if (b.driver_name === null) return -1;
    return a.driver_name.localeCompare(b.driver_name);
  };
  const compare = (a: WishlistEntry, b: WishlistEntry): number => {
    switch (mode) {
      case "driver-asc":
        // Newest car first within a driver, as Registry does.
        return byDriver(a, b) || (b.year ?? 0) - (a.year ?? 0);
      case "year-desc":
        return nullsLast(a.year, b.year, -1);
      case "year-asc":
        return nullsLast(a.year, b.year, 1);
      case "retail-value-desc":
        return nullsLast(a.retail_value_cents, b.retail_value_cents, -1);
      case "retail-value-asc":
        return nullsLast(a.retail_value_cents, b.retail_value_cents, 1);
      case "production-qty-asc":
        return nullsLast(a.production_qty, b.production_qty, 1);
      case "production-qty-desc":
        return nullsLast(a.production_qty, b.production_qty, -1);
    }
  };
  return [...ranked].sort(
    (a, b) => compare(a.entry, b.entry) || a.rank - b.rank,
  );
}

/** Why drag-to-rank is unavailable, or null when it is.
 *
 *  A drag is a *relative* move — "put this one above that one" — and it is
 *  only meaningful when what's on screen is the whole list in rank order.
 *  Under a filter the neighbours a card is dropped between aren't its real
 *  neighbours; under a sort they aren't in rank order at all, and writing the
 *  on-screen order back would replace the user's priorities with "by year".
 *
 *  The top/bottom jumps are not gated by this: they are *absolute* ("make
 *  this #1"), act on the full list, and mean the same thing in every view. */
export function dragRankBlockedReason(
  mode: WishlistSortMode,
  filtersActive: boolean,
): string | null {
  const sorted = mode !== "rank";
  if (sorted && filtersActive)
    return "Sort by stack rank and clear the filters to reorder";
  if (sorted) return "Sort by stack rank to reorder";
  if (filtersActive) return "Clear the filters to reorder";
  return null;
}
