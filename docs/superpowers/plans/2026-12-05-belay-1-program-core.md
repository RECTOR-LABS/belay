# Belay Plan 1 — Guardian Program Core + Fork Infrastructure

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and prove the Guardian Anchor program — every S-invariant negative-tested on LiteSVM with real Phoenix binaries — and stand up the labelled mainnet fork (G-1…G-7 evidence) that the demo runs on.

**Architecture:** One Anchor program owning a policy PDA that holds `position_authority` on the owner's existing Phoenix trader account; every agent order passes through `order` (rope checks → on-chain tripwire read → daily-loss vs baseline → Phoenix CPI via `phoenix-rise` → CPI response authentication). Refusals are successful transactions that emit `Refusal` (no state change), except the tripwire breach which also flips `trip_state → reduce_only`. Permissionless surface: `reduce_only_close`, `cancel_all`, condition-gated `trip`, gated `trip_close`, `snapshot_equity` — never the kill (Owner-only, S-2 amendment). The fork is a lab-run Docker `solana-test-validator --clone` behind a tunnel with a stoppable Pyth pusher.

**Tech Stack:** Anchor (Rust), `phoenix-rise` crate 0.17.0 (`features = ["cpi"]`), LiteSVM + `phoenix-rise-litesvm-test` fixtures, TypeScript test harness on `@solana/web3.js` + `litesvm`, Docker `solana-test-validator --clone`, Pyth pusher, tunnel.

**Spec:** `docs/DESIGN.md` (FR-01…FR-17, §16 stages), `docs/PROGRAM-SPEC.md` (instructions, accounts, events, errors — the authoritative IDL), `docs/SPEC-BE.md` §4–§6 (enums, domain model, typed outcomes), §11–§13 (gates, tests, invariants), `docs/DESIGN-ADR.md` (ADR-1…ADR-13), `docs/PRD.md` §7 (hardening classes). The docs argue; this plan pins files, names, signatures, tests.

**Sibling plans:** Plan 2 (backend plane: API, ledger ingest, Daemon keeper/subscriber, alerts) and Plan 3 (frontend) consume this plan's IDL and `gates/evidence/*.json`; their executor reads PROGRAM-SPEC §3–§6 as the interface.

## Global Constraints

- Program stack: Anchor (pin the exact stable version installed at Task 1 in `program/Anchor.toml` + root `package.json`; record in `program/VERSIONS.md`), `phoenix-rise = 0.17.0` with `features = ["cpi"]`; tests use `@ellipsis-labs/rise 0.13.0` npm only where a client-side need exists — test harness pins `litesvm` + `phoenix-rise-litesvm-test`.
- Phoenix program id pinned: `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`; Hawkeye return-data program id: `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` (S-4/S-5; never accept return data from anything else).
- Tripwire constants (program constants, [NORMATIVE call in PROGRAM-SPEC §3.1]): `tripwire_stale_slots = 30`, `tripwire_divergence_bp = 100`.
- StaleBaseline threshold: newest pre-midnight snapshot older than 60 minutes → risk-increasing refused; a post-midnight snapshot is NEVER a baseline; an overnight move measures from that last snapshot (never lazily rolled).
- Refusal landing model (PROGRAM-SPEC §7, [NORMATIVE]): a domain refusal is a **successful transaction** — `emit!(Refusal{reason, agent_key, slot, details})`, `Ok(Refused{reason, check_index})`, no state change — except check 5 (tripwire breach) which additionally writes `trip_state → reduce_only` inside that same successful transaction. `#[error_code]` aborts are misuse/constraint failures only (tx fails, no event).
- Error enum names EXACTLY as SPEC-BE §6: `UnauthorizedAgent`, `NotDelegated`, `AlreadyDelegated`, `TraderAccountExists`, `NoTraderAccount`, `StaleBaseline`, `DailyLossLimit`, `MarketNotAllowed`, `ExposureCapExceeded`, `LeverageCapExceeded`, `SlippageBandExceeded`, `VenueTripwire`, `ConditionNotMet`, `BadReturnData`, `OwnerOnly` (program-internal additions allowed, marked in `error.rs`).
- Kill is **Owner-only** (S-2 amendment, 2026-12-05); the permissionless surface is `reduce_only_close`, `cancel_all`, `trip` (condition-gated, reduce-only), `trip_close` (auto-close on + condition true), `snapshot_equity`. `trip` never kills; `trip_state` writers are the `order` tripwire path and `trip` only.
- Units: USD integer cents on-chain; slots `u64`; rates `bp` (`u16`); prices at venue precision. Rope's `daily_loss_limit_usd_cents` is frozen at arm time (client computes the "2% of baseline equity" shorthand; the program never re-derives it).
- Agent-scoped: the policy binds whoever signs through it; the owner's wallet keeps full control (owner orders bypass the guardian entirely — the program never sees them).
- Repo rules: 2-space indent, no TODO/FIXME/HACK, no AI attribution, one commit per task, tests mandatory per task, no linter/formatter config in this plan (orchestrator verifies).

