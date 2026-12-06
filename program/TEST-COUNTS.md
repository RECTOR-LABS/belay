# TEST-COUNTS — program-side test inventory (Task 11)

The storyboard's count table. **Entry point:** `npm test` runs
`tests/guardian/11-known-answer.test.ts`, which imports the owning test
modules (02–10) so the whole spine executes once, in one runner, with zero
duplicated test bodies. Per-file direct runs (`node --test
tests/guardian/<file>.test.ts`) still work.

**Coverage limitation (rulings §C, stated for the plan-end summary):** SBF
line-coverage is NOT measurable with cargo-llvm-cov against the SBF target.
The program-side instrument is the PATH MATRIX below (instruction × §3.x
check row → owning test, both the domain-refusal arm and the misuse-abort
arm where one exists). Harness-level coverage is measured with
`node --test --experimental-test-coverage`.

## Counts (66 tests, all green)

| File | Tests | Domain |
| --- | --- | --- |
| tests/guardian/02-harness.test.ts | 5 | harness primitives (expectRefusal / expectAbort / event parsing) |
| tests/guardian/03-delegate.test.ts | 5 | §3.1 / §3.8 delegation lifecycle (G-1, G-4) |
| tests/guardian/04-owner-transitions.test.ts | 14 | §3.2–§3.7 owner-only transitions (S-6) |
| tests/guardian/05-order-bounds.test.ts | 12 | §3.9 checks 1–3, 7, 8 (S-1, S-5, caps, band) |
| tests/guardian/06-baseline.test.ts | 6 | §3.9 checks 4, 6 + §3.14 writer tags (S-11, S-3, FR-04 refusal leg) |
| tests/guardian/07-tripwire.test.ts | 6 | §3.9 check 5 + §3.12 trip (FR-06, S-2) |
| tests/guardian/08-exits.test.ts | 4 | §3.10 / §3.11 permissionless exits |
| tests/guardian/09-trip-close.test.ts | 6 | §3.13 trip_close (FR-09, FR-04 no-close leg, G-2, G-3) |
| tests/guardian/10-cpi-auth.test.ts | 7 | S-4 response authentication at all four CPI sites |
| 11-known-answer.test.ts | 1 | fixture-binary acceptance (sha256 reproduction, §C) |
| **total** | **66** | |

## Harness coverage

`node --test --experimental-test-coverage tests/guardian/11-known-answer.test.ts`:

| file | line % | branch % | funcs % |
| --- | --- | --- | --- |
| tests/guardian/harness.ts | 94.17 | 75.00 | 97.83 |

## SPEC-BE §5.4 known-answer rows → owning tests

| §5.4 row | Owning test(s) |
| --- | --- |
| Fresh snapshot 59 min old, `D < limit` → order passes | 06 `snapshot_59min_passes_61min_refuses` (pass leg) |
| Snapshot 61 min old → `StaleBaseline`, reduce-only passes | 06 `snapshot_59min_passes_61min_refuses` (refuse leg; reduce-only leg per 06 `no_snapshot_stale_baseline` + 07 `reduce_only_passes_under_tripwire`) |
| Only snapshot is post-midnight → `StaleBaseline` | 06 `post_midnight_snapshot_never_baseline` (S-9i) |
| Overnight move measured from last pre-midnight snapshot | 06 `overnight_move_measured_from_last_snapshot` (S-9j; A4 overnight-guard reading) |
| `D` crosses the limit with auto-close off → `DailyLossLimit`; no close sent | refusal leg: 06 `overnight_move_measured_from_last_snapshot`; no-close leg: 09 `daily_loss_crossed_toggle_off_sends_no_close` (wired Task 11); stale-toggle gate: 09 `trip_close_refused_when_toggle_off` (S-9k) |
| `D ≥ limit`, auto-close on, band violated at fill → one attempt, typed band refusal (A9 landing: venue-packet bound + ONE attempt, no program-side retry) | 09 `band_breach_refused_once`; the landing close: 09 `lands_when_armed_and_loss_limit_reached` (G-2) |
| Oracle pusher stopped → `VenueTripwire`; exits pass; pusher resumed → restored | 07 `refuses_when_oracle_stale` + 07 `reduce_only_passes_under_tripwire` + 07 `trip_flips_state_when_condition_true`; pusher resume isolation in 06/09 (`pusherResumed`) |
| Forged CPI return data → `BadReturnData`, not placed, state re-read | 10 `forged_return_data_is_not_placed` (order site), `forged_close_data_is_not_placed` (close site), `wrong_pid_return_data_is_not_placed` (pid pin), `missing_return_data_fails_closed` (strict-None), `forged_snapshot_data_aborts` (§3.14 snapshot site, wired Task 11), `wrong_pid_trip_close_data_is_refused` (proxy path) |

