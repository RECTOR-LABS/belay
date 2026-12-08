// anti-slop 5 (SPEC-UIUX §1c): palette, not a framework or brand default —
// colour enters only through token utilities. No Tailwind palette classes
// (bg-red-500…), no black/white, no raw hex/rgb/hsl/oklch literals in
// components. The one place colour values live is app/globals.css.
import { scanStrings } from "./_scan.mjs";

const palette =
  "(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white)";

const patterns = [
  [
    new RegExp(
      `\\b(?:bg|text|border|outline|ring|fill|stroke|decoration|divide|accent|caret|shadow|inset-shadow|ring-offset|from|via|to|placeholder)-${palette}(?:-\\d{2,3})?(?:\\/\\d{1,3})?\\b`,
    ),
    "raw palette colour utility — use a token utility (bg-surface, text-text-muted, …)",
  ],
  [
    // `='` lookbehind: SVG attribute selectors like [stroke='#ccc'] inside
    // arbitrary variants match recharts' own markup, they paint nothing.
    /(?<!=')#[0-9a-f]{3,8}\b/i,
    "hex colour literal — use a token utility or var(--token)",
  ],
  [/\brgba?\(\s*\d/, "rgb()/rgba() literal — use a token utility or var(--token)"],
  [/\bhsla?\(\s*\d/, "hsl()/hsla() literal — use a token utility or var(--token)"],
  [/\boklch\(/i, "oklch() literal — colour values live only in app/globals.css"],
  [
    /\b(?:color|backgroundColor|background|borderColor|border(?:Top|Bottom|Left|Right)?(?:Color)?|outlineColor|fill|stroke)\s*:\s*["'`](?!var\(|transparent|inherit|currentColor)/,
    'raw colour value — use a token utility or "var(--token)"',
  ],
];

export default {
  meta: {
    type: "problem",
    docs: { description: "anti-slop 5: colour only through token values" },
    schema: [],
  },
  create(context) {
    return scanStrings(context, (value, node) => {
      for (const [regex, remedy] of patterns) {
        if (regex.test(value)) {
          context.report({ node, message: `anti-slop 5: ${remedy}` });
        }
      }
    });
  },
};
