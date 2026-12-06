// anti-slop enforcement — SPEC-UIUX §1c (normative): "A build failing any
// check is not demo-eligible." One rule per bound check:
//
//   1  no-gradients      gradients / glows / glass
//   3  (fonts)           unit-tested in tests/fe/02-tokens.test.ts (mono + grotesk, no Inter)
//   4  no-offscale-shape radii from {chip, control, card, sheet} tokens; shadow-xs/sm/md/lg only
//   5  no-raw-color      colour only through token utilities / var(--token)
//   7  no-transition-all transition: all banned (+ reduced-motion override test)
//   8  no-emoji          no emoji; icons from lucide-react only
//
// Scope: product UI code (app/, components/). tests/ and this directory are
// out of scope — tests/fe/fixtures/gradient-div.tsx deliberately violates
// rule 1 and is the fixture 02-tokens.test.ts lints in-process.
import tsParser from "typescript-eslint";
import noGradients from "./no-gradients.mjs";
import noOffscaleShape from "./no-offscale-shape.mjs";
import noRawColor from "./no-raw-color.mjs";
import noTransitionAll from "./no-transition-all.mjs";
import noEmoji from "./no-emoji.mjs";

const plugin = {
  meta: { name: "anti-slop", version: "0.1.0" },
  rules: {
    "no-gradients": noGradients,
    "no-offscale-shape": noOffscaleShape,
    "no-raw-color": noRawColor,
    "no-transition-all": noTransitionAll,
    "no-emoji": noEmoji,
  },
};

const config = {
  files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}"],
  plugins: { "anti-slop": plugin },
  languageOptions: {
    parser: tsParser.parser,
    parserOptions: { ecmaFeatures: { jsx: true }, sourceType: "module" },
  },
  rules: {
    "anti-slop/no-gradients": "error",
    "anti-slop/no-offscale-shape": "error",
    "anti-slop/no-raw-color": "error",
    "anti-slop/no-transition-all": "error",
    "anti-slop/no-emoji": "error",
  },
};

export default config;
