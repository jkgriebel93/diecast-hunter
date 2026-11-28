/** Text contrast, asserted from the stylesheet rather than eyeballed.
 *
 *  The theme used to define a four-step text ramp of which only the top two
 *  steps were readable: `fg-subtle` — the single most-used text colour in
 *  the app — measured 3.5–4.1:1 in the dark theme, and `fg-faint` 2.2–2.6:1
 *  in both. Nothing looked wrong in review, because each value is a
 *  reasonable-looking slate and the defect only exists as a *pair* with a
 *  background defined forty lines away.
 *
 *  So the pairs are checked here. Every colour that is used as text must
 *  clear WCAG AA for normal-size text (4.5:1) on every surface it can land
 *  on, in both themes. Normal-size is the right bar even for the tokens that
 *  look decorative: `fg-faint` carries timestamps and 10px uppercase labels.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import palette from "tailwindcss/colors";

type Rgb = [number, number, number];

const AA = 4.5;
const WHITE: Rgb = [255, 255, 255];

const CSS = readFileSync("src/index.css", "utf8");
const CONFIG = readFileSync("tailwind.config.js", "utf8");

function tokens(scope: string): Record<string, Rgb> {
  const out: Record<string, Rgb> = {};
  for (const m of scope.matchAll(
    /--color-([a-z0-9-]+):\s*(\d+)\s+(\d+)\s+(\d+)\s*;/g,
  )) {
    out[m[1]] = [Number(m[2]), Number(m[3]), Number(m[4])];
  }
  return out;
}

const THEMES: Record<string, Record<string, Rgb>> = {
  light: tokens(CSS.slice(CSS.indexOf(":root {"), CSS.indexOf("html.dark {"))),
  dark: tokens(CSS.slice(CSS.indexOf("html.dark {"), CSS.indexOf("html,"))),
};

const SURFACES = ["bg", "bg-panel", "bg-elevated"];

/** Anything that ends up as a `color:` — the `fg` ramp, the `*-fg` halves of
 *  the accent/danger/warning pairs, and the per-theme status hues. */
const isTextToken = (name: string) =>
  /^fg(-|$)/.test(name) || /-fg(-hover)?$/.test(name) || /^text-/.test(name);

/** Tokens that sit *behind* white text (`.btn-primary`, `.btn-danger`). */
const FILLS = ["accent", "accent-hover", "danger", "danger-hover"];

