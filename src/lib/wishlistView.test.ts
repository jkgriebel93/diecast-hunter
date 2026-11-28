import { describe, expect, it } from "vitest";
import type { WishlistEntry } from "@/lib/tauri";
import { isConventionalSortValue } from "./sortOptions";
import {
  DEFAULT_WISHLIST_SORT,
  EMPTY_WISHLIST_FACETS,
  EMPTY_WISHLIST_FILTERS,
  WISHLIST_FACETS,
  WISHLIST_SORT_OPTIONS,
  dragRankBlockedReason,
  filterWishlist,
  rankWishlistEntries,
  sortWishlist,
  wishlistFacetOptions,
  wishlistFiltersActive,
  wishlistPanelSummary,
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

describe("wishlistFacetOptions", () => {
  const options = wishlistFacetOptions(LIST.map((r) => r.entry));
  const values = (key: keyof typeof options) =>
    options[key].map((o) => o.value);

  it("offers the pickers Registry search has, for fields an entry carries", () => {
    expect(WISHLIST_FACETS.map((f) => f.label)).toEqual([
      "Driver",
      "Year",
      "OEM",
      "Scale",
      "Brand",
      "Make",
    ]);
  });

  it("lists each distinct value on the list once, alphabetically", () => {
    expect(values("drivers")).toEqual(["Dale Earnhardt", "Jeff Gordon"]);
    expect(values("brands")).toEqual(["Bank", "Elite"]);
    expect(values("oems")).toEqual(["Action"]);
    expect(values("scales")).toEqual(["1:24"]);
    expect(values("makes")).toEqual(["Chevrolet"]);
  });

  it("lists years newest-first and leaves out entries with none", () => {
    expect(values("years")).toEqual(["2000", "1997", "1995"]);
  });

  it("is empty for an empty list", () => {
    const none = wishlistFacetOptions([]);
    for (const f of WISHLIST_FACETS) expect(none[f.key]).toEqual([]);
  });
});

describe("filterWishlist with facet picks", () => {
  const pick = (
    facets: Partial<typeof EMPTY_WISHLIST_FACETS>,
    rest: Partial<typeof EMPTY_WISHLIST_FILTERS> = {},
  ) =>
    ids(
      filterWishlist(LIST, {
        ...EMPTY_WISHLIST_FILTERS,
        ...rest,
        facets: { ...EMPTY_WISHLIST_FACETS, ...facets },
      }),
    );

  it("counts a pick or a year span as an active filter", () => {
    expect(
      wishlistFiltersActive({
        ...EMPTY_WISHLIST_FILTERS,
        facets: { ...EMPTY_WISHLIST_FACETS, scales: ["1:24"] },
      }),
    ).toBe(true);
    expect(
      wishlistFiltersActive({
        ...EMPTY_WISHLIST_FILTERS,
        yearRange: { from: 1998, to: null },
      }),
    ).toBe(true);
  });

  it("treats picks within a facet as alternatives", () => {
    expect(pick({ drivers: ["Jeff Gordon"] })).toEqual([1]);
    expect(pick({ drivers: ["Jeff Gordon", "Dale Earnhardt"] })).toEqual([
      1, 2, 4,
    ]);
  });

  it("requires every facet with picks to match", () => {
    expect(pick({ drivers: ["Dale Earnhardt"], brands: ["Bank"] })).toEqual([
      4,
    ]);
    expect(pick({ drivers: ["Jeff Gordon"], brands: ["Bank"] })).toEqual([]);
  });

  it("excludes an entry with no value for a picked facet", () => {
    // Entry 3 has no driver and no year, but shares scale/OEM/make.
    expect(pick({ scales: ["1:24"] })).toEqual([1, 2, 3, 4]);
    expect(pick({ drivers: ["Dale Earnhardt", "Jeff Gordon"] })).not.toContain(
      3,
    );
    expect(pick({ years: ["2000", "1997", "1995"] })).not.toContain(3);
  });

  it("filters on picked years", () => {
    expect(pick({ years: ["2000"] })).toEqual([2]);
    expect(pick({ years: ["2000", "1995"] })).toEqual([2, 4]);
  });

  it("filters on a year span, including an open-ended one", () => {
    expect(pick({}, { yearRange: { from: 1996, to: 1998 } })).toEqual([1]);
    expect(pick({}, { yearRange: { from: 1997, to: null } })).toEqual([1, 2]);
    expect(pick({}, { yearRange: { from: null, to: 1996 } })).toEqual([4]);
  });

  it("adds a span to picked years rather than intersecting them", () => {
    expect(
      pick({ years: ["2000"] }, { yearRange: { from: 1994, to: 1996 } }),
    ).toEqual([2, 4]);
  });

  it("combines with the text search and value bounds", () => {
    expect(pick({ drivers: ["Dale Earnhardt"] }, { q: "peter" })).toEqual([2]);
    expect(pick({ drivers: ["Dale Earnhardt"] }, { retailMax: "100" })).toEqual(
      [4],
    );
  });

  it("keeps true ranks through a facet filter", () => {
    const hits = filterWishlist(LIST, {
      ...EMPTY_WISHLIST_FILTERS,
      facets: { ...EMPTY_WISHLIST_FACETS, drivers: ["Dale Earnhardt"] },
    });
    expect(hits.map((r) => r.rank)).toEqual([2, 4]);
  });
});

describe("wishlistPanelSummary", () => {
  const summary = (
    over: Partial<typeof EMPTY_WISHLIST_FILTERS> = {},
    facets: Partial<typeof EMPTY_WISHLIST_FACETS> = {},
  ) =>
    wishlistPanelSummary({
      ...EMPTY_WISHLIST_FILTERS,
      ...over,
      facets: { ...EMPTY_WISHLIST_FACETS, ...facets },
    });

  it("is quiet when nothing in the section is set", () => {
    expect(summary()).toEqual({ text: "None set", active: false });
  });

  it("leaves the search box out — it is never the hidden part", () => {
    expect(summary({ q: "earnhardt" })).toEqual({
      text: "None set",
      active: false,
    });
  });

  it("names a single pick and counts several", () => {
    expect(summary({}, { drivers: ["Jeff Gordon"] })).toEqual({
      text: "Driver: Jeff Gordon",
      active: true,
    });
    expect(
      summary({}, { drivers: ["Jeff Gordon", "Dale Earnhardt"] }).text,
    ).toBe("Driver: 2 selected");
  });

  it("reports year picks and a year span together, since they add", () => {
    expect(summary({ yearRange: { from: 1998, to: 2003 } }).text).toBe(
      "Year: 1998–2003",
    );
    expect(
      summary({ yearRange: { from: 1998, to: null } }, { years: ["2010"] })
        .text,
    ).toBe("Year: 2010, 1998 or later");
  });

  it("words a value bound by which ends are set", () => {
    expect(summary({ retailMin: "50", retailMax: "100" }).text).toBe(
      "Retail $50–$100",
    );
    expect(summary({ retailMin: "$50" }).text).toBe("Retail $50 or more");
    expect(summary({ wholesaleMax: " 25 " }).text).toBe("Wholesale up to $25");
  });

  it("lists every narrowing control in on-screen order", () => {
    expect(
      summary(
        { wholesaleMin: "5", retailMax: "100" },
        { makes: ["Chevrolet"], scales: ["1:24", "1:64"] },
      ),
    ).toEqual({
      text: "Scale: 2 selected · Make: Chevrolet · Retail up to $100 · Wholesale $5 or more",
      active: true,
    });
  });

  it("agrees with wishlistFiltersActive about every control it covers", () => {
    // The header's accent and the Clear filters control must never
    // disagree: a section reading "None set" under a visible Clear filters
    // would be hiding the very thing Clear is offering to undo.
    const cases: Partial<typeof EMPTY_WISHLIST_FILTERS>[] = [
      { retailMin: "5" },
      { retailMax: "5" },
      { wholesaleMin: "5" },
      { wholesaleMax: "5" },
      { retailMin: "abc" },
      { yearRange: { from: null, to: 2001 } },
      ...WISHLIST_FACETS.map(({ key }) => ({
        facets: { ...EMPTY_WISHLIST_FACETS, [key]: ["x"] },
      })),
    ];
    for (const over of cases) {
      const inputs = { ...EMPTY_WISHLIST_FILTERS, ...over };
      expect(wishlistPanelSummary(inputs).active, JSON.stringify(over)).toBe(
        wishlistFiltersActive(inputs),
      );
    }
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
