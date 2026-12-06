// anti-slop 7 (SPEC-UIUX §1c): motion rules — 150/300 ms only, one easing,
// transform/opacity only. `transition: all` animates layout properties and is
// banned; declare the properties you animate (transition-colors, -opacity, …).
import { scanStrings } from "./_scan.mjs";

const patterns = [
  [/\btransition-all\b/, "transition-all — declare the properties (transition-colors, transition-opacity, …)"],
  [/transition\s*:\s*all/, "transition: all — declare the properties"],
];

export default {
  meta: {
    type: "problem",
    docs: { description: "anti-slop 7: transition: all banned" },
    schema: [],
  },
  create(context) {
    return scanStrings(context, (value, node) => {
      for (const [regex, remedy] of patterns) {
        if (regex.test(value)) {
          context.report({ node, message: `anti-slop 7: ${remedy}` });
        }
      }
    });
  },
};
