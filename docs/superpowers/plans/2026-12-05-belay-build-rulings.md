# Belay Build Rulings Register (Plans 1–3 execution)

> **Purpose:** The implementation plans' text is frozen as committed; execution surfaced conflicts between plan prose, the approved specs, and vendor reality. THIS FILE is the rulings of record for build execution. Implementer AND reviewer dispatches for Plans 2 and 3 MUST read this file; where plan text contradicts a ruling here, THE RULING WINS (each cites its authority). Spec-level tensions that need RECTOR's decision are listed in §R — they are NOT re-litigated during build; RECTOR sees them in the plan-end summary.
> Maintained by the build orchestrator. Source ledger: `.superpowers/sdd/` (gitignored); this file is the durable, committed copy.

## §A Binding execution rulings (build as ruled)

| # | Ruling | Authority / why |
|---|---|---|
| A1 | **Guardian orders are IOC-only.** No `PlaceLimitOrderDelegated` exists in phoenix-rise-ix 0.17; `OrderFlags` = {None, ReduceOnly}; delegated orders hardcode IOC. Market = band-bounded IOC; Limit = price-bounded IOC (never rests); `post_only` → `InvalidLimitArgs` abort. | Vendor source (phoenix-rise-ix 0.17 `cpi.rs`/`types.rs`), verified. |
| A2 | **Check chain order = PROGRAM-SPEC §3.9's table** (caller → trip_state → delegation → baseline → tripwire → daily-loss → market → caps → leverage → band → CPI). Plan prose ordering ("delegation → kill/trip_state", "daily-loss → tripwire") is superseded. | §3.9 is the [NORMATIVE] IDL. |
| A3 | **checks.rs landed signatures are the interface** (not the plan's pinned sketches): `ensure_caps(policy, margin_view_cents, notional_cents)` (no market param); `ensure_price_band(order, reference_price_bp, max_slippage_bp)`; `ensure_tripwire(oracle_price_account, mark_price_bp, market_stats)` (context arg per Task 6/7 precedent). | Reviewer-verified necessity (pinned sketches unimplementable / underspecified). |
| A4 | **Baseline freshness = OVERNIGHT GUARD.** The 60-minute leg applies ONLY inside the first UTC hour of the day; after that the promoted pre-midnight baseline serves the whole day. Anchor rule unchanged: baseline must be a pre-midnight snapshot; post-midnight snapshot NEVER becomes baseline; overnight move measured from the last pre-midnight snapshot. | SPEC-BE §5.4 known-answer rows (product intent) over the Global-Constraints one-liner; all pinned rows survive. |
| A5 | **Refusal transactions never write policy state — EXCEPT the order-path tripwire** (check 5): the one state-writing refusal (`trip_state → ReduceOnly` inside the successful tx). Consequence: the D-2 order_path snapshot is written AFTER all checks / before CPI, so refused orders write nothing. | §7 zero-state-refusal [NORMATIVE] vs D-2 letter — jointly unsatisfiable; safe half chosen. |
| A8 | **Receipt landings:** order-path and close-path fills = `Outcome::Unknown` until Task 10 authenticates CPI return data (S-4). Cancel receipts = `Outcome::Filled` per §3.11's own pinned receipt (invoke success is the evidence; §7 never-guess governs unconfirmed FILLS only). Cancel rows carry sentinel `side: Long` / `notional: 0` — consumers key by `risk_class`, never derive from side. | §5/§7 + Task 5/8 reviewer rulings. |
| A9 | **Band checks that are vacuous-by-construction are not fabricated.** Where an instruction's expected price is mark-derived (reduce_only_close, trip_close), the program-side band deviation is 0 by construction; the band is enforced in its enforceable form = the venue packet `price_in_ticks` bound (mark ∓ rope band). `band_breach_refused_once` pins: venue-packet bound + exactly ONE attempt, no in-program retry. | Task 8/9 §3.10/§3.13 readings + Task 8 reviewer ruling. |
| A10 | **Fixture oracle surface = the perp asset map** (no Pyth account exists in the fixture). §3.9's `oracle_price_account` maps to the perp asset map; prices/publish slots written via the fixture's `updateOraclePrices` (discriminant `a4000efa3ac61918`); `patchOracleTicks` (harness) enables divergence surgery. | Wire-level verification against phoenix-rise-accounts 0.17 layout. |
| A11 | **Error/event enums are append-only, never reorder** (Anchor abort codes and Borsh event variants are index-addressed; harness `REFUSAL_REASONS` lockstep). | Wire discipline. |
| A12 | **TREE FREEZE during review:** while a controller review of a task is in flight, the implementer's tree is frozen — no amends, no commits, no external-nit adoption; proposals go to the report; landing happens in a handed-back fix round. | Enforced after Task 4's mid-review amend invalidated an in-flight review. |
| A13 | **Permissionless exits need no policy write:** drop `#[account(mut)]` from `policy` on exit Accounts structs in a later touch (nothing writes it on exit paths). | Task 8 review (Minor). |

## §B First-day gap — OPERATIONAL RULING (A14)

A policy armed TODAY has `baseline = None` until the next UTC midnight promotion (+ snapshot): every risk-increasing order refuses `StaleBaseline` on day one. This follows from A4's anchor rule (post-midnight snapshots never become baseline). It is a REAL day-one product constraint, NOT a code bug.

**Ruling: keep the spec (option (a)), mitigate operationally:**
1. **Task 14 gate runner** must pre-seed the demo policy BEFORE the UTC day it exercises risk-increasing gates: arm + snapshot before 00:00 UTC and let the natural rollover promote (the fork validator stays alive through judging per the lab-run fork decision), or restore a pre-rolled policy account on the lab validator. Gate scripts must NOT rely on same-day arming for G-2/G-6.
2. **Demo runbook (Plan 2/3 + submission artifacts):** pre-arm the demo policy the day before the demo; day-one arming shows de-risk paths only (reduce-only/cancel always work) unless a rollover is staged.
3. **Plan 3 copy (fan-out):** the stale-baseline banner + refresh CTA (SPEC-FE:29 pin) must carry HONEST day-one copy — the refresh CTA cannot clear a same-day baseline (self-heal window is ~1h after UTC midnight promotion only; see §R-1). "De-risk now" remains always-true.
4. **§R-1 stays RECTOR's call** for the product fix (first-snapshot-after-arming = day-one baseline) — it re-pins Review Focus #2 and is NOT taken unilaterally.

## §C Fan-out to Plans 2 / 3 / Task 14 (plan text still says the superseded thing)

- **Plan 2 (backend):** `post_only` kind must be rejected/mapped PRE-chain with a typed outcome (never silently reach the program, A1). Cancel receipt rows: ignore `side`/`notional` (A8). Order-path + close fills = `Unknown` receipts until S-4 auth (Task 10) — the ledger must not display guessed fills (A8). Daemon keeper: trip_close retry is keeper-side (program retries nothing, A9).
- **Plan 3 (frontend):** drop the "Retry with post-only" remedy from the `SlippageBandExceeded` copy and any Playwright assertion on it (SPEC-FE:161 superseded by A1). Stale-baseline banner/CTA copy per §B.3. Honest-copy rules unchanged: "stops adding risk after $X lost today", fork labelled, agent-scoped.
- **Task 14 (gates):** G-2/G-6 pre-seeded policy per §B.1. Measure the [UNVERIFIED] oracle↔market binding: (a) which market-config field names the configured feed, (b) assert `oracle_price_account == configured feed` on order AND trip paths, (c) Phoenix-side stale-oracle acceptance rows (G-7). Gate runner must not assume LiteSVM clock control on the fork (wall-clock agave) — §B.1 is the mitigation.
- **Task 11 (§5.4 consolidation):** scenario rows land under A4's reading; the docs-pass list in `task-6-report.md` names the three normative lines the overnight-guard ruling supersedes (PROGRAM-SPEC §3.9 row 4 / SPEC-BE §6 S-11 row / plan Global Constraints line 20) — reconcile those lines in the sanitization pass, not now.

## §R RECTOR decision items (plan-end summary; not build-blocking)

1. **D-1 self-heal promise** (DESIGN-ADR:198, PROGRAM-SPEC:233): one-signature stale-baseline self-heal is unreachable except ~1h after UTC-midnight promotion (A4's anchor makes post-midnight snapshots never-promote). Options: (a) accept the ~1h/day window (docs wording passes at sanitization), or (b) redefine promotion/freshness — re-pins Review Focus #2 (§B.4 product variant included).
2. **D-2 write timing** (§3.9/plan prose "snapshot before checks"): order_path snapshot written after checks / before CPI because refusals must stay zero-state (A5). Docs wording to reconcile at sanitization.
3. **post_only support** is a PRODUCT DECISION (A1): requires a Phoenix vendor surface (delegated resting/post-only orders) or a custody-model change. Until then: `post_only` = typed abort; FE copy per §C.
4. **PolicySnapshot trip-direction tension** (Task 4): `PolicyTransition.previous/new` carry identical rope snapshots; §3.6's annotation wants trip direction (killed|reduce_only → armed). Fix = widen PolicySnapshot = spec amendment; RECTOR decides whether the wire event needs the direction (the ledger/BE can derive it from transition pairs).
5. **First-day product gap** (§B): if RECTOR wants same-day trading after arming, that is §R-1(b) — a spec change, not an ops patch.

## §D Deferred-minors index (triage at whole-branch review)

Task 1: spawnSync timeout; anchor test validator boot; litesvm caret pin. Task 2: resolveErrorName Custom fallback. Task 3: §3.1 check order prose; double-init field lists; revoke CPI slice dead meta; error.rs order comment. Task 4: capacity/empty-allowlist branch tests; PolicySnapshot direction (→ §R-4). Task 5: leverage fixture magnitudes; scale-step floor residue (<1 tick); OrderOutcome mid-enum insertion; orderbook-owner belt-and-braces. Task 6: one-second daily sliver at 01:00:00 UTC. Task 7: ensure_tripwire double map read; trip idempotent re-emit. Task 8: policy mut on exits; flat-account probe path test. (Task 9+: appended as tasks close.)
