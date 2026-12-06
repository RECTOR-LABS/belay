// anti-slop 4 (SPEC-UIUX §1c): one radius intent, one shadow scale — radii
// only from the {chip 2, control 3, card 4, sheet 6} px tokens (rounded-chip/
// control/card/sheet), shadows only from the named shadow-xs/sm/md/lg scale.
// No arbitrary `rounded-[…]`/`shadow-[…]`, no off-scale named steps.
import { scanStrings } from "./_scan.mjs";

const patterns = [
  [/\brounded(?:-(?:t|b|l|r|tl|tr|bl|br|s|e|ss|se|es|ee))?-\[/, "arbitrary radius — use rounded-chip/control/card/sheet"],
  [/border(?:-(?:top|bottom|left|right|start|end))?-radius\s*:\s*(?!var\(--radius-(?:chip|control|card|sheet)\))/, "literal border-radius — use a radius token"],
  [/\bshadow-(?:2xs|xl|2xl|inner)\b/, "shadow off the xs/sm/md/lg scale"],
  [/\bshadow-\[/, "arbitrary shadow — use shadow-xs/sm/md/lg"],
];

export default {
  meta: {
    type: "problem",
    docs: { description: "anti-slop 4: radius/shadow values only from the token scales" },
    schema: [],
  },
  create(context) {
    return scanStrings(context, (value, node) => {
      for (const [regex, remedy] of patterns) {
        if (regex.test(value)) {
          context.report({
            node,
            message: `anti-slop 4: ${remedy}`,
          });
        }
      }
    });
  },
};