function luminance([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** `fill` at `alpha` over `base` — what `bg-emerald-500/10` paints. */
function over(fill: Rgb, base: Rgb, alpha: number): Rgb {
  return fill.map((c, i) => c * alpha + base[i] * (1 - alpha)) as Rgb;
}

function hex(value: string): Rgb {
  const n = parseInt(value.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const fmt = (n: number) => n.toFixed(2);

describe("theme tokens", () => {
  it("found the tokens it is about to judge", () => {
    // A regex that silently matched nothing would make every check below
    // pass vacuously.
    for (const theme of Object.values(THEMES)) {
      for (const s of SURFACES) expect(theme[s]).toBeDefined();
      expect(Object.keys(theme).filter(isTextToken).length).toBeGreaterThan(15);
    }
  });

  it("defines the same tokens in both themes", () => {
    // A variable present in one theme only resolves to nothing in the other,
    // and `rgb( / 1)` is an invalid colour — the text inherits instead of
    // erroring, so it looks like a styling choice.
    expect(Object.keys(THEMES.dark).sort()).toEqual(
      Object.keys(THEMES.light).sort(),
    );
  });

  it("keeps every text colour at 4.5:1 or better on every surface", () => {
    const failures: string[] = [];
    for (const [themeName, theme] of Object.entries(THEMES)) {
      for (const [name, rgb] of Object.entries(theme)) {
        if (!isTextToken(name)) continue;
        for (const surface of SURFACES) {
          const ratio = contrast(rgb, theme[surface]);
          if (ratio < AA) {
            failures.push(
              `${themeName}: --color-${name} on --color-${surface} is ${fmt(ratio)}`,
            );
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps white text readable on the solid button fills", () => {
    const failures: string[] = [];
    for (const [themeName, theme] of Object.entries(THEMES)) {
      for (const name of FILLS) {
        const ratio = contrast(WHITE, theme[name]);
        if (ratio < AA) {
          failures.push(
            `${themeName}: white on --color-${name} is ${fmt(ratio)}`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps the fills visible against the surfaces they sit on", () => {
    // 3:1 is the WCAG bar for a UI component's boundary. It is what stops
    // "make white text readable" from being solved by a button too dark to
    // find on the dark page.
    const failures: string[] = [];
    for (const [themeName, theme] of Object.entries(THEMES)) {
      for (const name of ["accent", "danger"]) {
        for (const surface of SURFACES) {
          const ratio = contrast(theme[name], theme[surface]);
          if (ratio < 3) {
            failures.push(
              `${themeName}: --color-${name} on --color-${surface} is ${fmt(ratio)}`,
            );
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps a destructive button at least as prominent as a primary one", () => {
    // DCH-33's invariant, restated here because the fills moved.
    for (const theme of Object.values(THEMES)) {
      expect(contrast(theme.danger, theme.bg)).toBeGreaterThanOrEqual(
        contrast(theme.accent, theme.bg),
      );
    }
  });

  it("keeps status text readable on its own tinted chip", () => {
    // The worst case for a status hue: `text-emerald-400` on
    // `bg-emerald-500/10`. The tint pulls the background towards the text,
    // so a shade that passes on a bare panel can fail on its own badge.
    // Each entry is [text token, tint fill, tint alpha] as used in the app.
    const chips: [string, Rgb | "accent" | "warning-border", number][] = [
      ["text-emerald-400", hex(palette.emerald[500]), 0.1],
      ["text-emerald-300", hex(palette.emerald[500]), 0.2],
      ["text-red-400", hex(palette.red[500]), 0.1],
      ["text-red-300", hex(palette.red[500]), 0.1],
      ["text-amber-400", hex(palette.amber[500]), 0.1],
      ["text-amber-300", hex(palette.amber[500]), 0.1],
      ["text-yellow-400", hex(palette.yellow[500]), 0.1],
      ["text-orange-400", hex(palette.orange[500]), 0.1],
      ["accent-fg", "accent", 0.15],
      ["warning-fg", "warning-border", 0.1],
    ];
    const failures: string[] = [];
    for (const [themeName, theme] of Object.entries(THEMES)) {
      for (const [text, fill, alpha] of chips) {
        const fillRgb = typeof fill === "string" ? theme[fill] : fill;
        for (const surface of SURFACES) {
          const ratio = contrast(
            theme[text],
            over(fillRgb, theme[surface], alpha),
          );
          if (ratio < AA) {
            failures.push(
              `${themeName}: --color-${text} on its ${alpha * 100}% tint over --color-${surface} is ${fmt(ratio)}`,
            );
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("text colours resolve through the theme", () => {
  /** `{ emerald: [300, 400], … }` as written in `tailwind.config.js`. Read as
   *  text because the config is plain JS outside `tsconfig`'s `include`. */
  const themed: Record<string, string[]> = {};
  const block = CONFIG.match(/THEMED_TEXT_SHADES = \{([\s\S]*?)\};/)?.[1] ?? "";
  for (const m of block.matchAll(/(\w+):\s*\[([\d,\s]+)\]/g)) {
    themed[m[1]] = m[2].split(",").map((s) => s.trim());
  }

  it("has a variable in each theme for every themed shade", () => {
    expect(Object.keys(themed).length).toBeGreaterThan(0);
    for (const [hue, shades] of Object.entries(themed)) {
      for (const shade of shades) {
        expect(THEMES.light[`text-${hue}-${shade}`]).toBeDefined();
        expect(THEMES.dark[`text-${hue}-${shade}`]).toBeDefined();
      }
    }
  });

  it("routes text-accent to the text token, not the fill", () => {
    // In the dark theme the fill is too dark to read as text. If
    // `text-accent` fell back to `colors.accent`, every link would be 3.5:1.
    const textColor = CONFIG.slice(CONFIG.indexOf("textColor:"));
    expect(textColor).toMatch(/DEFAULT:\s*"rgb\(var\(--color-accent-fg\)/);
    expect(textColor).toMatch(/hover:\s*"rgb\(var\(--color-accent-fg-hover\)/);
  });

  const ROOTS = ["src/pages", "src/components"];
  const COMMENT_LINE = /^\s*(\/\/|\/?\*|\{\/\*)/;

  function scan(pattern: RegExp): { where: string; match: RegExpMatchArray }[] {
    const hits: { where: string; match: RegExpMatchArray }[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
          readFileSync(p, "utf8")
            .split("\n")
            .forEach((line, i) => {
              if (COMMENT_LINE.test(line)) return;
              for (const match of line.matchAll(pattern)) {
                hits.push({
                  where: `${p.split(sep).join("/")}:${i + 1}`,
                  match,
                });
              }
            });
        }
      }
    };
    ROOTS.forEach(walk);
    return hits;
  }

  it("uses no raw palette shade as text", () => {
    // `text-sky-400` reads on the dark page and is 2:1 on white. A palette
    // shade used as text needs a per-theme value, which means an entry in
    // THEMED_TEXT_SHADES and a `--color-text-*` variable in both themes.
    const offenders = scan(/\btext-([a-z]+)-(\d{2,3})\b/g)
      .filter(({ match }) => match[1] in palette)
      .filter(({ match }) => !themed[match[1]]?.includes(match[2]))
      .map(({ where, match }) => `${where} — ${match[0]}`);
    expect(offenders).toEqual([]);
  });

  it("never dims text with an opacity modifier", () => {
    // `text-amber-400/80` is a contrast reduction spelled as a colour. The
    // token's ratio is checked above; an alpha on top of it isn't, and the
    // margins are not wide enough to absorb one. For a quieter colour, step
    // down the `fg` ramp instead.
    const offenders = scan(
      /\btext-(?:fg|accent|danger|warning|[a-z]+-\d{2,3})(?:-[a-z]+)*\/\d+/g,
    ).map(({ where, match }) => `${where} — ${match[0]}`);
    expect(offenders).toEqual([]);
  });
});