## Review Focus

The five inputs most likely to bite, each pinned by a test in its owning task:

1. **Frozen oracle on a live fork** (stale `oraclePriceSlot` with everything else healthy) must refuse a risk-increasing order with typed `VenueTripwire` and flip `trip_state → reduce_only` — pinned in Task 7's `refuses_when_oracle_stale`.
2. **A post-midnight snapshot** must never serve as the day baseline; with only a post-midnight snapshot present, `order` refuses with `StaleBaseline` — pinned in Task 6's `post_midnight_snapshot_never_baseline`.
3. **Forged CPI return data** (return-data program id ≠ Hawkeye) must be treated as **not placed**: `BadReturnData`, no `OrderSettled`, state re-read from the trader account — pinned in Task 10's `forged_return_data_is_not_placed`.
4. **A permissionless kill attempt** must abort with `OwnerOnly` and leave `trip_state` unchanged — pinned in Task 4's `non_owner_kill_aborts`.
5. **A 61-minute-old pre-midnight snapshot** must refuse risk-increasing with `StaleBaseline` while `reduce_only_close` in the same state passes — pinned in Task 6's `snapshot_59min_passes_61min_refuses`.

---

### Task 1: Anchor workspace scaffold with pinned stack

**Files:**
- Create: `program/Anchor.toml`, `program/Cargo.toml`, `program/VERSIONS.md`, `program/programs/guardian/Cargo.toml`, `program/programs/guardian/src/lib.rs` (empty `processor!` stub), root `package.json` (TS test deps), `.gitignore` additions (`target/`, `.anchor`)
- Test: `tests/guardian/fixtures.ts` (compiles; no assertions yet)

**Interfaces:**
- Produces: workspace that `anchor build` and `anchor test` run; program id generated once and pinned in `program/programs/guardian/src/lib.rs` `declare_id!` + `program/VERSIONS.md` (S-7 publish path).