## Path matrix — instruction × §3.x check row → owning test

Refusal arm = domain event (tx SUCCEEDS, typed `Refusal`); Abort arm = misuse
(Anchor error, no on-chain landing). "—" = no distinct arm exists for that
row.

### §3.9 `order`

| Check | Invariant | Refusal arm | Abort arm |
| --- | --- | --- | --- |
| 1 signer ∈ {Owner} ∪ agents | S-1 | 05 `unauthorized_signer_refused` | — (S-1 has no misuse abort; owner-only ix aborts: 04) |
| 2 trip_state | S-2 | 05 `agent_reduce_only_under_killed_refused`; 07 `refuses_when_oracle_stale`/`refuses_when_oracle_diverged` (check 5 lands the flip) | kill/rearm misuse: 04 `non_owner_kill_aborts`, `rearm_from_armed_aborts`, `kill_from_killed_aborts`; pass-through: 05 `owner_reduce_only_under_killed_passes` |
| 3 delegation | S-5 | 05 `not_delegated_refused` | 08 `exits_refused_after_revoke` |
| 4 baseline validity | S-11 | 06 `no_snapshot_stale_baseline`, `snapshot_59min_passes_61min_refuses`, `post_midnight_snapshot_never_baseline` | — |
| 5 on-chain tripwire | FR-06 | 07 `refuses_when_oracle_stale`, `refuses_when_oracle_diverged` (the one state-writing refusal, A5) | 07 `trip_requires_condition` (§3.12 gate) |
| 6 daily loss | S-3, ADR-5 | 06 `overnight_move_measured_from_last_snapshot` | 09 `daily_loss_crossed_toggle_off_sends_no_close`, `refused_when_condition_false`, `trip_close_refused_when_toggle_off` (§3.13 gate) |
| 7 allowlist / exposure / leverage | S-3 | 05 `market_not_allowlisted_refused`, `account_not_allowlisted_refused`, `exposure_cap_refused`, `leverage_cap_refused_post_fill`; de-risk trims pass: 05 `reduce_only_at_cap_fill_path` | — |
| 8 price band | S-3 | 05 `slippage_band_refused` (order path); 09 `band_breach_refused_once` (close path, A9 venue-packet form) | — |
| post-CPI auth (check 9) | S-4 | 10 `forged_return_data_is_not_placed`, `forged_close_data_is_not_placed`, `wrong_pid_return_data_is_not_placed`, `missing_return_data_fails_closed`, `wrong_pid_trip_close_data_is_refused` | 10 `forged_snapshot_data_aborts` (§3.14 site) |

### Other instructions

| Instruction | Row | Refusal arm | Abort arm |
| --- | --- | --- | --- |
| §3.1 create_policy_and_delegate | third-party delegation guard | — | 03 `double_delegate_aborts`, `a third-party delegation on the trader account blocks arming` |
| §3.2 set_limits | rope validation / owner | — | 04 `invalid_set_limits_rope_aborts`, `set_limits_empty_allowlist_aborts`, `non_owner_set_limits_aborts` |
| §3.3 add_agent | allowlist append / owner | — | 04 `add_agent_appends_and_emits_previous_then_new`, `add_duplicate_agent_aborts`, `add_agent_capacity_full_aborts` |
| §3.4 revoke_agent | allowlist remove / owner | — | 04 `revoke_agent_removes_and_emits_previous_then_new`, `revoke_unknown_agent_aborts` |
| §3.5 set_auto_close | toggle / owner | — | 04 `set_auto_close_toggles_and_emits_previous_then_new`; gate consumed by 09 |
| §3.6 rearm | trip_state transitions | — | 04 `kill_then_rearm_moves_trip_state_armed_killed_armed_with_events`, `rearm_from_armed_aborts` |
| §3.7 kill | owner-only kill | — | 04 `non_owner_kill_aborts`, `kill_from_killed_aborts` |
| §3.8 revoke_delegation | seat restore | — | 03 `revoke_restores_wallet`, `revoke_when_not_delegated_aborts` |
| §3.10 reduce_only_close | permissionless exit | — | 08 `stranger_can_reduce_only_close` (lands), `exits_refused_after_revoke`; S-4: 10 `forged_close_data_is_not_placed` |
| §3.11 cancel_all | permissionless cancel | — | 08 `stranger_can_cancel_all`, `exits_refused_after_revoke` |
| §3.12 trip | condition-gated flip | 07 `trip_flips_state_when_condition_true`; never kills: 07 `trip_never_kills` | 07 `trip_requires_condition` |
| §3.13 trip_close | double condition gate | 09 `lands_when_armed_and_loss_limit_reached` (G-2); fee: 09 `flight_fee_accrues` (G-3) | 09 `trip_close_refused_when_toggle_off`, `refused_when_condition_false`, `daily_loss_crossed_toggle_off_sends_no_close` |
| §3.14 snapshot_equity | snapshot auth (S-4) | — | 10 `forged_snapshot_data_aborts`; writer tags: 06 `keeper_writer_tag_recorded` |

