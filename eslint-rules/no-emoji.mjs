// anti-slop 8 (SPEC-UIUX §1c): one line-icon set (Lucide), no emoji anywhere
// in product UI, including rendered logs.
import { scanStrings } from "./_scan.mjs";

// Emoji blocks + variation selector-16; deliberately narrower than the full
// "symbol" unicode ranges so legitimate UI glyphs (— · → ↑ ↓) stay legal.
const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u;

export default {
  meta: {
    type: "problem",
    docs: { description: "anti-slop 8: no emoji in product UI" },
    schema: [],
  },
  create(context) {
    return scanStrings(context, (value, node) => {
      if (emoji.test(value)) {
        context.report({
          node,
          message: "anti-slop 8: no emoji — icons come from lucide-react only",
        });
      }
    });
  },
};
