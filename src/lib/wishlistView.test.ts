import { describe, expect, it } from "vitest";
import type { WishlistEntry } from "@/lib/tauri";
import { isConventionalSortValue } from "./sortOptions";
import {
  DEFAULT_WISHLIST_SORT,
  EMPTY_WISHLIST_FILTERS,
  WISHLIST_SORT_OPTIONS,
  dragRankBlockedReason,
  filterWishlist,
  rankWishlistEntries,
  sortWishlist,
  wishlistFiltersActive,
  wishlistSortLabel,
  type WishlistSortMode,
} from "./wishlistView";

function entry(id: number, over: Partial<WishlistEntry> = {}): WishlistEntry {
  return {
    entry_id: id,
    wishlist_id: 1,
    registry_entry_id: id,
    registry_guid: `guid-${id}`,
    driver_name: "Dale Earnhardt",
    year: 1998,
    oem: "Action",
    brand: "Elite",
    scale: "1:24",
    make: "Chevrolet",
    scheme_text: "GM Goodwrench",
    production_qty: 5000,
    retail_value_cents: 10000,
    wholesale_value_cents: 6000,
    image_url: null,
    detail_url: null,
    notes: null,
    added_at: 0,
    sort_rank: id,
    listings: [],
    ...over,
  };
}

/** Entries in stack-rank order: ids 1..n are ranks 1..n. */
const LIST = rankWishlistEntries([
  entry(1, {
    driver_name: "Jeff Gordon",
    year: 1997,
    retail_value_cents: 4000,
    wholesale_value_cents: 2000,
    production_qty: 10000,
    scheme_text: "DuPont Rainbow",
  }),
  entry(2, {
    driver_name: "Dale Earnhardt",
    year: 2000,
    retail_value_cents: 25000,
    wholesale_value_cents: 15000,
    production_qty: 500,
    scheme_text: "Peter Max",
    notes: "must have the box",
  }),
  entry(3, {
    driver_name: null,
    year: null,
    retail_value_cents: null,
    wholesale_value_cents: null,
    production_qty: null,
    scheme_text: "Prototype",
  }),
  entry(4, {
    driver_name: "Dale Earnhardt",
    year: 1995,
    retail_value_cents: 9000,
    wholesale_value_cents: 5000,
    production_qty: 2500,
    scheme_text: "Silver Select",
    brand: "Bank",
  }),
]);

const ids = (rows: { entry: WishlistEntry }[]) =>
  rows.map((r) => r.entry.entry_id);

describe("rankWishlistEntries", () => {
  it("numbers entries by their position in the full list", () => {
    expect(LIST.map((r) => r.rank)).toEqual([1, 2, 3, 4]);
  });
});

describe("the sort dropdown", () => {
  it("defaults to the stack rank — the list's own ordering", () => {
    expect(DEFAULT_WISHLIST_SORT).toBe("rank");
    expect(WISHLIST_SORT_OPTIONS[0].value).toBe("rank");
  });

  it("uses only conventional sort values (DCH-35)", () => {
    for (const o of WISHLIST_SORT_OPTIONS) {
      expect(isConventionalSortValue(o.value), o.value).toBe(true);
    }
  });

  it("offers the same orderings, spelled the same, as Registry search", () => {
    expect(WISHLIST_SORT_OPTIONS.slice(1)).toEqual([
      { value: "driver-asc", label: "Driver A → Z" },
      { value: "year-desc", label: "Year newest → oldest" },
      { value: "year-asc", label: "Year oldest → newest" },
      { value: "retail-value-desc", label: "Retail value high → low" },
      { value: "retail-value-asc", label: "Retail value low → high" },
      { value: "production-qty-asc", label: "Production qty low → high" },
      { value: "production-qty-desc", label: "Production qty high → low" },
    ]);
  });

  it("labels a mode for the hint line", () => {
    expect(wishlistSortLabel("year-desc")).toBe("Year newest → oldest");
    expect(wishlistSortLabel("rank")).toBe("Stack rank");
  });
});

describe("wishlistFiltersActive", () => {
  it("is false with nothing typed", () => {
    expect(wishlistFiltersActive(EMPTY_WISHLIST_FILTERS)).toBe(false);
    expect(wishlistFiltersActive({ ...EMPTY_WISHLIST_FILTERS, q: "   " })).toBe(
      false,
    );
  });

  it("is true for a search or any value bound", () => {
    for (const key of [
      "q",
      "retailMin",
      "retailMax",
      "wholesaleMin",
      "wholesaleMax",
    ] as const) {
      expect(
        wishlistFiltersActive({ ...EMPTY_WISHLIST_FILTERS, [key]: "5" }),
        key,
      ).toBe(true);
    }
  });
});

