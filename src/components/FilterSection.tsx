import { ReactNode } from "react";
import { useMinimized } from "@/lib/minimized";
import type { FilterSummary } from "@/lib/filterPanel";

/**
 * One collapsible section of a filter panel (DCH-47): a chevron, the
 * section's name, and — on the right — what it is currently filtering to.
 *
 * The whole header is the toggle rather than just the chevron. Every section
 * has one, so a row of 10×10 glyphs would be ten small targets stacked an
 * inch apart; the label and summary are dead space otherwise.
 *
 * The chevron is drawn here rather than reusing `MinimizeToggle` because
 * that component is itself a `<button>`, and a button inside a button is
 * invalid HTML that browsers resolve by dropping one of them.
 *
 * The body is hidden rather than unmounted, so a half-typed search inside a
 * picker survives a collapse.
 *
 * Lived in Listings.tsx until the Wishlist filter card needed the same
 * header; shared so the two can't drift on the one rule that matters here —
 * a section that is out of sight still says what it is doing.
 */
export function FilterSection({
  storeKey,
  label,
  defaultCollapsed,
  summary,
  hint,
  wrapSummary = false,
  children,
}: {
  /** Key in the shared collapse store, in its `"<kind>:<id>"` shape. Part of
   *  what is persisted, so renaming one resets that section for existing
   *  users. */
  storeKey: string;
  label: string;
  defaultCollapsed: boolean;
  summary: FilterSummary;
  /** Tooltip for the section body, where one helps. */
  hint?: string;
  /** Let a long summary wrap instead of truncating. A sidebar section
   *  summarises one control and can afford an ellipsis; a section standing
   *  in for several controls can't — whatever falls past the ellipsis is a
   *  filter that is narrowing the list and not saying so. */
  wrapSummary?: boolean;
  children: ReactNode;
}) {
  const [collapsed, toggleCollapsed] = useMinimized(storeKey, defaultCollapsed);
  return (
    <div title={hint}>
      <button
        type="button"
        className={`w-full flex gap-1 py-0.5 rounded text-left hover:bg-bg-elevated ${
          wrapSummary ? "items-baseline" : "items-center"
        }`}
        onClick={toggleCollapsed}
        aria-expanded={!collapsed}
        title={`${collapsed ? "Expand" : "Collapse"} ${label} — ${summary.text}`}
      >
        <span
          className={`shrink-0 w-3 text-[8px] leading-none text-fg-subtle transition-transform ${
            collapsed ? "" : "rotate-90"
          }`}
          aria-hidden="true"
        >
          ▶
        </span>
        <span className="shrink-0 text-[10px] uppercase tracking-wide text-fg-subtle">
          {label}
        </span>
        {/* The DCH-35 contract for a section whose control is out of sight:
            accent whenever it is narrowing the list, so nothing that is
            filtering can be silent. `min-w-0` is what lets it truncate (or
            wrap) instead of shoving the label out of the panel. */}
        <span
          className={`ml-auto min-w-0 text-[11px] ${
            wrapSummary ? "text-right" : "truncate"
          } ${summary.active ? "text-accent" : "text-fg-subtle"}`}
        >
          {summary.text}
        </span>
      </button>
      <div className={collapsed ? "hidden" : "mt-1"}>{children}</div>
    </div>
  );
}
