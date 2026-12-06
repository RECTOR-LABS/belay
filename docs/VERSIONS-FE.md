# VERSIONS-FE

Frontend tooling versions, pinned as installed in this worktree (Plan 3).

| Tool | Version | Installed | Notes |
|---|---|---|---|
| Playwright (@playwright/test) | 1.65.2 | 2026-12-06 (Plan 3 Task 1) | devDependency; tests in `tests/fe/`; chromium browser binary installed |
| lucide-react | 1.88.0 | 2026-12-06 (Plan 3 Task 1) | the one line-icon set (anti-slop 8) |
| eslint | 9.39.5 | 2026-12-06 (Plan 3 Task 2) | devDependency; ESLint CLI flat config (`eslint.config.mjs`) — Next 16 removed `next lint` |
| eslint-config-next | 16.5.0 | 2026-12-06 (Plan 3 Task 2) | devDependency; core-web-vitals rule set |
| typescript-eslint | 8.74.0 | 2026-12-06 (Plan 3 Task 2) | devDependency; TS parser for the anti-slop rules |
| tw-animate-css | 1.4.0 | 2026-12-06 (Plan 3 Task 2) | devDependency; `animate-in/out` utilities used by vendored sheet/tooltip |
| shadcn CLI | 4.24.1 | 2026-12-06 (Plan 3 Task 2) | run via npx; `components.json` pins `style: "new-york"` (the new-york-v4 registry) |
| recharts | 3.8.0 | 2026-12-06 (Plan 3 Task 2) | dependency; pinned by the chart registry item |
| cn | 0.5.2 | 2026-12-06 (Plan 3 Task 2) | dependency; shadcn's cn helper (the `cn` npm package — no `lib/utils.ts`) |
| radix-ui | 1.8.2 | 2026-12-06 (Plan 3 Task 2) | dependency; consolidated Radix primitives |
| class-variance-authority | 0.7.1 | 2026-12-06 (Plan 3 Task 2) | dependency; variant atoms for vendored components |

## Rulings and deviations (appended — 2026-12-06, Plan 3 Task 2)

- **Component dual-home rule (P3-T1 review ruling, documented here per dispatch):** `components/fe/` is the home of shell components built in Task 1 (TopBar, StatusLine); `components/` root is reserved for plan-pinned signature components from later tasks; vendored shadcn primitives live in `components/ui/`, registry hooks in `hooks/` — the shadcn defaults, kept.
- **Verified set installed:** `button`, `chart`, `sidebar` from the new-york-v4 registry; their registry dependencies came with them (`card`, `separator`, `sheet`, `tooltip`, `input`, `skeleton`, `hooks/use-mobile`). No other components were installed.
- **Naming deviation (accent slot):** shadcn's hover-fill slot `accent` collides with our §10 accent (rope orange — CTAs, focus rings, links only). `--color-accent` stays rope orange; shadcn hover fills were re-pointed to the neutral step `bg-surface-raised hover:text-text` in the vendored components. shadcn's `primary` maps to the rope accent (`bg-primary` = CTA orange), `destructive` to `--risk-high`.
- **Vendored-component patches (kept minimal, recorded here):** `button` transition-all → transition-colors and `text-white` → `text-destructive-foreground`; `sidebar` transition-all → transition-[right,left,transform], ease-linear → ease-standard (one easing, §10), ring-shadows → `ring-1 ring-sidebar-border` utilities, and the SidebarMenuSkeleton random width (50–90%, `Math.random` at render — a react-hooks/purity violation) → fixed `50%` (skeletons reserve exact boxes, SPEC-UIUX state matrix); `sheet` `bg-black/50` → `bg-background/50`; `chart`/`tooltip` `rounded-[2px]` → `rounded-chip`, chart tooltip `shadow-xl` → `shadow-sm`.
- **Registry palette rejected:** the shadcn installer injected an `hsl()` sidebar palette into `:root` plus a `.dark` block; both removed — the spine is the only palette (anti-slop 5), sidebar slots are `@theme inline` aliases onto it.
- **Fix round 1 (review findings, same day):** completed the vendored re-pointing missed in the first pass — `skeleton` `bg-accent` → `bg-surface-raised` (the accent slot is rope orange here; skeletons are not CTAs); the three remaining sidebar `ease-linear` and the sheet `ease-in-out` → `ease-standard` (one easing, §10); sidebar `duration-200` ×3 and sheet open `duration-500` → `duration-300` (150/300 ms only, §10 — panel/sheet transitions).
- **Fix round 2 (review findings, same day):** added the §10 control-height tokens `--control-sm/md/lg` (32/40/48 px, exposed as `h-control-*`/`size-control-*` via the `--spacing-control-*` theme keys) and re-pointed the vendored defaults: button sizes (default→md 40, sm/xs→sm 32, lg→lg 48, icon sizes matching), input → md 40. Skeleton's stock `animate-pulse` (2 s, its own easing) re-pointed to the §10 pulse via `--animate-pulse: pulse-standard 1.2s var(--ease-standard) infinite` (opacity-only keyframes; the reduced-motion override still clamps it). Sheet close button `rounded-xs` → `rounded-chip`. Lint gate widened to `hooks/`, which surfaced `react-hooks/set-state-in-effect` in the registry `use-mobile` hook — rewritten with `useSyncExternalStore` (no effect-setState cascade; server snapshot defaults desktop). The 14-rule mapping below is the durable home for rule-check coverage.

## Anti-slop check coverage (SPEC-UIUX §1c — all 14 rules; durable home, appended 2026-12-06)

| # | Rule | Check |
|---|---|---|
| 1 | No gradients, glows, glass | lint rule `anti-slop/no-gradients` (gate: `npm run lint`) |
| 2 | No uniform card grids | design review — no KPI-grid primitive installed; stats render as one `RopeStrip` |
| 3 | No default Inter | unit test — `tests/fe/02-tokens.test.ts` font pairing (JetBrains Mono + Space Grotesk, no Inter) |
| 4 | One radius intent, one shadow scale | lint rule `anti-slop/no-offscale-shape` |
| 5 | Palette, not a brand default | lint rule `anti-slop/no-raw-color` (the spine in `app/globals.css` is the only colour source) |
| 6 | Density grid | control heights are tokens (`--control-sm/md/lg`) consumed by vendored defaults; spacing stays on the rem scale — remaining manual check: spacing audit at design review |
| 7 | Motion rules | lint rule `anti-slop/no-transition-all`; unit test — reduced-motion override; single easing/durations live in tokens (`--ease-standard`, 150/300 ms, `--animate-pulse`) |
| 8 | One icon set, no emoji | lint rule `anti-slop/no-emoji`; lucide-react is the only icon dependency |
| 9 | Visible focus everywhere | design review — vendored components carry focus-visible rings; axe focus audit in the later tasks' Playwright suite |
| 10 | Plain language first | Playwright first-paint text assertion vs §11 copy deck (later journey task) |
| 11 | No modal wall / empty first paint | Playwright first-paint with no wallet installed (later journey task) |
| 12 | Errors are words, details folded | component contract tests per SPEC-FE §5 (later task) |
| 13 | No marketing patterns in the product | route review checklist + snapshot diff (demo-invariant tests, later task) |
| 14 | One signature moment | design review; "Before you arm" pinned at 0:20–0:50 by the storyboard |
