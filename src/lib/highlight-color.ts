// docs/HIGHLIGHTS.md, "Color" — a highlight's color. Pure and browser-safe,
// so the server's writes, the reading view's paint and the popover's swatches
// share one rule.
//
// Stored in `highlight.color` as one of three forms, which
// `highlight_color_check` holds any other writer to:
//   - **null: the yellow**, the default, which a highlight made without a
//     color has (from MCP, or from a tab that hasn't picked one);
//   - **a preset's name**, painted by its token in globals.css, which has a
//     light and a dark value;
//   - **`#rrggbb`** from the picker, lower case, washed to the presets'
//     strength by `--highlight-custom-strength`.
// The color itself, never a CSS expression, is what is stored: the paint is
// worked out here, so a stored value can't put anything else into a style.

export const HIGHLIGHT_PRESETS = [
  { key: "yellow", label: "Yellow", paint: "var(--highlight)" },
  { key: "green", label: "Green", paint: "var(--highlight-green)" },
  { key: "blue", label: "Blue", paint: "var(--highlight-blue)" },
  { key: "pink", label: "Pink", paint: "var(--highlight-pink)" },
] as const;

export type HighlightPresetKey = (typeof HIGHLIGHT_PRESETS)[number]["key"];

const CUSTOM = /^#[0-9a-f]{6}$/;

/**
 * A color as given, in its stored form: null for the yellow, a preset's
 * name, or `#rrggbb` in lower case. `undefined` when it is none of those, for
 * the caller to refuse or ignore.
 */
export function parseHighlightColor(raw: unknown): string | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return undefined;
  // Lower case before the yellow is told from the other presets: "Yellow"
  // returned as a name is a value the CHECK refuses.
  const value = raw.toLowerCase();
  if (value === "" || value === "yellow") return null;
  if (HIGHLIGHT_PRESETS.some((p) => p.key === value)) return value;
  return CUSTOM.test(value) ? value : undefined;
}

/** Whether a stored color is one of the picker's, not a preset. */
export function isCustomHighlightColor(color: string | null): color is string {
  return color !== null && CUSTOM.test(color);
}

/**
 * The CSS color a stored color paints with. Anything that doesn't parse
 * paints yellow, so nothing but these expressions ever reaches a style.
 */
export function highlightPaint(color: string | null | undefined): string {
  const parsed = parseHighlightColor(color);
  if (parsed === null || parsed === undefined) return HIGHLIGHT_PRESETS[0].paint;
  const preset = HIGHLIGHT_PRESETS.find((p) => p.key === parsed);
  if (preset) return preset.paint;
  return `color-mix(in srgb, ${parsed} var(--highlight-custom-strength), transparent)`;
}

/** One layer of a highlight's wash, as a `background-image` takes it. */
export function highlightLayer(color: string | null | undefined): string {
  const paint = highlightPaint(color);
  return `linear-gradient(${paint}, ${paint})`;
}
