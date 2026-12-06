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
