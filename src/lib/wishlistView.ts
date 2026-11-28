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

import type { WishlistEntry } from "@/lib/tauri";
import { inRange, parseDollars } from "@/lib/registryResults";
import { sortLabel } from "@/lib/sortOptions";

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

/** The narrowing inputs exactly as typed — dollar parsing happens in
 *  `filterWishlist`, as it does for Registry's results. */
export interface WishlistFilterInputs {
  /** Free text across driver/scheme/oem/brand/scale/make/year/notes. */
  q: string;
  retailMin: string;
  retailMax: string;
  wholesaleMin: string;
  wholesaleMax: string;
}

export const EMPTY_WISHLIST_FILTERS: WishlistFilterInputs = {
  q: "",
  retailMin: "",
  retailMax: "",
  wholesaleMin: "",
  wholesaleMax: "",
};

/** True when anything is narrowing the list. The sort is deliberately not
 *  an input: an ordering is not a filter (DCH-35), and counting it would
 *  leave **Clear filters** on screen for a list that is showing everything. */
export function wishlistFiltersActive(inputs: WishlistFilterInputs): boolean {
  return (
    inputs.q.trim() !== "" ||
    inputs.retailMin !== "" ||
    inputs.retailMax !== "" ||
    inputs.wholesaleMin !== "" ||
    inputs.wholesaleMax !== ""
  );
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
  if (rMin === null && rMax === null && wMin === null && wMax === null && !q) {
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