## S-9 negative inventory (SPEC-BE §12.1)

| S-9 row | Owning test(s) |
| --- | --- |
| S-9a unauthenticated risk-increasing order | 05 `unauthorized_signer_refused` |
| S-9b Agent over its limit (leverage) | 05 `leverage_cap_refused_post_fill` |
| S-9c permissionless `trip`, condition false | 07 `trip_requires_condition` |
| S-9d forged return data | 10 `forged_return_data_is_not_placed` (+ close/pid/missing/snapshot/proxy arms in 10) |
| S-9e wrong program id in account set | 10 `wrong_pid_return_data_is_not_placed` (the pid-pin arm); account-set binding: 05 `account_not_allowlisted_refused` |
| S-9f revoked Agent signs | 05 `revoked_agent_refused` (wired Task 11: allowlisted agent trades, is revoked, signs again → `UnauthorizedAgent`) + 04 `revoke_agent_removes_and_emits_previous_then_new` |
| S-9g no pre-midnight snapshot | 06 `no_snapshot_stale_baseline` |
| S-9h 59 min vs 61 min | 06 `snapshot_59min_passes_61min_refuses` |
| S-9i post-midnight snapshot only | 06 `post_midnight_snapshot_never_baseline` |
| S-9j overnight move | 06 `overnight_move_measured_from_last_snapshot` |
| S-9k `trip_close` with auto-close off | 09 `trip_close_refused_when_toggle_off` + `daily_loss_crossed_toggle_off_sends_no_close` |
| S-9l kill switch then agent order | 05 `agent_reduce_only_under_killed_refused` + `owner_reduce_only_under_killed_passes`; trip never kills: 07 `trip_never_kills` |
| Delegation lifecycle (G-1, G-4) | 03 `owner_can_delegate`, `revoke_restores_wallet`, `revoke_when_not_delegated_aborts` |

## Fixture-binary acceptance (S-4 keystone, rulings §C)

The four committed fixture blobs under `tests/guardian/fixtures/` each have
committed Rust source (`tests/guardian/<crate>/src/lib.rs`) and a build
script (`tests/guardian/fixtures/build.sh`). The acceptance test — 11
`fixture binaries reproduce from committed source` — rebuilds every crate
with the local `cargo build-sbf` toolchain (VERSIONS.md's record: solana-cli
3.1.10 / platform-tools v1.52 / sbf rustc 1.89.0 — platform-tools itself is
NOT independently pinned; the committed sha256 blobs below are the pin of
record for the outputs) and asserts `sha256(build output) == committed
blob`. Recorded digests:

| blob | bytes | sha256 |
| --- | --- | --- |
| forger.so | 1264 | `d7cb977eb20f5e831ef57b7dca95ff964358403b5d6e2c5fb23ab02d5c768396` |
| invoker.so | 1336 | `fca912351075cfb58a3d0904d1c41fb1ea7bce7961357f214e57745452bc1651` |
| responder.so | 1288 | `9f44eaa5ef989c9f1069c2a0892f0693f0fcc9ab29c19409bf32d6899d3fbaa0` |
| silent.so | 904 | `97d893470423638451c2f822b77354aca30c660ada427234b03fa6f111d7f759` |