describe("filterWishlist", () => {
  it("returns the same array when nothing is narrowing", () => {
    expect(filterWishlist(LIST, EMPTY_WISHLIST_FILTERS)).toBe(LIST);
  });

  it("matches text case-insensitively across the card's fields", () => {
    const q = (text: string) =>
      ids(filterWishlist(LIST, { ...EMPTY_WISHLIST_FILTERS, q: text }));
    expect(q("earnhardt")).toEqual([2, 4]);
    expect(q("RAINBOW")).toEqual([1]);
    expect(q("2000")).toEqual([2]);
    expect(q("bank")).toEqual([4]);
    expect(q("1:24")).toEqual([1, 2, 3, 4]);
    // Notes are searched here, which Registry's results have no equivalent of.
    expect(q("the box")).toEqual([2]);
    expect(q("no such car")).toEqual([]);
  });

  it("keeps each entry's rank in the full list, not its place in the subset", () => {
    const hits = filterWishlist(LIST, {
      ...EMPTY_WISHLIST_FILTERS,
      q: "earnhardt",
    });
    expect(hits.map((r) => r.rank)).toEqual([2, 4]);
  });

  it("bounds retail and wholesale value in dollars", () => {
    expect(
      ids(filterWishlist(LIST, { ...EMPTY_WISHLIST_FILTERS, retailMin: "90" })),
    ).toEqual([2, 4]);
    expect(
      ids(
        filterWishlist(LIST, { ...EMPTY_WISHLIST_FILTERS, retailMax: "$90" }),
      ),
    ).toEqual([1, 4]);
    expect(
      ids(
        filterWishlist(LIST, {
          ...EMPTY_WISHLIST_FILTERS,
          wholesaleMin: "20",
          wholesaleMax: "50",
        }),
      ),
    ).toEqual([1, 4]);
  });

  it("drops unvalued entries once a bound is set, as Registry does", () => {
    expect(
      ids(filterWishlist(LIST, { ...EMPTY_WISHLIST_FILTERS, retailMin: "0" })),
    ).toEqual([1, 2, 4]);
  });

  it("ignores an unparseable bound rather than hiding everything", () => {
    expect(
      filterWishlist(LIST, { ...EMPTY_WISHLIST_FILTERS, retailMin: "abc" }),
    ).toBe(LIST);
  });

  it("combines text and value filters", () => {
    expect(
      ids(
        filterWishlist(LIST, {
          ...EMPTY_WISHLIST_FILTERS,
          q: "earnhardt",
          retailMin: "100",
        }),
      ),
    ).toEqual([2]);
  });
});

describe("sortWishlist", () => {
  const sorted = (mode: WishlistSortMode) => ids(sortWishlist(LIST, mode));

  it("returns the same array for the stack rank", () => {
    expect(sortWishlist(LIST, "rank")).toBe(LIST);
  });

  it("never mutates the ranked list", () => {
    const before = ids(LIST);
    for (const o of WISHLIST_SORT_OPTIONS) sortWishlist(LIST, o.value);
    expect(ids(LIST)).toEqual(before);
  });

  it("sorts by driver, newest car first within a driver", () => {
    expect(sorted("driver-asc")).toEqual([2, 4, 1, 3]);
  });

  it("sorts by year in both directions", () => {
    expect(sorted("year-desc")).toEqual([2, 1, 4, 3]);
    expect(sorted("year-asc")).toEqual([4, 1, 2, 3]);
  });

  it("sorts by retail value in both directions", () => {
    expect(sorted("retail-value-desc")).toEqual([2, 4, 1, 3]);
    expect(sorted("retail-value-asc")).toEqual([1, 4, 2, 3]);
  });

  it("sorts by production quantity in both directions", () => {
    expect(sorted("production-qty-asc")).toEqual([2, 4, 1, 3]);
    expect(sorted("production-qty-desc")).toEqual([1, 4, 2, 3]);
  });

  it("puts missing values last whichever way the sort runs", () => {
    for (const o of WISHLIST_SORT_OPTIONS.slice(1)) {
      expect(sorted(o.value).at(-1), o.value).toBe(3);
    }
  });

  it("breaks ties by stack rank", () => {
    const tied = rankWishlistEntries([
      entry(7, { year: 1999 }),
      entry(8, { year: 2001 }),
      entry(9, { year: 1999 }),
    ]);
    expect(ids(sortWishlist(tied, "year-asc"))).toEqual([7, 9, 8]);
    expect(ids(sortWishlist(tied, "year-desc"))).toEqual([8, 7, 9]);
  });

  it("carries the true rank through a sort", () => {
    expect(sortWishlist(LIST, "year-desc").map((r) => r.rank)).toEqual([
      2, 1, 4, 3,
    ]);
  });
});

describe("dragRankBlockedReason", () => {
  it("allows dragging only for the whole list in rank order", () => {
    expect(dragRankBlockedReason("rank", false)).toBeNull();
  });

  it("blocks a drag under any other sort", () => {
    for (const o of WISHLIST_SORT_OPTIONS.slice(1)) {
      expect(dragRankBlockedReason(o.value, false), o.value).toBe(
        "Sort by stack rank to reorder",
      );
    }
  });

  it("blocks a drag under a filter", () => {
    expect(dragRankBlockedReason("rank", true)).toBe(
      "Clear the filters to reorder",
    );
  });

  it("names both when both apply", () => {
    expect(dragRankBlockedReason("year-desc", true)).toBe(
      "Sort by stack rank and clear the filters to reorder",
    );
  });
});
