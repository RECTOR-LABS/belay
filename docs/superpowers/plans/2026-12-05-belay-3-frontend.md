# Belay Plan 3 — Frontend (Instrument UI on Next.js + shadcn/ui)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement SPEC-FE + SPEC-UIUX — the twelve-route instrument UI (one-column, dark-only), the taxonomy-driven state machine, the 16-row fetch contract, the signature components with honest-copy rendering, production CSP, and the demo build invariants as tests.

**Architecture:** Next.js 16 App Router, server components for initial fetches + client components for the live surface; shadcn/ui `new-york-v4` over Radix on Tailwind CSS v4; a single client store driven by SPEC-BE taxonomy state (never timers); Zod-parsed fetch layer with transport-only retry and cursor-resuming SSE; Playwright for the demo invariants and axe for accessibility.

**Tech Stack:** Next.js 16, React 19, Tailwind CSS v4, shadcn/ui (new-york-v4), Radix primitives, `lightweight-charts 5.3.0` (only if the what-if ladder needs it — implementer's call, record in `docs/VERSIONS-FE.md`), Zod (Plan 2's shared schemas), Playwright, `@axe-core/playwright`.

**Spec:** `docs/SPEC-FE.md` (routes §2, state machine §3, fetch contracts §4, components §5, states §6, failures §7, rendering §8, a11y §9, perf §10, tests §11, demo invariants §12, CSP §13), `docs/SPEC-UIUX.md` (principles §1, tokens §1a/§10, brand §1b, anti-slop §1c, IA §2, flows §3, screens §4, honesty object §5, copy deck §11), `docs/SPEC-BE.md` §8 (the API contract consumed verbatim). This plan pins files, component names, test names.

**Precondition:** Plan 2's API serving contract-shaped responses (fixtures acceptable during development).

## Global Constraints

- Routes EXACTLY SPEC-UIUX §2's twelve — "no other routes" is a build failure test (§12). Route files live under `app/` mirroring the table one-to-one.
- State machine transitions ONLY from receipts/events/taxonomy state — never timers (SPEC-FE §3). The SSE client schedules its own reconnect at 700 s (F-2) — that fixed schedule is the one permitted timer.
- Design tokens: dark-only (U-2), rope orange `oklch(0.66 0.19 35)` accent, JetBrains Mono for numerals + Space Grotesk headings, radii 2–6 px, control heights 32/40/48 px, motion 150/300 ms with `prefers-reduced-motion` static rendering (SPEC-UIUX §1a/§10). Green/red reserved for PnL and side — never status.
- The 14 anti-slop rules (SPEC-UIUX §1c) are normative and checkable: each gets a lint rule, unit test, or design-review checklist entry in Task 2.
- Honesty copy verbatim from SPEC-UIUX §11 (S-10 family): "stops adding risk after $X lost today", never "lose at most $X"; `Modelled` chip on every computed number; as-of chip adjacent to every number (absence = build failure, §12); fork chip when `network: "mainnet-fork"`; venue-finding null wording; the keeps-losing line.
- Client never builds or submits a transaction: signature prompts are renderers over `POST /api/{delegate,orders,account}/build` + `POST /api/orders/submit` (F-5 resolution). CSP `connect-src` carries no venue origin (SPEC-FE §13).
- Repo rules: 2-space indent, Lucide icons only (no emoji), no TODO/FIXME/HACK, no AI attribution, one commit per task, tests per task.

## Review Focus