- [ ] **Step 1: Scaffold workspace** — `anchor init guardian` inside `program/`, strip the example counter code; root `package.json` with dev deps `@solana/web3.js`, `litesvm`, `phoenix-rise-litesvm-test` (0.17.0 line), `chai` (or node:test — implementer's call, record in VERSIONS.md).
- [ ] **Step 2: Pin versions** — build once, record Anchor version, crate versions, generated program id in `program/VERSIONS.md`; `declare_id!` that id.
- [ ] **Step 3: Verify** — `anchor build` succeeds; `node --test tests/guardian/fixtures.ts` loads litesvm with the real Phoenix binaries from `phoenix-rise-litesvm-test` fixture `default-localnet.json` and prints the pinned program ids.
- [ ] **Step 4: Commit** — `chore: anchor workspace with pinned stack (phoenix-rise 0.17.0)`.

### Task 2: Test harness + refusal-landing assertion helper

**Files:**
- Create: `tests/guardian/harness.ts`

**Interfaces:**
- Produces (every later test consumes): `loadFixture(): {litesvm, payer, owner, agent, stranger, oracle}`; `delegateAndArm(opts?): {policyPda, authorityPda, rope}` (calls `create_policy_and_delegate` with the standard demo rope: 5× max leverage, SOL-PERP allowlist, `daily_loss_limit_usd_cents = 50_000`, auto-close off); `expectRefusal(txSig, reason)` — asserts the tx **succeeds**, the parsed `Refusal` event carries `reason`, and no `OrderSettled` event exists in that tx; `expectAbort(txSig, errorName)` — asserts the tx fails with that `#[error_code]` name.

- [ ] **Step 1: Write the failing test** — `02-harness.test.ts`: `delegateAndArm` returns PDAs derivable from seeds in PROGRAM-SPEC §4 (`["policy", owner]`, `["authority", owner]` — two PDAs, this document's settled call); a trivial `expectRefusal` against a not-yet-existing instruction fails to compile/run.
- [ ] **Step 2: Run** — `node --test tests/guardian/02-harness.test.ts` → FAIL (instruction missing).
- [ ] **Step 3: Implement harness** — TS client wrappers over the IDL (generated JSON in `program/target/idl/`), wire `expectRefusal`/`expectAbort` semantics per Global Constraints.
- [ ] **Step 4: Run** — PASS (harness compiles; delegation path still pending Task 3, so `delegateAndArm` test is marked `skip` until Task 3 lands — the rest of the harness must pass).
- [ ] **Step 5: Commit** — `test: guardian harness with refusal-landing semantics`.

### Task 3: `create_policy_and_delegate` (G-1) + `revoke_delegation` (G-4)

**Files:**
- Create: `program/programs/guardian/src/state.rs`, `instructions/create_policy_and_delegate.rs`, `instructions/revoke_delegation.rs`, `events.rs`, `error.rs`, `instructions/mod.rs`
- Test: `tests/guardian/03-delegate.test.ts`

**Interfaces:**
- Produces: `Policy` account (on-chain mirror of SPEC-BE §4 `policy` entity: owner, rope fields incl. `daily_loss_limit_usd_cents`, `auto_close_enabled` default false, `trip_state` enum `armed|reduce_only|killed`, `markets_allowlist`, `agents_allowlist`, `created_slot`); PDAs `["policy", owner]` / `["authority", owner]`; events `PolicyTransition`, errors `OwnerOnly`, `AlreadyDelegated`, `NotDelegated`.

- [ ] **Step 1: Failing tests** — `03-delegate.test.ts`: `owner_can_delegate` (tx succeeds; Phoenix trader account's `position_authority == authority_pda`; policy fields match rope; `PolicyTransition{action:"delegate"}` emitted); `double_delegate_aborts` (`AlreadyDelegated`); `revoke_restores_wallet` (G-4: `position_authority == owner`, one transaction, no program cooperation); `revoke_when_not_delegated_aborts` (`NotDelegated`).
- [ ] **Step 2: Run** — FAIL (instructions undefined).
- [ ] **Step 3: Implement** — both instructions per PROGRAM-SPEC §3.1/§3.8; delegation CPI uses `phoenix-rise` typed context; policy PDA seeds per Task 2.
- [ ] **Step 4: Run** — PASS; un-skip Task 2's `delegateAndArm`.
- [ ] **Step 5: Commit** — `feat: create_policy_and_delegate (G-1) and revoke_delegation (G-4)`.

### Task 4: Owner policy transitions — `set_limits`, `add_agent`, `revoke_agent`, `set_auto_close`, `rearm`, `kill` (S-2 amendment)

**Files:**
- Create: `instructions/set_limits.rs`, `add_agent.rs`, `revoke_agent.rs`, `set_auto_close.rs`, `rearm.rs`, `kill.rs`
- Test: `tests/guardian/04-owner-transitions.test.ts`

**Interfaces:**
- Consumes: Task 3 policy PDAs/events. Produces: `PolicyTransition{action, previous, new, owner}` on every transition (S-6); `kill` sets `trip_state = killed` (Owner-only); `rearm` accepts `killed|reduce_only → armed`; `set_limits` validation `max_leverage ∈ 1..=20`, `max_slippage_bp ≤ 500`, `daily_loss_limit_usd_cents > 0`, non-empty allowlist (`InvalidLimitArgs` addition, marked in `error.rs`).

- [ ] **Step 1: Failing tests** — each transition emits `PolicyTransition` with previous→new; `non_owner_set_limits_aborts` (`OwnerOnly`); `non_owner_kill_aborts` (`OwnerOnly`, `trip_state` unchanged — Review Focus #4); `rearm_from_armed_aborts` (`ConditionNotMet`); `kill_from_killed_aborts` (`ConditionNotMet`).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** — six thin Owner-guarded instructions per PROGRAM-SPEC §3.2–§3.7.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat: owner policy transitions with Owner-only kill (S-2 amendment)`.

### Task 5: `order` path — caller auth + rope bounds (S-1, S-3)

**Files:**
- Create: `instructions/order.rs`, `checks.rs`
- Test: `tests/guardian/05-order-bounds.test.ts`

**Interfaces:**
- Consumes: Task 3/4 policy + agent allowlist; `hawkeye::ViewMargin` account set (PROGRAM-SPEC §3.14 lists it). Produces: `checks.rs` signatures used by Tasks 6–8: `ensure_caller(policy, signer) -> CallerKind{Owner|Agent}`, `ensure_market(policy, market)`, `ensure_caps(policy, margin_view_cents, notional_cents, market)`, `ensure_leverage(policy, post_fill_notional_cents, equity_cents)`, `ensure_price_band(order, reference_price_bp)`, `ensure_delegation(trader_account, authority_pda)`; event `OrderSettled{signature_fields…}` on fill; `Refusal{reason, agent_key, slot, details}` on refusal.
- Note: `order`'s daily-loss and tripwire checks are Tasks 6 and 7; this task wires the check ORDER (S-1 → delegation → kill/trip_state → baseline → daily-loss → tripwire → market → caps → leverage → band → CPI) so later tasks slot in without reordering.

- [ ] **Step 1: Failing tests** — `unauthorized_signer_refused` (`UnauthorizedAgent`, tx succeeds, `Refusal` emitted, no CPI — verify via mock: no Phoenix log in tx); `market_not_allowlisted_refused` (`MarketNotAllowed`); `exposure_cap_refused` (`ExposureCapExceeded`); `leverage_cap_refused_post_fill` (`LeverageCapExceeded` — fixture where pre-fill passes but post-fill 10× > 5× cap); `slippage_band_refused` (`SlippageBandExceeded`); `not_delegated_refused` (`NotDelegated` — revoke first, then order).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** — `order` with the fixed check order; CPI via `phoenix-rise` typed context; S-4 decode stubbed to accept Hawkeye id (full auth in Task 10).
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat: order path caller auth and rope bounds (S-1, S-3)`.

### Task 6: `snapshot_equity` + daily-loss baseline (S-11, D-1/D-2)

**Files:**
- Create: `instructions/snapshot_equity.rs`, `checks/baseline.rs` (or extend `checks.rs`)
- Test: `tests/guardian/06-baseline.test.ts`

**Interfaces:**
- Consumes: Hawkeye margin-view account set; `Clock` sysvar. Produces: `SnapshotWritten{equity_usd_cents, taken_at, slot, writer}`; policy fields `latest_snapshot_{equity_usd_cents, taken_at, slot}`; `ensure_baseline(policy, clock) -> Result<()>` enforcing the 60-minute pre-midnight rule; `order` writes a fresh `order_path` snapshot before its checks (D-2).
- Scenarios are SPEC-BE §5.4's known-answer rows verbatim.

- [ ] **Step 1: Failing tests** — `no_snapshot_stale_baseline` (`StaleBaseline`); `snapshot_59min_passes_61min_refuses` (Review Focus #5 — 61 min refuses risk-increasing while `reduce_only_close` in the same state succeeds); `post_midnight_snapshot_never_baseline` (Review Focus #2 — only-post-midnight snapshot present → `StaleBaseline`); `overnight_move_measured_from_last_snapshot` (drop measured from pre-midnight snapshot, not a rolled value); `keeper_writer_tag_recorded` (`SnapshotWritten.writer == "keeper"`).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** — permissionless `snapshot_equity` (S-4 return-data guard on the Hawkeye read; `Clock`-stamped `taken_at`); baseline rule per Global Constraints; wire `ensure_baseline` into `order` at its fixed position.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat: snapshot_equity and stale-baseline fail-closed daily loss (S-11)`.

### Task 7: On-chain tripwire in `order` + permissionless `trip` (FR-06)

**Files:**
- Modify: `instructions/order.rs`, `checks.rs` (`ensure_tripwire(oracle_price_account, mark_price_bp) -> Result<()>`)
- Create: `instructions/trip.rs`
- Test: `tests/guardian/07-tripwire.test.ts`

**Interfaces:**
- Produces: check 5 in `order`'s chain (risk-increasing only): oracle stale (`oraclePriceSlot` > 30 slots) or diverged (> 100 bp) → `VenueTripwire` **and** `trip_state → reduce_only` (the one refusal that writes state, inside its successful refusal tx); `trip` (permissionless, condition-gated — condition read on-chain in THAT transaction, else `ConditionNotMet` abort; never kills). `trip_state = reduce_only` refuses risk-increasing for everyone; reduce-only/cancel pass (S-2).

- [ ] **Step 1: Failing tests** — `refuses_when_oracle_stale` (Review Focus #1: pusher stopped → frozen `oraclePriceSlot`; risk-increasing refused typed `VenueTripwire`, `trip_state → reduce_only`, tx succeeds); `refuses_when_oracle_diverged` (100 bp+ divergence); `reduce_only_passes_under_tripwire` (reduce-only `order` succeeds in `reduce_only` state); `trip_requires_condition` (fresh oracle → `ConditionNotMet` abort); `trip_flips_state_when_condition_true` (permissionless caller — stranger key — succeeds; `Tripped{kind:"reduce_only"}`); `trip_never_kills` (after `trip`, owner `order` reduce-only still passes; `kill` state unreachable via `trip`).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** — per PROGRAM-SPEC §3.9 check 5 and §3.12.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** — `feat: on-chain tripwire refusal in order and condition-gated trip (FR-06)`.

### Task 8: Permissionless exits — `reduce_only_close`, `cancel_all` (S-2)

**Files:**
- Create: `instructions/reduce_only_close.rs`, `cancel_all.rs`
- Test: `tests/guardian/08-exits.test.ts`

**Interfaces:**
- Consumes: delegation + policy PDAs. Produces: permissionless reduce-only market close (slippage-bounded) and cancel-all; callable by ANY signer (stranger in tests) while delegated; refused with `NotDelegated` after revoke.

- [ ] **Step 1: Failing tests** — `stranger_can_reduce_only_close` (open fixture position; close lands; `OrderSettled`); `stranger_can_cancel_all`; `exits_pass_in_killed_state` (kill first, then stranger close passes — owner reduce-only path unaffected); `exits_refused_after_revoke` (`NotDelegated`).
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement per PROGRAM-SPEC §3.10–§3.11. **Step 4:** PASS. **Step 5:** Commit — `feat: permissionless reduce-only close and cancel-all (S-2)`.

### Task 9: `trip_close` gated auto-close (FR-09) with real CPI landing (G-2)

**Files:**
- Create: `instructions/trip_close.rs`
- Test: `tests/guardian/09-trip-close.test.ts`

**Interfaces:**
- Consumes: Task 6 baseline + Task 7 tripwire accounts; `try_setup_flight_builder` fixture helper. Produces: permissionless close while `auto_close_enabled && D ≥ daily_loss_limit_usd_cents` (both read on-chain in that tx); reduce-only, bounded by `max_slippage_bp`, one attempt per tx (keeper retry is Plan 2's job); the CPI order LANDS on the LiteSVM chain (G-2 evidence class) and the Flight fee accrues to the CPI program (G-3, via `try_setup_flight_builder`).

- [ ] **Step 1: Failing tests** — `trip_close_refused_when_toggle_off` (`ConditionNotMet`); `refused_when_condition_false` (toggle on, D < limit); `lands_when_armed_and_loss_limit_reached` (toggle on + D ≥ limit → close lands, receipt, G-2 evidence: landed slot + signature recorded); `band_breach_refused_once` (`SlippageBandExceeded` — no retry inside the program); `flight_fee_accrues` (G-3: builder fee account balance delta > 0 on the landed close).
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement per PROGRAM-SPEC §3.13. **Step 4:** PASS. **Step 5:** Commit — `feat: gated trip_close with real CPI landing (G-2, G-3)`.

### Task 10: CPI response authentication (S-4)

**Files:**
- Modify: `instructions/order.rs`, `instructions/trip_close.rs` (decode + verify on every CPI)
- Test: `tests/guardian/10-cpi-auth.test.ts`

**Interfaces:**
- Consumes: `decode_matching_engine_cpi_response` from `phoenix-rise`. Produces: `BadReturnData` on (a) decode failure, (b) return-data program id ≠ Hawkeye; order treated as **not placed** (`OrderSettled` never emitted), state re-read from the trader account.

- [ ] **Step 1: Failing tests** — `forged_return_data_is_not_placed` (Review Focus #3: interceptor/fixture returns wrong program id → tx succeeds as refusal-class `BadReturnData`, no `OrderSettled`, policy state consistent with a re-read); `correct_hawkeye_data_lands` (positive control).
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement decode+verify on both CPI sites. **Step 4:** PASS. **Step 5:** Commit — `feat: CPI response authentication (S-4)`.

### Task 11: Known-answer scenario spine (SPEC-BE §5.4) + S-9 suite consolidation

**Files:**
- Create: `tests/guardian/11-known-answer.test.ts`
- Create: `program/TEST-COUNTS.md` (generated count table — the storyboard shows test counts)

**Interfaces:**
- Consumes: everything above. Produces: the §5.4 rows as executable tests + the S-9 negative inventory (one test per invariant per S-9) with a count the docs can cite.

- [ ] **Step 1: Failing tests** — each §5.4 scenario row as `it(...)` with the row's expected outcome verbatim (fresh-59 passes; 61 refuses; only-post-midnight → StaleBaseline; overnight measured from snapshot; D crosses with auto-close off → `DailyLossLimit` refusal, no close; D ≥ limit with auto-close on + band breach → one attempt, `SlippageBandExceeded`, no retry; forged CPI → `BadReturnData`; plus every S-9 negative from Tasks 4–10 re-exported in the inventory table).
- [ ] **Step 2: Run** — FAIL (missing rows). **Step 3:** implement the missing scenario wiring only. **Step 4:** PASS all. **Step 5:** Commit — `test: known-answer spine and S-9 negative inventory`.

### Task 12: Fork — Docker `solana-test-validator --clone` + tunnel

**Files:**
- Create: `infra/fork/docker-compose.yml`, `infra/fork/clone-accounts.sh`, `infra/fork/README.md` (ops runbook: start, tunnel, health, keep-alive through judging 2026-12-15, teardown)
- Test: `infra/fork/smoke.sh` (exit 0 = fork RPC live, Phoenix program + market + oracle accounts present)

**Interfaces:**
- Produces: `FORK_RPC_URL` (tunnel endpoint) consumed by Tasks 13–14 and Plan 2; cloned accounts: Phoenix program, demo market, orderbook, Pyth oracle account, collateral mint, demo trader account.

- [ ] **Step 1:** compose + clone script (validator args `--clone <accounts> --clone-programs`, ports bound to localhost; tunnel via the operator's choice — `cloudflared` default, documented in README).
- [ ] **Step 2:** `smoke.sh` — poll RPC `getAccountInfo` for each cloned account; FAIL until all present.
- [ ] **Step 3:** Run smoke against the live fork → PASS. **Step 4:** Commit — `feat: lab-run fork validator with cloned Phoenix state and tunnel runbook`.

### Task 13: Pyth pusher with stop/resume control

**Files:**
- Create: `infra/fork/pyth-pusher/pusher.ts` (local service; publishes fresh prices to the cloned Pyth account on the fork), `infra/fork/pyth-pusher/control.sh` (stop | resume | status)
- Test: `infra/fork/pyth-pusher/pusher.test.ts`

**Interfaces:**
- Produces: control state in a local file/Redis-lite (`running/stopped, last_published_slot`) that Task 14's gate script and Plan 2's status read; G-7 both-ways demonstration.

- [ ] **Step 1: Failing test** — `publishes_and_advances_publish_time` (start → `publish_time` advances across two reads); `stop_freezes_publish_time` (control stop → two reads equal); `resume_restarts`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement (publish interval 1 s; write mechanism per Pyth publisher on localnet — document the chosen one in the file header). **Step 4:** PASS. **Step 5:** Commit — `feat: controllable pyth pusher for the fork (G-7)`.

### Task 14: Gate evidence runner — G-1…G-7 on the fork

**Files:**
- Create: `infra/fork/gates/run-gates.sh` + `infra/fork/gates/*.ts` (one gate script each), `program/DEPLOY.md` (deploy steps to the fork + upgrade-authority note: deploy key held by the operator; Squads multisig is the MAINNET stretch decision D-4, not the fork's)
- Test: gates themselves ARE the tests; `run-gates.sh` exits 0 only when all pass

**Interfaces:**
- Produces: `infra/fork/gates/evidence/g{1..7}.json` — each `{gate, pass, signature?, slot?, measured?}`; consumed by Plan 2's `/api/health`-adjacent status and the submission artifacts (DESIGN §14).

- [ ] **Step 1:** implement gate scripts — G-1 delegate signs in target wallets; G-2 CPI order lands (reuse Task 9's landing tx on the fork); G-3 fee accrues; G-4 revoke restores; G-5 agreement within 10 bp measured per network: **fork leg = the policy's on-chain/Hawkeye read vs the SDK venue-modelled calc** (`computeTraderMarginFromInputs`, SPEC-BE §5.1 trust class venue-modelled — there is no Phoenix REST on the fork); **mainnet leg (stretch only) = vs the Phoenix API's reported margin**; G-6 unauthenticated risk-increasing refused while allowlisted agent passes; G-7 both-ways (pusher stopped → typed `VenueTripwire` refusal tx + program log captured; resumed → G-2 order lands).
- [ ] **Step 2:** run on the fork → at least one gate FAILs on first honest run (expected; record which).
- [ ] **Step 3:** fix the failing gate's cause (this step may loop; each fix is its own commit with the gate name).
- [ ] **Step 4:** `run-gates.sh` → exit 0, seven evidence files written. **Step 5:** Commit — `feat: gate evidence runner G-1..G-7 on the labelled fork`.

---

## Self-Review

1. **Spec coverage:** FR-01–FR-17 map to Tasks 3–11 (FR-10 revoke → T3; FR-12 agreement → G-5 in T14; FR-13 events → T3/T6/T7; FR-14–15 durability/API → Plans 2–3; FR-16 storyboard → demo artifacts in Plan 2/3; FR-17 DoD → T14 evidence). Gaps deferred to sibling plans are named.
2. **Step scan:** every step is one writable thing (test, command, implementation with pinned signatures, commit); no TBD lines.
3. **Type consistency:** `CallerKind`, check-function signatures, event/error names match PROGRAM-SPEC §3–§6 and SPEC-BE §6 verbatim.
4. **Review Focus:** all five pinned (T7, T6 ×2, T10, T4) with the exact test names of their owning tasks.
5. **Proportion:** plan ~600 lines against 39.5k words of spec — signatures and test names, not transcripts.
