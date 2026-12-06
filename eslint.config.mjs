import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import antiSlop from "./eslint-rules/anti-slop.mjs";

const eslintConfig = defineConfig([
  ...nextVitals,
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "tests/**",
    "eslint-rules/**",
  ]),
  antiSlop,
]);

export default eslintConfig;