1. **A page reload mid-arming** must land on the same step from `?step=3` with data refetched — the completed Before-you-arm card never depends on having watched the animation — pinned in Task 6's `reload_mid_flow_restores_step`.
2. **`outcome: unknown` receipt** must render the literal word + signature link, never guessed — pinned in Task 5's `unknown_outcome_renders_literally`.
3. **StaleBaseline while the user is armed** must swap the rope meter to the banner with the one-signature refresh CTA, not a spinner — pinned in Task 5's `stale_baseline_swaps_to_banner`.
4. **The tripwire banner vs refusal rows**: a `VenueTripwire` event updates the status line AND lands a first-class refusal row — one event, two surfaces, no duplication — pinned in Task 7's `tripwire_event_updates_both_surfaces_once`.
5. **Wallet absent** (judge's first 30 seconds, no-provider context) — landing still renders the live demo instrument with exactly one obvious CTA — pinned in Task 6's `no_wallet_landing_renders_demo_instrument`.

---

### Task 1: Route scaffolds + shell

**Files:**
- Create: `app/layout.tsx` (tokens, fonts, top bar), `app/page.tsx` (`/`), `app/connect/page.tsx`, `app/account/new/page.tsx`, `app/setup/rope/page.tsx`, `app/setup/limits/page.tsx`, `app/setup/confirm/page.tsx`, `app/armed/page.tsx`, `app/activity/page.tsx`, `app/activity/[id]/page.tsx`, `app/agents/page.tsx`, `app/replay/page.tsx`, `app/not-found.tsx`, `app/error.tsx` (404/500 per §2 row 12)
- Test: `tests/fe/01-routes.test.ts` (Playwright: all twelve render; a thirteenth route 404s)

**Interfaces:**
- Produces: `TopBar` (wordmark, `StatusLine`, wallet control), `StatusLine` (stream health, as-of, fork chip, beta chip) component contract per SPEC-FE §5.

- [ ] **Step 1: Failing test** — route table test: twelve URLs render their screen heading; `/nope` → 404 page (Review: "no other routes").
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement shells with stub bodies + top bar. **Step 4:** PASS. **Step 5:** Commit — `feat: twelve-route shell with status line (SPEC-UIUX §2)`.

### Task 2: Tokens, fonts, anti-slop enforcement

**Files:**
- Create: `app/globals.css` (token layer per SPEC-UIUX §10 tables), `docs/VERSIONS-FE.md`, `eslint-rules/no-gradients.mjs` (custom lint: gradients/glow/glass), `tests/fe/02-tokens.test.ts`
- Modify: `app/layout.tsx` (fonts)

**Interfaces:**
- Produces: CSS variables `--accent`, `--surface-0..3`, `--text-0..2`, `--risk-low|med|high`, `--pnl-pos|neg`; `prefers-reduced-motion` global override; lint config wired.

- [ ] **Step 1: Failing tests** — contrast snapshot of token pairs ≥ 4.5:1 (computed, FV-3 resolution at build); lint rule flags a gradient div (fixture component) and passes clean components; reduced-motion media query present.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement tokens + lint + install the verified shadcn set (`button`, `chart`, `sidebar` verified; others per UV-2 at install — record any naming deviations in VERSIONS-FE.md). **Step 4:** PASS. **Step 5:** Commit — `feat: token system with anti-slop enforcement (SPEC-UIUX §1c)`.

### Task 3: Client store + state machine (SPEC-FE §3)

**Files:**
- Create: `lib/store.ts` (taxonomy-driven store: `dispatch(receipt|event)` only), `lib/machine.ts` (`a → b → c` table from §3, transitions per SPEC-BE enums)
- Test: `tests/fe/03-machine.test.ts` (unit, no rendering)

**Interfaces:**
- Produces: `store.dispatch(input: Receipt | StreamEvent | Snapshot)`; `store.state` selector; every transition from §3's table including `killed → armed (POST /api/policy rearm)` and `armed → reduce_only (tripwire event)`; illegal transitions are no-ops that log (never throw UI).

- [ ] **Step 1: Failing tests** — every §3 transition row; `never_transitions_on_timer` (advance fake clock 10 min with no input → state unchanged); `illegal_transition_is_noop`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: taxonomy-driven state machine, never timers (SPEC-FE §3)`.

### Task 4: Fetch layer — 16-row contract + SSE client

**Files:**
- Create: `lib/api.ts` (one function per SPEC-FE §4 row, Zod-parsed at the boundary, transport-only retry ≤ 3 exp backoff), `lib/sse.ts` (700 s scheduled reconnect, `Last-Event-ID`, missing-message detector forcing `/api/events` gap-fill — patterns re-implemented from `07-arch/v4-web.md`, never copied)
- Test: `tests/fe/04-fetch.test.ts` (contract fixtures per state from SPEC-BE §8 examples)

**Interfaces:**
- Consumes: Plan 2 shared schemas. Produces: `api.state()`, `api.positions()`, `api.delegateBuild(mode, rope?)`, `api.orderBuild(intent)`, … one per row; `sse.connect(policy, onEvent)` with cursor bookkeeping.

- [ ] **Step 1: Failing tests** — `schema_violation_does_not_retry_renders_per_failure_ux`; `network_error_retries_three_then_fails`; `sse_reconnects_at_700s_and_gap_fills`; `page_reload_without_last_event_id_resumes_from_now`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: fetch layer and cursor-resuming sse client (SPEC-FE §4)`.

### Task 5: Signature components (SPEC-FE §5)

**Files:**
- Create: `components/before-you-arm.tsx`, `components/rope-meter.tsx`, `components/leverage-meter.tsx`, `components/refusal-row.tsx`, `components/evidence-drawer.tsx`, `components/as-of-chip.tsx`, `components/fork-chip.tsx`, `components/what-if-ladder.tsx`
- Test: `tests/fe/05-components.test.ts` (render per state via fixtures)

**Interfaces:**
- Consumes: Task 3 store, Task 4 api. Produces: exact props from §5 — `BeforeYouArm{rope, positions, state: resolving|assembled, onArm, arming}` (80 ms staggered resolve; static under reduced-motion; `arming` is a status line, not a spinner); `RopeMeter{lostTodayUsd, dailyLossLimitUsd, asOf, baseline}` (text-first "$38 of $50 used today"; `baseline.fresh = false` swaps to the StaleBaseline banner + refresh CTA); `RefusalRow` (plain words + typed enum + Details disclosure with program-log excerpt + signature; never toast-only); `EvidenceDrawer` (§8.2 receipts, checks table, explorer link mainnet-only — fork renders raw signature + slot + "fork transaction — verify via the replay manifest"); `AsOfChip` (absence = §12 build failure).

- [ ] **Step 1: Failing tests** — per component: state matrix renders (resolving/assembled/arming/failed); `stale_baseline_swaps_to_banner` (Review Focus #3); `unknown_outcome_renders_literally` (Review Focus #2); `fork_signature_has_no_explorer_link`; `missing_as_of_chip_fails_build` (test asserting the §12 invariant helper).
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: signature components with honesty rendering (SPEC-FE §5)`.

### Task 6: Journey screens — landing, connect, account/new, setup ×3

**Files:**
- Modify: the five route bodies from Task 1
- Create: `components/demo-instrument.tsx` (`?demo=1` demo Guardian), `components/paste-preview.tsx`, `components/setup-steps.tsx`
- Test: `tests/fe/06-journey.test.ts` (Playwright)

**Interfaces:**
- Consumes: Tasks 2–5. Produces: landing with the live demo instrument, no wallet needed (`no_wallet_landing_renders_demo_instrument`, Review Focus #5, Playwright no-provider context); paste-preview via `GET /api/account?authority=` with the honest empty; `/account/new` via row 16; setup steps 1–3 with `?step=` deep links.

- [ ] **Step 1: Failing tests** — the five above + `reload_mid_flow_restores_step` (Review Focus #1) + `setup_cta_disabled_with_reason` while checks incomplete.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: arming journey screens with demo instrument (SPEC-UIUX §3)`.

### Task 7: Live surfaces — armed, activity, activity/[id], agents, replay

**Files:**
- Modify: the five route bodies
- Create: `components/armed-surface.tsx` (rope strip, meters, position row, log), `components/activity-log.tsx`, `components/agent-allowlist.tsx`, `components/replay-viewer.tsx`
- Test: `tests/fe/07-live.test.ts` (Playwright + fixture SSE)

**Interfaces:**
- Consumes: everything above. Produces: `/armed` one live screen (owner controls Reduce-only / Kill switch / Revoke as one-tap-one-signature renderers; `?event=<id>` highlight); `/activity` refusals first-class + filters; drawer route; agents allowlist add/revoke; replay read-only with `?run=&beat=`.

- [ ] **Step 1: Failing tests** — `tripwire_event_updates_both_surfaces_once` (Review Focus #4); `kill_switch_receipt_sets_killed`; `post_kill_agent_order_renders_unauthorizedagent_row` + verbatim copy "your wallet keeps full control" asserted; `activity_empty_is_honest` ("No refusals. Every order signed through the guardian passed the rope."); `replay_is_read_only`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: live surfaces with owner controls and honest activity (SPEC-FE §7)`.

### Task 8: A11y, CSP, demo invariants

**Files:**
- Create: `middleware.ts` (CSP nonce + policy per §13), `tests/fe/08-a11y.spec.ts`, `tests/fe/09-demo.spec.ts` (the judge-path Playwright run)
- Modify: any routes flagged by axe

**Interfaces:**
- Produces: WCAG 2.1 AA pass (axe + keyboard walkthrough per §9); CSP with per-directive rationale (§13: `script-src 'strict-dynamic'+nonce`, `style-src 'unsafe-inline'`, `connect-src` our API + F-3 RPC origin only, `frame-ancestors/object-src/base-uri` locks); demo invariant suite (§12: no-wallet landing, before-you-arm CTA copy "1 transaction · 1 signature", 10× refusal row with `LeverageCapExceeded` + program log behind Details, 3× fill receipt with two signatures, withdrawal venue rejection, kill receipt, agreement beat both reads).

- [ ] **Step 1: Failing tests** — axe zero violations on all twelve routes; keyboard-only path completes judge journey; CSP header present + console-error watch zero violations; the §12 invariant list verbatim (SPEC-FE §12 numbered assertions).
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement fixes (middleware, focus traps, alt text). **Step 4:** PASS. **Step 5:** Commit — `feat: a11y, production csp, and demo build invariants as tests (SPEC-FE §9, §12, §13)`.

## Self-Review

1. **Spec coverage:** SPEC-FE §1–§13 → Tasks 1–8 in order; SPEC-UIUX §1a/§10 → T2, §2 → T1, §3 → T6, §4 → T1/T6/T7, §5/§6 → T5/T7, §7 → T5, §9 → T8, §11 → asserted verbatim in T5/T7, §10 budgets → T4 reconnect + T8 perf smoke (First-paint invariant asserted in T6 landing test). Screens read-list dispositions carry over from SPEC-UIUX.
2. **Step scan:** one writable thing per step; no TBD lines.
3. **Type consistency:** component props match §5 verbatim; api function names match §4 row calls; store transition names match §3.
4. **Review Focus:** all five pinned (T6, T5, T5, T7, T6).
5. **Proportion:** signatures, test names, verbatim copy assertions — no component transcripts.
