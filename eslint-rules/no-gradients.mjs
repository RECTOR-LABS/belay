// anti-slop 1 (SPEC-UIUX §1c): no gradients, glows, glass — zero gradient
// fills, zero colour-bearing box-shadows, zero backdrop filters. Flat fills
// and the neutral shadow scale (--shadow-xs/sm/md/lg) only.
import { scanStrings } from "./_scan.mjs";

// Each pattern: [regex, what it catches]. box-shadow in style objects is
// allowed only as a reference to the named scale.
const patterns = [
  [/(?:repeating-)?(?:linear|radial|conic)-gradient\s*\(/i, "gradient fill"],
  [/\bbg-(?:linear|radial|conic|gradient)\b/i, "gradient utility"],
  [/\bbackdrop-(?:blur|brightness|contrast|grayscale|invert|opacity|saturate|sepia|hue-rotate|filter)\b/, "glass/backdrop filter"],
  [/backdrop-filter\s*:/, "glass/backdrop filter"],
  [/\b(?:shadow|drop-shadow)-\[/, "arbitrary shadow (glow)"],
  [/\bdrop-shadow(?:-[a-z]+)?\b/, "drop-shadow (glow)"],
  [/box-shadow\s*:\s*(?!var\(--shadow-(?:xs|sm|md|lg)\))/, "box-shadow outside the named scale"],
];

export default {
  meta: {
    type: "problem",
    docs: { description: "anti-slop 1: no gradients, glows, glass" },
    schema: [],
  },
  create(context) {
    return scanStrings(context, (value, node) => {
      for (const [regex, what] of patterns) {
        if (regex.test(value)) {
          context.report({
            node,
            message: `anti-slop 1: ${what} is banned — use flat token fills and the shadow-xs/sm/md/lg scale`,
          });
        }
      }
    });
  },
};
