// Task 2 (Plan 3): the token spine, contrast snapshot, anti-slop lint rules,
// reduced-motion override and the font pairing — SPEC-UIUX §1a/§1c/§10.
// Contrast is computed at build (FV-3): oklch → sRGB math runs directly on the
// committed token file, no browser or CSS engine involved.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { Linter } from "eslint";
import type { Linter as LinterTypes } from "eslint";
import antiSlopRaw from "../../eslint-rules/anti-slop.mjs";

// eslint-rules/anti-slop.mjs is plain JS — ESLint's own flat-config type applies.
const antiSlop = antiSlopRaw as unknown as LinterTypes.Config;

const here = (p: string) => new URL(`../../${p}`, import.meta.url);
const css = readFileSync(here("app/globals.css"), "utf8");

// --- oklch → linear sRGB → WCAG contrast (pure math, no deps) ---------------

type Ok = { l: number; c: number; h: number; alpha: number };
type Lin = [number, number, number];

function parseOklch(s: string): Ok | undefined {
  const m = s.match(/^oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/i);
  return m
    ? {
        l: Number(m[1]),
        c: Number(m[2]),
        h: Number(m[3]),
        alpha: m[4] === undefined ? 1 : Number(m[4]),
      }
    : undefined;
}

// OKLab → LMS′ → linear sRGB (Björn Ottosson's reference matrices), gamut-clipped.
function linearOf({ l, c, h }: Ok): Lin {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const [lm, mm, sm] = [l_ ** 3, m_ ** 3, s_ ** 3];
  const clip = (x: number) => Math.min(1, Math.max(0, x));
  return [
    clip(4.0767416621 * lm - 3.3077115913 * mm + 0.2309699292 * sm),
    clip(-1.2684380046 * lm + 2.6097574011 * mm - 0.3413193965 * sm),
    clip(-0.0041960863 * lm - 0.7034186147 * mm + 1.707614701 * sm),
  ];
}

// WCAG relative luminance (operates on linear channels).
function luminance(lin: Lin): number {
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
}

// Alpha composite `top` over `under` in linear light.
function compositeOver(top: Ok, under: Ok): Lin {
  const t = linearOf(top);
  const u = linearOf(under);
  return [0, 1, 2].map((i) => t[i]! * top.alpha + u[i]! * (1 - top.alpha)) as Lin;
}

function contrastRatio(fg: Lin, bg: Lin): number {
  const lf = luminance(fg);
  const lb = luminance(bg);
  const [hi, lo] = lf >= lb ? [lf, lb] : [lb, lf];
  return (hi + 0.05) / (lo + 0.05);
}

// --- token file ------------------------------------------------------------

const decls = new Map<string, string>();
for (const m of css.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) {
  decls.set(m[1]!, m[2]!.trim());
}

function token(name: string): Ok {
  let raw = decls.get(name);
  const seen = new Set<string>();
  while (raw && !parseOklch(raw)) {
    const ref = raw.match(/^var\(--([a-z0-9-]+)\)$/);
    if (!ref || seen.has(ref[1]!)) break;
    seen.add(ref[1]!);
    raw = decls.get(ref[1]!);
  }
  const colour = raw ? parseOklch(raw) : undefined;
  expect(colour, `--${name} must resolve to an oklch() token, got: ${raw}`).toBeTruthy();
  return colour!;
}

test("token spine exposes the Plan 3 interface variables (dark-only)", () => {
  const required = [
    "accent",
    "risk-low",
    "risk-medium",
    "risk-high",
    "pnl-pos",
    "pnl-neg",
    "chart-price",
    "chart-liquidation",
    "chart-limit-band",
    "chart-baseline",
    "chart-pnl-pos",
    "chart-pnl-neg",
    "shadow-xs",
    "shadow-sm",
    "shadow-md",
    "shadow-lg",
    "radius-chip",
    "radius-control",
    "radius-card",
    "radius-sheet",
    "control-sm",
    "control-md",
    "control-lg",
    "ease-standard",
    "text-h1",
    "text-label",
    "text-micro",
  ];
  const missing = required.filter((n) => !decls.has(n));
  expect(missing, "missing tokens").toEqual([]);
  // U-2: dark-default only — no light theme block anywhere in the token file.
  expect(css).not.toMatch(/\.light|:root:not\(\.dark\)/);
});

// [foreground, background, floor, spec line] — text-faint is excluded: §10
// reserves it for disabled text, which WCAG exempts.
const floors: Array<[fg: string, bg: string, min: number, why: string]> = [
  ["text", "background", 12, "§10 primary text ≥ 12:1"],
  ["text", "surface", 12, "primary text on panels"],
  ["text", "surface-raised", 12, "primary text on raised controls"],
  ["text", "overlay", 12, "primary text on sheets"],
  ["text-secondary", "background", 7, "§10 body text ≥ 7:1"],
  ["text-secondary", "surface", 7, "body text on panels"],
  ["text-muted", "background", 4.5, "§10 labels ≥ 4.5:1"],
  ["text-muted", "surface", 4.5, "labels on panels"],
  ["accent-ink", "accent", 4.5, "§10: accent-ink is ≥ 4.5:1 text on accent"],
  ["pnl-pos", "background", 4.5, "PnL text on page"],
  ["pnl-pos", "surface", 4.5, "PnL text on panels"],
  ["pnl-neg", "background", 4.5, "PnL text on page"],
  ["pnl-neg", "surface", 4.5, "PnL text on panels"],
  ["risk-low", "background", 4.5, "risk text/chips"],
  ["risk-medium", "background", 4.5, "fork/warning chips"],
  ["risk-high", "background", 4.5, "tripwire/liquidation text"],
];

