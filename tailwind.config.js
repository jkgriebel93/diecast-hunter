/** Palette shades that may be used as text. Each has a `--color-text-*`
 *  variable per theme in `src/index.css`; `src/lib/contrast.test.ts` fails
 *  if a page uses a `text-<hue>-<shade>` class that isn't listed here, or if
 *  a listed one is missing its variable. */
const THEMED_TEXT_SHADES = {
  emerald: [300, 400],
  red: [300, 400],
  amber: [300, 400],
  yellow: [400],
  orange: [400],
  sky: [400],
  blue: [400],
};

/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  darkMode: "class",
  theme: {
    extend: {
      // Tailwind's default z scale stops at 50, which is why the pre-DCH-32
      // nested dialogs reached for the arbitrary `z-[60]`. Naming it makes
      // the documented stacking order (30 scrim / 40 menu / 50 modal /
      // 60 modal-over-modal, see CLAUDE.md) expressible as real classes, so
      // the convention test can grep for it.
      zIndex: {
        60: "60",
      },
      colors: {
        bg: {
          DEFAULT: "rgb(var(--color-bg) / <alpha-value>)",
          panel: "rgb(var(--color-bg-panel) / <alpha-value>)",
          elevated: "rgb(var(--color-bg-elevated) / <alpha-value>)",
        },
        border: {
          DEFAULT: "rgb(var(--color-border) / <alpha-value>)",
        },
        accent: {
          DEFAULT: "rgb(var(--color-accent) / <alpha-value>)",
          hover: "rgb(var(--color-accent-hover) / <alpha-value>)",
        },
        danger: {
          DEFAULT: "rgb(var(--color-danger) / <alpha-value>)",
          hover: "rgb(var(--color-danger-hover) / <alpha-value>)",
          fg: "rgb(var(--color-danger-fg) / <alpha-value>)",
          "fg-hover": "rgb(var(--color-danger-fg-hover) / <alpha-value>)",
        },
        warning: {
          DEFAULT: "rgb(var(--color-warning-border) / <alpha-value>)",
          fg: "rgb(var(--color-warning-fg) / <alpha-value>)",
        },
        fg: {
          DEFAULT: "rgb(var(--color-fg) / <alpha-value>)",
          muted: "rgb(var(--color-fg-muted) / <alpha-value>)",
          subtle: "rgb(var(--color-fg-subtle) / <alpha-value>)",
          faint: "rgb(var(--color-fg-faint) / <alpha-value>)",
        },
      },
      // Text-only overrides, merged over `colors` for `text-*` utilities and
      // nothing else. Two jobs, both about contrast (see `index.css`):
      //
      //  - `text-accent` resolves to `accent-fg`, not the fill. One blue
      //    can't be both the surface behind white button text and readable
      //    text on a dark panel, so the role decides the value and a call
      //    site can't get it wrong.
      //  - the palette shades used for status text resolve per theme. The
      //    class names the dark theme's shade; the light theme substitutes
      //    one that reads on white.
      //
      // `bg-*`, `border-*` and `ring-*` are untouched: `bg-emerald-500/10`
      // is still the palette emerald.
      textColor: {
        accent: {
          DEFAULT: "rgb(var(--color-accent-fg) / <alpha-value>)",
          hover: "rgb(var(--color-accent-fg-hover) / <alpha-value>)",
        },
        ...Object.fromEntries(
          Object.entries(THEMED_TEXT_SHADES).map(([hue, shades]) => [
            hue,
            Object.fromEntries(
              shades.map((shade) => [
                shade,
                `rgb(var(--color-text-${hue}-${shade}) / <alpha-value>)`,
              ]),
            ),
          ]),
        ),
      },
    },
  },
  plugins: [],
};