test("contrast snapshot: every §10 text pair meets its floor", () => {
  const snapshot = floors.map(([fg, bg, min, why]) => ({
    pair: `--${fg} on --${bg}`,
    ratio: Math.round(contrastRatio(linearOf(token(fg)), linearOf(token(bg))) * 100) / 100,
    min,
    why,
  }));
  const failing = snapshot.filter((r) => r.ratio < r.min);
  expect(
    failing,
    `below floor:\n${snapshot.map((r) => `${r.pair}: ${r.ratio} (min ${r.min}) — ${r.why}`).join("\n")}`,
  ).toEqual([]);
});

// The fork chip (status line): text-risk-medium on bg-accent-subtle, which is
// the accent at 14% composited over the page background.
test("fork chip pairing: risk-medium on accent-subtle-over-background ≥ 4.5", () => {
  const chipFill = compositeOver({ ...token("accent"), alpha: 0.14 }, token("background"));
  const ratio = contrastRatio(linearOf(token("risk-medium")), chipFill);
  expect(Math.round(ratio * 100) / 100).toBeGreaterThanOrEqual(4.5);
});

// --- anti-slop lint rules (SPEC-UIUX §1c 1, 4, 5, 7, 8) --------------------

function lint(src: string, filename = "fixture.tsx"): string[] {
  const linter = new Linter({ configType: "flat" });
  // The gate config scopes to app/components by path; in-process linting has
  // no such path and ESLint's flat matcher needs the extensions declared for
  // virtual filenames, so re-scope to every ts/tsx file with identical rules.
  const config = { ...antiSlop, files: ["**/*.ts", "**/*.tsx"] };
  return linter.verify(src, [config], filename).map((m) => `${m.ruleId}: ${m.message}`);
}

test("no-gradients flags a gradient/glow/glass fixture and passes clean components", () => {
  const fixture = readFileSync(here("tests/fe/fixtures/gradient-div.tsx"), "utf8");
  const gradientFlags = lint(fixture).filter((m) =>
    m.startsWith("anti-slop/no-gradients"),
  );
  expect(gradientFlags.length, gradientFlags.join("\n")).toBeGreaterThanOrEqual(3);

  for (const clean of [
    "components/fe/status-line.tsx",
    "components/ui/button.tsx",
    "components/ui/sidebar.tsx",
  ]) {
    const messages = lint(readFileSync(here(clean), "utf8"), clean);
    expect(messages, `${clean}:\n${messages.join("\n")}`).toEqual([]);
  }
});

test("each anti-slop rule fires on its own violation", () => {
  expect(
    lint(`export default () => <div className="bg-linear-to-r from-red-500" />;`).join(" "),
  ).toContain("anti-slop/no-gradients");
  expect(
    lint(`export default () => <div style={{ background: "radial-gradient(circle, red, blue)" }} />;`).join(" "),
  ).toContain("anti-slop/no-gradients");
  expect(
    lint(`export default () => <div className="bg-red-500 text-white" />;`).join(" "),
  ).toContain("anti-slop/no-raw-color");
  expect(
    lint(`export default () => <div style={{ color: "#ff0000" }} />;`).join(" "),
  ).toContain("anti-slop/no-raw-color");
  expect(
    lint(`export default () => <div className="rounded-[7px]" />;`).join(" "),
  ).toContain("anti-slop/no-offscale-shape");
  expect(
    lint(`export default () => <div className="shadow-xl" />;`).join(" "),
  ).toContain("anti-slop/no-offscale-shape");
  expect(
    lint(`export default () => <div className="transition-all duration-150" />;`).join(" "),
  ).toContain("anti-slop/no-transition-all");
  expect(lint(`export const label = "arming 🚀 ready";`).join(" ")).toContain(
    "anti-slop/no-emoji",
  );
});

test("reduced-motion global override is present (anti-slop 7)", () => {
  const at = css.search(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  expect(at, "no prefers-reduced-motion block in app/globals.css").toBeGreaterThanOrEqual(0);
  const block = css.slice(at, css.indexOf("\n}", at));
  for (const prop of [
    "animation-duration",
    "animation-iteration-count",
    "transition-duration",
    "scroll-behavior",
  ]) {
    expect(block).toContain(prop);
  }
  expect(block).toMatch(/!important/);
});

test("fonts: JetBrains Mono for UI text and numerals, Space Grotesk headings, no Inter (anti-slop 3)", () => {
  const layout = readFileSync(here("app/layout.tsx"), "utf8");
  expect(layout).toContain("JetBrains_Mono");
  expect(layout).toContain("Space_Grotesk");
  expect(layout).toContain("--font-jetbrains-mono");
  expect(layout).toContain("--font-space-grotesk");
  expect(layout).not.toMatch(/Inter/);
});
