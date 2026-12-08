# belay — Guardian Program Specification (PROGRAM-SPEC)

**Status:** IDL-level Anchor program specification [NORMATIVE], written 2026-12-05 for the Solana "Perps and Prediction Markets" hackathon (submissions close 2026-12-08 21:00 UTC), decided as the seventh document of the design set at the approval gate (RECTOR, 2026-12-05). **Not approved for implementation.** This document owns the on-chain instruction set, account layout, events, typed errors, fail-closed and constraint rules, and the test mapping of the Guardian program. SPEC-BE owns everything off-chain; where this document and SPEC-BE overlap, SPEC-BE's formulas and closed enums are copied verbatim, never re-derived. Authority order: contract §7B > DESIGN-ADR > DESIGN > SPEC-BE > this document for values SPEC-BE already froze; this document is authoritative for the decisions it marks `[NORMATIVE]` (PDA seeds, event payloads, added errors).

> **Mandatory judge path (frozen at the internal judge simulation, 2026-12-05).** 0:00–0:20 the Phoenix rule on screen: a position authority "cannot withdraw collateral from Phoenix". 0:20–0:50 the trader's wallet signs one transaction, `DelegateTrader`, setting the policy program's PDA as `position_authority`; the mandate reads 5× maximum leverage, one market, 2% daily loss, reduce-only trip, kill switch. 0:50–1:30 the agent asks for 10× — refused on-chain, program log shown, refusal recorded; asks for 3× — filled through Flight, two signatures. 1:30–2:10 the agent attempts a withdrawal — Phoenix rejects it (authority-only instruction); the owner flips the kill switch and the agent is refused; stated plainly that the owner's own wallet keeps full control. 2:10–2:40 agreement check: the policy's Hawkeye margin read equals the Phoenix API's margin for that account. 2:40–3:00 limits: Phoenix only; binds whoever signs through the guardian, not the owner's wallet; program beta, unaudited; test counts.

---

## 1. Scope and normative sources

**What this document owns.** The Guardian program's instruction set at IDL level: per-instruction signatures (accounts + args), access control, check order with S-invariant mapping, events, errors; the on-chain account layout and PDA seed scheme; the Anchor event payloads; the on-chain `#[error_code]` enum; fail-closed and account-constraint rules; and the LiteSVM test mapping for every invariant.

**What it does not own.** The domain math formulas (SPEC-BE §5, copied verbatim here as the check definitions); the closed outcome/refusal enums and thresholds (SPEC-BE §6 — this document's error enum must match it exactly); the BE↔FE API (SPEC-BE §8); durability, keeper scheduling, fork infrastructure (SPEC-BE §9); UI copy rules (SPEC-UIUX). The API-side caller authentication (typed signed order-intent, on-chain allowlist verification, 60 s replay window) is the BE's shadow of S-1 — it changes nothing in the program; the program's own S-1 signer check is unchanged and remains the last word.

**Research of record.** Phoenix authority model, `position_authority` capabilities, CPI account shapes, `phoenix-rise` 0.17.0 / `@ellipsis-labs/rise` 0.13.0 typed contexts, Hawkeye `ViewMargin` and return-data authentication, Flight builder codes, LiteSVM fixtures: the Phoenix write-path study §3–§4 (archived privately), verified 2026-12-05. Venue read-path freshness and oracle semantics: the perps-infrastructure recon A1/A4 (archived privately), verified 2026-12-05. Invariants S-1…S-11 with the S-2 amendment and the frozen gate decisions: contract §7B, read 2026-12-05.

**Honesty rules binding this document (verbatim obligations).** No venue-side stale-oracle behaviour is ever asserted — what Phoenix accepts under a stale oracle is a recorded G-7 finding, measured on the fork on Day 1 (SPEC-BE §13); this document specifies only the program's own on-chain tripwire read and refusal. The kill switch is **Owner-only** (S-2 amendment, approval gate 2026-12-05); the permissionless condition-gated surface covers the reduce-only `trip` and `trip_close`, never the kill. `trip` never closes positions by itself. The daily-loss limit stops new risk only. The rope displays USD. The policy binds whoever signs through the guardian, never the owner's wallet (agent-scoped, ADR-2).

---

## 2. Program overview

The Guardian is an Anchor program that holds `position_authority` — a program PDA — on the owner's **existing** Phoenix trader account, set by the owner in one `DelegateTrader` transaction (G-1) and revocable in one transaction with no program cooperation (G-4). It enforces the owner's rope on-chain, before and after every order signed through it: caller authentication (S-1), kill/trip state, delegation check (S-5), day-baseline validity (S-11), daily-loss identity `D = B − E_now` (ADR-5), market allowlist, exposure caps, post-fill leverage cap, limit-price band (S-3), then a CPI into Phoenix through the pinned `phoenix-rise` 0.17.0 typed contexts, then CPI response authentication (S-4). Any failed check refuses with a typed error, emits `Refusal`, and changes no state (S-8). A permissionless surface (`reduce_only_close`, `cancel_all`, condition-gated `trip`, gated `trip_close`, `snapshot_equity`) guarantees that reducing risk, cancelling and snapshotting work without the owner or any agent present. The venue tripwire is enforced **on-chain at order time**: the program reads the oracle price account (staleness via slot age, divergence vs the mark) itself, before any CPI — the keeper only observes and demonstrates (G-7), never writes `trip_state` as enforcement (RECTOR decision, approval gate 2026-12-05).

```mermaid
flowchart TD
    A[Agent or Owner signs transaction] --> B{order instruction}
    B --> C[S-1 signer ∈ Owner ∪ agents allowlist?]
    C -- no --> R1[Refusal UnauthorizedAgent, no state change]
    C -- yes --> D{killed? armed? reduce_only?}
    D -- killed, non-owner reduce-only/cancel --> R2[Refusal]
    D -- risk-increasing while reduce_only --> R3[Refusal VenueTripwire]
    D -- ok --> E{S-5 position_authority == policy PDA?}
    E -- no --> R4[Refusal NotDelegated]
    E -- yes --> F[On-chain tripwire read: oracle slot age, divergence]
    F -- stale or diverged, risk-increasing --> R5[Refusal VenueTripwire, trip_state → reduce_only]
    F -- ok --> G{Baseline fresh ≤ 60 min?}
    G -- no, risk-increasing --> R6[Refusal StaleBaseline]
    G -- yes --> H{D = B − E_now < limit? via hawkeye::ViewMargin}
    H -- no --> R7[Refusal DailyLossLimit]
    H -- yes --> I{Allowlist, exposure caps, post-fill leverage, slippage band}
    I -- breach --> R8[Typed Refusal before any CPI]
    I -- pass --> J[snapshot_equity written inline]
    J --> K[CPI into Phoenix via phoenix-rise 0.17.0, PDA signature]
    K --> L{S-4 return-data program id == Hawkeye?}
    L -- mismatch --> R9[BadReturnData: order not placed, state re-read from trader account]
    L -- match --> M[OrderSettled event]
    N[Permissionless paths: reduce_only_close / cancel_all / trip_close route through K; trip emits Tripped only, no Phoenix CPI; snapshot_equity emits SnapshotWritten only, no Phoenix CPI] --> K
    O[Owner-only: set_limits, add_agent, revoke_agent, set_auto_close, rearm, kill, revoke_delegation] --> P[PolicyTransition event, previous → new]
    R1 -.domain refusal: successful tx, no CPI, Refusal event + Ok(Refused) return data.-> M2[Refusal event lands]
```

---

## 3. Instruction set

Common conventions: all amounts integer USD cents; rates `bp`; slots integers; `Clock` unix_timestamp seconds UTC. Each risk-increasing `order` writes a snapshot inline on the order path after every rope check passes and before the venue CPI — refused orders write nothing (writer `order_path`) per S-11; the program reads equity through `hawkeye::ViewMargin` **inside the instruction** (§3.14).

### 3.1 `create_policy_and_delegate`

**Signature.** `create_policy_and_delegate(ctx: CreatePolicyAndDelegate, rope: RopeArgs)`. Accounts: `owner` (signer, payer), `policy` (init, PDA `["policy", owner]`), `authority_pda` (PDA `["authority", owner]`), `trader_account` (Phoenix trader account, `authority == owner`), `phoenix_program` (pinned), `system_program`.

**Access control.** Owner only — the wallet `authority` of the trader account; no agent ever creates a policy.

**Checks, in order.** No existing `policy` PDA for this owner (PDA derivation enforces one policy per owner per trader account — a second `create` is impossible by construction; `TraderAccountExists` if the Phoenix trader account already has a non-wallet, non-belt authority — guard per SPEC-BE §6); the trader account's `authority` equals `owner` (S-5); the trader account has no third-party `position_authority` already set (`AlreadyDelegated`); rope argument validation (§3.2).

**Effect.** Creates the policy account with the rope (leverage cap, allowlist, daily loss limit in USD cents frozen at arm time — the "2% of baseline-equity" shorthand is computed by the client at arm time and stored in USD, never re-derived on-chain; `max_slippage_bp`; `tripwire_stale_slots = 30`, `tripwire_divergence_bp = 100` as program constants [NORMATIVE call]), sets `trip_state = armed`, `auto_close_enabled = false` (O-3 default), then CPIs Phoenix `DelegateTrader` with `authority = owner` signing and the new `authority_pda` as the delegate (G-1). One transaction per contract §7B — rope creation and delegation are atomic; a policy without delegation can never exist.

**Events.** `PolicyTransition{action: "create_policy_and_delegate", previous: null, new: rope, owner}`. **Errors.** `AlreadyDelegated`, `TraderAccountExists`, `OwnerOnly`, `InvalidLimitArgs`.

### 3.2 `set_limits`

**Signature.** `set_limits(ctx: SetLimits, rope: RopeArgs)`. Accounts: `owner` (signer), `policy` (mut).

**Access control.** Owner only (S-6). **Checks.** Owner signature; `max_leverage` in `1..=20`, `max_slippage_bp ≤ 500`, `daily_loss_limit_usd_cents > 0`, allowlist non-empty on change (`InvalidLimitArgs` otherwise). Changing limits does not lift `trip_state`. **Effect.** Overwrites the rope fields. **Events.** `PolicyTransition{action: "set_limits", previous, new, owner}`. **Errors.** `OwnerOnly`, `InvalidLimitArgs`.

### 3.3 `add_agent`

**Signature.** `add_agent(ctx: AddAgent, agent_key: Pubkey)`. Accounts: `owner` (signer), `policy` (mut). **Access control.** Owner only (S-6). **Checks.** Key not already in the allowlist (`AlreadyDelegated` — repurposed as "already recorded", see §6); allowlist has room (constant `MAX_AGENTS = 8` [NORMATIVE call], `InvalidLimitArgs` when full). **Effect.** Appends to `agents_allowlist`. **Events.** `PolicyTransition{action: "add_agent", previous, new, owner}`. **Errors.** `OwnerOnly`, `AlreadyDelegated`, `InvalidLimitArgs`.

### 3.4 `revoke_agent`

**Signature.** `revoke_agent(ctx: RevokeAgent, agent_key: Pubkey)`. Accounts: `owner` (signer), `policy` (mut). **Access control.** Owner only. **Checks.** Key present (`UnauthorizedAgent` if absent — revoking a key that was never allowed is a caller error). **Effect.** Removes from `agents_allowlist`; the key's future risk-increasing signatures fail `UnauthorizedAgent` (S-9f). **Events.** `PolicyTransition{action: "revoke_agent", previous, new, owner}`. **Errors.** `OwnerOnly`, `UnauthorizedAgent`.

### 3.5 `set_auto_close`

**Signature.** `set_auto_close(ctx: SetAutoClose, enabled: bool)`. Accounts: `owner` (signer), `policy` (mut). **Access control.** Owner only. **Checks.** Owner signature. **Effect.** Writes `auto_close_enabled`; gates `trip_close` (§3.13). Default off (O-3). **Events.** `PolicyTransition{action: "set_auto_close", previous, new, owner}`. **Errors.** `OwnerOnly`.

### 3.6 `rearm`

**Signature.** `rearm(ctx: Rearm)`. Accounts: `owner` (signer), `policy` (mut). **Access control.** Owner only. **Checks.** `trip_state == killed` or `reduce_only` (`ConditionNotMet` if already armed — an explicit typed refusal, not a silent no-op). **Effect.** `trip_state → armed`. **Events.** `PolicyTransition{action: "rearm", previous: "killed"|"reduce_only", new: "armed", owner}`. **Errors.** `OwnerOnly`, `ConditionNotMet`.

### 3.7 `kill`

**Signature.** `kill(ctx: Kill)`. Accounts: `owner` (signer), `policy` (mut). **Access control.** **Owner only** — the S-2 amendment (approval gate, 2026-12-05); the kill is never in the permissionless surface. **Checks.** Owner signature; `trip_state != killed` (`ConditionNotMet` if already killed). **Effect.** `trip_state → killed`. Afterwards agents are refused on everything except the program's reduce-only/cancel paths, and the owner's own wallet keeps trading directly with Phoenix — the owner's wallet is never bound (ADR-2). **Events.** `Tripped{kind: "killed", condition_snapshot: {by: "owner", slot}}`. **Errors.** `OwnerOnly`, `ConditionNotMet`.

### 3.8 `revoke_delegation`

**Signature.** `revoke_delegation(ctx: RevokeDelegation)`. Accounts: `owner` (signer), `policy` (mut, close optional), `authority_pda`, `trader_account`, `phoenix_program`. **Access control.** Owner only. **Checks.** Trader account `position_authority == authority_pda` (`NotDelegated` if not — nothing to revoke). **Effect.** CPIs Phoenix `DelegateTrader` unset, restoring the wallet as authority (G-4). Belt's record is closed or marked `delegate_state = wallet_authority`; it never blocks the direct wallet path. **G-4 note:** the wallet can also revoke directly by signing Phoenix's own unset transaction with no belt participation — this instruction exists so the program can do it in one transaction with the rest of its surface; it is never a requirement for the owner to leave. **Events.** `PolicyTransition{action: "revoke_delegation", previous: "policy_pda", new: "wallet_authority", owner}`. **Errors.** `OwnerOnly`, `NotDelegated`.

### 3.9 `order`

**Signature.** `order(ctx: Order, o: OrderArgs{market, side, notional_usd_cents, risk_class: risk_increasing | reduce_only, kind: market | limit | post_only, limit_price_q64?})`. Accounts: `signer` (Owner or Agent), `policy`, `authority_pda`, `trader_account`, `market`, `seat`, `oracle_price_account`, `market_stats` (mark reference), baseline/snapshot state inside `policy`, `phoenix_program`, `hawkeye_program`, plus the `PlaceMarketOrderDelegated` / `PlaceLimitOrder` typed-context account set (global config, `PerpAssetMap`, index tails, orderbook, spline collection — write-path study §4.3 P26 (archived privately), read 2026-12-05). Flight builder fee accounts when routed through the program's builder code (G-3).

**Access control.** Agent (allowlisted) or Owner (S-1). The owner signing `order` is *also* bound by the rope — that is the point of the guardian path; the owner is never bound when trading directly on Phoenix, outside this instruction (agent-scoped honesty, ADR-2).

**Checks, in order** (SPEC-BE §5.5 precedence, first failure is the typed outcome; **all checks precede any CPI**, S-3):

| # | Check | Invariant | Failure |
|---|---|---|---|
| 1 | Signer ∈ {Owner} ∪ `agents_allowlist` | S-1 | `UnauthorizedAgent` |
| 2 | `trip_state`: `killed` refuses risk-increasing for everyone (owner reduce-only/cancel pass); `reduce_only` refuses risk-increasing | S-2 | `VenueTripwire` (reduce_only) / `UnauthorizedAgent`-typed kill refusal — see §6 |
| 3 | `trader_account.position_authority == authority_pda` | S-5 | `NotDelegated` |
| 4 | Baseline valid: newest pre-midnight snapshot ≤ 60 min old (risk-increasing only) | S-11 | `StaleBaseline` |
| 5 | On-chain tripwire: `oraclePriceSlot` age ≤ `tripwire_stale_slots`; `|oracle − mark|/mark ≤ tripwire_divergence_bp` (risk-increasing only); breach also flips `trip_state → reduce_only` | FR-06 | `VenueTripwire` |
| 6 | `D = B − E_now < daily_loss_limit_usd_cents`, `E_now` via `hawkeye::ViewMargin` (risk-increasing only) | S-3, ADR-5 | `DailyLossLimit` |
| 7 | Market ∈ allowlist; per-market and total exposure headroom ≥ notional; post-fill `L_after ≤ max_leverage` | S-3 | `MarketNotAllowed`, `ExposureCapExceeded`, `LeverageCapExceeded` |
| 8 | `|limit_or_expected − reference| ≤ max_slippage_bp × reference / 10_000`, reference = Hawkeye/mark, or post-only | S-3 | `SlippageBandExceeded` |

**Effect.** After every rope check passes, the inline `snapshot_equity` write (writer `order_path`) captures `E_now` — the same equity read the daily-loss check used — and precedes the venue CPI; refused orders write nothing (S-11). Then the CPI into Phoenix with the `authority_pda` PDA signature; then S-4 return-data authentication (§7). Reduce-only orders skip checks 4–6's refusal paths (they pass under `StaleBaseline` and `DailyLossLimit` per SPEC-BE §5.0) but never skip 1–3 and still authenticate the CPI response. **Events.** `OrderSettled` on success (outcome `filled`); `Refusal` on any failure with the typed reason and the check context (S-8). **Errors.** All of §6.

### 3.10 `reduce_only_close`

**Signature.** `reduce_only_close(ctx: ReduceOnlyClose, market: Pubkey, max_slippage_bp_override?: u16 → bounded by policy `max_slippage_bp`). Accounts: `caller` (any signer, pays fees), `policy`, `authority_pda`, `trader_account`, `market`, `oracle_price_account`, `phoenix_program`, the order-CPI account set. **Access control.** Permissionless (S-2). **Checks.** Delegation in place (S-5, `NotDelegated`); market allowlisted (S-5); the resulting order is reduce-only by construction; slippage bounded by the policy's `max_slippage_bp` (`SlippageBandExceeded` on breach). No owner or agent signature required; no baseline or daily-loss check — closing risk is always permitted (SPEC-BE §5.5). **Effect.** CPI reduce-only market close. **Events.** `OrderSettled{risk_class: "reduce_only", outcome: "filled"|"refused", …}`; `Refusal` on failure. **Errors.** `NotDelegated`, `MarketNotAllowed`, `SlippageBandExceeded`, `BadReturnData`.

### 3.11 `cancel_all`

**Signature.** `cancel_all(ctx: CancelAll)`. Accounts: `caller` (any signer), `policy`, `authority_pda`, `trader_account`, `phoenix_program`, `CancelAllPlusConditional` account set. **Access control.** Permissionless (S-2). **Checks.** Delegation (S-5). Cancelling is never gated on trip state or conditions — a stranger may always cancel pending risk. **Effect.** CPI cancels all resting and conditional orders. **Events.** `OrderSettled{risk_class: "cancel", outcome: "filled", …}`. **Errors.** `NotDelegated`, `BadReturnData`.

### 3.12 `trip`

**Signature.** `trip(ctx: Trip)`. Accounts: `caller` (any signer), `policy` (mut), `oracle_price_account`, `market_stats`. **Access control.** Permissionless, **condition-gated** (S-2): the on-chain venue-tripwire condition — oracle stale or diverged per §3.9 check 5 — must hold **now**, read from the oracle price account in this transaction; else `ConditionNotMet` (S-9c). **Never kills**: on success `trip_state → reduce_only` only; the kill is Owner-only (S-2 amendment). **Checks.** Condition true on-chain; `trip_state != killed`. **Effect.** Flips `trip_state → reduce_only`. **Events.** `Tripped{kind: "reduce_only", condition_snapshot: {oracle_slot, oracle_age_slots, divergence_bp, slot}}`. **Errors.** `ConditionNotMet`.

### 3.13 `trip_close`

**Signature.** `trip_close(ctx: TripClose, market: Pubkey)`. Accounts: `caller` (any signer), `policy` (mut), `authority_pda`, `trader_account`, `market`, `oracle_price_account`, `phoenix_program`, order-CPI account set. **Access control.** Permissionless while **both** conditions hold on-chain: `auto_close_enabled == true` **and** `D ≥ daily_loss_limit_usd_cents` computed live from the baseline in the policy account and `E_now` via `hawkeye::ViewMargin` (S-2, FR-09; ADR-6). Either false → `ConditionNotMet` (S-9k). **Checks.** Delegation (S-5); conditions; the close is reduce-only and bounded by `max_slippage_bp` (`SlippageBandExceeded` on band breach — one attempt per transaction; the keeper's retry policy is SPEC-BE §9's, not the program's). **Effect.** CPI reduce-only market close on that market. Gaps, halted markets and oracle bands can still land the close beyond the limit — the UI discloses this; the program asserts only the bounds it can enforce. **Events.** `OrderSettled{risk_class: "reduce_only", outcome, …}`; `Refusal` on failure. **Errors.** `ConditionNotMet`, `NotDelegated`, `SlippageBandExceeded`, `BadReturnData`.

### 3.14 `snapshot_equity`

**Signature.** `snapshot_equity(ctx: SnapshotEquity)`. Accounts: `caller` (any signer — permissionless), `policy` (mut), `trader_account`, `hawkeye_program` (`RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj`), `phoenix_program`, global config, orderbook, oracle price accounts, `PerpAssetMap` — the `hawkeye::ViewMargin` account set (write-path study §4.3 P26 (archived privately)), plus `Clock` sysvar. **Access control.** Permissionless; called by the program itself inline in the `order` path (writer `order_path`) and by the keeper at least hourly (writer `keeper`) or the owner via the API (writer `owner`). **Checks.** Return-data program id equals Hawkeye (S-4) — an equity value from any other program id is `BadReturnData`; the snapshot is not written. **Effect.** Reads `E` via `hawkeye::ViewMargin` inside the instruction; `taken_at` is stamped from the `Clock` sysvar (`unix_timestamp`, seconds UTC); writes `{equity_usd_cents, taken_at, slot, writer}` into the policy account's snapshot state, promoting per S-11: if the previous latest snapshot precedes UTC midnight and the new one follows it, the previous becomes `baseline`; if only a post-midnight snapshot exists, the baseline stays the last pre-midnight snapshot or remains unset (`StaleBaseline` for risk-increasing orders). A post-midnight snapshot is never used as the baseline. **Events.** `SnapshotWritten{equity_usd_cents, taken_at, slot, writer}`. **Errors.** `BadReturnData`, `NoTraderAccount`.

---

## 4. Account layout

**PDA scheme [NORMATIVE call — two PDAs].**

| PDA | Seeds | Role |
|---|---|---|
| `authority_pda` | `["authority", owner_wallet]` | The value written into the trader account's `position_authority` by `DelegateTrader`. Stateless address; signs the CPIs with `invoke_signed`. Deterministic from the owner alone, so Phoenix-side account derivation never needs to read belt state. |
| `policy` account | `["policy", owner_wallet]`, bump stored | The rope and all belt state (below). Owner-scoped: one policy per owner per trader account, enforced by derivation. |

Two PDAs, not one: the `position_authority` must be a stable signer identity whose address is visible in the Phoenix account independent of belt's own state size or upgrade history, while the policy account is mutable program state with a different bump and lifetime (closing it on `revoke_delegation` must never orphan the delegation reference). Address derivation is a pure function of the owner in both cases.

**Policy account fields** (mirror of SPEC-BE §4 `policy` entity, on-chain repr; units per contract §4):

| Field | Type | Notes |
|---|---|---|
| `owner_wallet` | `Pubkey` | The wallet `authority` of the trader account; the only key that transitions policy state (S-6) |
| `delegate_state` | enum `wallet_authority · policy_pda` | Mirrors the trader account's current `position_authority` seat |
| `max_leverage` | `u16` | Post-fill cap |
| `max_notional_per_market_bp` | `u32` | Of equity |
| `max_notional_total_bp` | `u32` | Of equity |
| `daily_loss_limit_usd_cents` | `u64` | USD cents, frozen at arm time; the rope displays USD |
| `max_slippage_bp` | `u16` | Bounds `order`, `reduce_only_close`, `trip_close` |
| `auto_close_enabled` | `bool` | Default `false` (O-3) |
| `trip_state` | enum `armed · reduce_only · killed` | SPEC-BE §4 closed enum |
| `markets_allowlist` | `[Pubkey; 8]` + `len` | `MAX_MARKETS = 8` [NORMATIVE call] |
| `agents_allowlist` | `[Pubkey; 8]` + `len` | `MAX_AGENTS = 8` [NORMATIVE call] |
| `baseline` | `{equity_usd_cents, taken_at: i64, slot: u64} · unset` | Latest pre-midnight snapshot (S-11, ADR-5) |
| `latest_snapshot` | `{equity_usd_cents, taken_at: i64, slot: u64, writer} · unset` | Newest snapshot; becomes `baseline` at the UTC-midnight crossing |
| `updated_slot` | `u64` | Last transition slot |
| `bumps` | `[u8; 2]` | Policy + authority bumps |

**Per-instruction account lists** are given in §3. Program ids pinned: Phoenix `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` (S-5); Hawkeye `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` (S-4); the oracle price account is the market's Pyth price feed passed by the client and constrained to belong to the allowlisted market's configuration; `Clock` sysvar on `snapshot_equity`; instructions sysvar where CPI introspection (return-data program id) requires it.

---

## 5. Events (Anchor IDL)

Payloads [NORMATIVE call], matching SPEC-BE §4's ledger `kind` enum and §8.2 receipt fields; the BE maps these into the Neon ledger keyed by `(signature, ix_index)`.

| Event | Fields |
|---|---|
| `Refusal` | `reason: RefusalReason` (closed enum, §6), `agent_key: Pubkey`, `slot: u64`, `details: RefusalDetails{market?, notional_usd_cents?, expected?, reference?, oracle_age_slots?, divergence_bp?, check_index: u8}` — `check_index` is the §3.9 table row, so the owner sees exactly which bound fired (S-8, FR-14) |
| `PolicyTransition` | `action: PolicyAction` (closed: `create_policy_and_delegate · set_limits · add_agent · revoke_agent · set_auto_close · rearm · kill · revoke_delegation`), `previous: PolicySnapshot`, `new: PolicySnapshot`, `owner: Pubkey` — previous and new values always (S-6) |
| `Tripped` | `kind: TripKind` (closed: `reduce_only · killed`), `condition_snapshot: {oracle_slot: u64, oracle_age_slots: u64, divergence_bp: u32, by: by_owner | by_condition, slot: u64}` |
| `SnapshotWritten` | `equity_usd_cents: u64`, `taken_at: i64` (Clock `unix_timestamp`, seconds UTC), `slot: u64`, `writer: SnapshotWriter` (closed: `order_path · keeper · owner`) — SPEC-BE §4 `snapshot` entity fields |
| `OrderSettled` | `policy_pda: Pubkey`, `agent_key: Pubkey`, `market: Pubkey`, `side: Side`, `notional_usd_cents: u64`, `risk_class: RiskClass` (closed per SPEC-BE §4), `outcome: Outcome` (closed: `filled · refused · pending · unknown`), `refusal_reason?: RefusalReason`, `slot: u64`, `landed_slot?: u64` — the on-chain mirror of the §8.2 receipt's fixed field set; `unknown` is emitted only when the CPI result cannot be authenticated (§7) |

---

## 6. Typed error enum

Anchor `#[error_code]`; names match SPEC-BE §6 **exactly** (closed). **Landing split [NORMATIVE]:** `UnauthorizedAgent`, `StaleBaseline`, `DailyLossLimit`, `MarketNotAllowed`, `ExposureCapExceeded`, `LeverageCapExceeded`, `SlippageBandExceeded`, `VenueTripwire` (order-path breach) and `BadReturnData` domain refusals land as **successful transactions** — `Refusal` emitted, `Ok(Refused{reason, check_index})` return data, no CPI (§7). Misuse and constraint failures — `OwnerOnly`, `NotDelegated`, `AlreadyDelegated`, `TraderAccountExists`, `NoTraderAccount`, `InvalidLimitArgs`, `OraclePriceUnavailable`, `AccountMismatch`, and `ConditionNotMet` on the permissionless gate (a caller probing the gate, not a domain event) — abort the transaction and produce no on-chain row; preflight simulation surfaces them before signing.

| Error | Fired by |
|---|---|
| `UnauthorizedAgent` | S-1 failure: signer neither Owner nor allowlisted (S-9a, S-9f); revoked key signs; kill-state refusal for agents outside reduce-only/cancel |
| `NotDelegated` | Trader account `position_authority ≠ authority_pda` (S-5); `revoke_delegation` with nothing to revoke |
| `AlreadyDelegated` | `create_policy_and_delegate` over an existing third-party delegation (SPEC-BE §6 inverse guard); `add_agent` with a key already recorded |
| `TraderAccountExists` | Guard per SPEC-BE §6 trader-account creation semantics |
| `NoTraderAccount` | Account lookup finds no Phoenix trader account for the authority |
| `StaleBaseline` | Newest pre-midnight snapshot older than 60 min, or none (risk-increasing only) — S-9g/h/i/j |
| `DailyLossLimit` | `D = B − E_now ≥ daily_loss_limit_usd_cents` (risk-increasing only) |
| `MarketNotAllowed` | Market not in the allowlist — never a CPI to it |
| `ExposureCapExceeded` | Per-market or total headroom < order notional |
| `LeverageCapExceeded` | Post-fill `L_after > max_leverage` (S-9b) |
| `SlippageBandExceeded` | Limit/expected price outside `max_slippage_bp` band, order not post-only |
| `VenueTripwire` | On-chain oracle stale/diverged on a risk-increasing order; `order` under `trip_state = reduce_only` |
| `ConditionNotMet` | `trip` with the tripwire condition false (S-9c); `trip_close` with auto-close off or `D < limit` (S-9k); `rearm` while already armed; `kill` while already killed |
| `BadReturnData` | CPI response undecodable or return-data program id ≠ Hawkeye (S-9d, S-4) |
| `OwnerOnly` | Any non-owner attempt at an Owner-only instruction (S-6) |

**Additions [NORMATIVE call — program-internal, marked as additions to SPEC-BE §6's list]:**

| Error | Fired by |
|---|---|
| `InvalidLimitArgs` | Rope or argument validation in `set_limits` / `create_policy_and_delegate` / allowlist capacity |
| `OraclePriceUnavailable` | The oracle price account carries no usable price or slot for the tripwire read — fail closed, treated as breach |
| `AccountMismatch` | An S-5 constraint failure the Anchor `constraint =` clauses raise before handler code (pinned Phoenix program id, seat ownership, market-config binding) |

---

## 7. Fail-closed and constraint rules

**Refusal landing model [NORMATIVE call].** A **domain refusal** — any typed outcome of §6 fired by a §3.9-style check — is a **successful transaction**: no CPI, `emit!(Refusal)` with the typed reason and `check_index`, and `Ok` returned with the outcome carried in program return data (`OrderOutcome::Refused{reason, check_index}`). An Anchor `#[error_code]` that aborts the transaction never lands — a failed tx has no ledger event and no signature for SPEC-BE §4's `refusal` row or §9's `getSignaturesForAddress` replay — so the error enum is reserved for **misuse and constraint failures only** (malformed args, Anchor `constraint =` violations on pinned program ids and seats, permissionless calls on impossible conditions): those fail the tx and produce no on-chain row; the BE's preflight simulation surfaces them before signing. Domain refusals mutate **no rope, cap or order state** — the single exception is the tripwire breach in §3.9 check 5, which lands `trip_state → reduce_only` as part of its successful refusal transaction (the tripwire is the one refusal that writes state; `trip` and the `order` path are its only writers, and the keeper never writes it as enforcement). This keeps S-8 total *on-chain*: every domain refusal is a first-class ledger event the owner sees, with no keeper required (ADR-2), and every landed refusal carries its own signature and slot.

**Return-data authentication (S-4).** After every Phoenix/Hawkeye-touching CPI, the response is decoded with `decode_matching_engine_cpi_response` and the return-data program id verified equal to `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj`. A mismatch is `BadReturnData`; the order is treated as **not placed**, and all post-order state is re-read from the trader account — never from unverified return data. `OrderSettled` then records `outcome = unknown` when a bound (e.g. slippage) could not be confirmed at fill time — never a guessed `filled` (SPEC-BE §6).

**Account-constraint list (S-5).** `phoenix_program.key() == EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`; `trader_account.authority == policy.owner_wallet`; `trader_account.position_authority == authority_pda` on every through-the-rope path (`NotDelegated`); `market` and `seat` constrained to the market config of an allowlisted market (`MarketNotAllowed`); `policy` PDA seeds verify against `owner_wallet`; the oracle price account is constrained to the market's configured feed. A wrong program id or seat in the account set fails before any CPI (S-9e).

**Daily-loss semantics (ADR-5, S-11).** The invariant is `D = B − E_now`, every input on-chain: `B` from the policy account's `baseline` (the latest snapshot whose `taken_at` precedes UTC midnight, maintained at snapshot-write time by the promotion rule in §3.14), `E_now` from `hawkeye::ViewMargin` in the same instruction. Without a valid baseline there is no `D` — baseline validity is checked **before** the limit comparison (SPEC-BE §5.5 step 4), and a stale baseline (> 60 min) or none is `StaleBaseline`, fail-closed for risk-increasing orders only; reduce-only, cancel and close stay available; a policy armed today accepts de-risk orders only until the first UTC-midnight baseline promotion, and the owner refreshes with one `snapshot_equity` signature once the window opens. A post-midnight snapshot is never the baseline; an overnight move between the last snapshot and midnight is measured from that snapshot, never a lazily rolled value. The limit stops new risk only — no program path closes a position because of `DailyLossLimit` alone (FR-04).

**Tripwire enforcement.** The program reads the oracle price account at order time: stale (`oraclePriceSlot` older than `tripwire_stale_slots`) or diverged (`|oracle − mark|/mark > tripwire_divergence_bp`) → `VenueTripwire` on risk-increasing, and `trip` may flip `trip_state → reduce_only`. The keeper's tripwire observation is demonstrative only (G-7); it never writes `trip_state` as enforcement. What Phoenix itself accepts under a stale oracle is unknown until measured on the fork (SPEC-BE §13); this program's refusal is the only stale-oracle behaviour this document asserts.

---

## 8. Test mapping

Every invariant and gate has its LiteSVM test on the real Phoenix binaries: fixture `phoenix-rise-litesvm-test`, TypeScript fixture `default-localnet.json`, helpers `delegate_position_authority`, `add_pda_trader`, `try_setup_flight_builder` (binaries fetched from mainnet or local SBF; there is no Phoenix devnet — write-path study §4.4 [P31] (archived privately), read 2026-12-05). Test ids are the CI gates of SPEC-BE §12.1.

| Invariant / gate | Test | Expected |
|---|---|---|
| S-1, G-6, FR-10 | S-9a: unauthenticated risk-increasing `order` | Typed `UnauthorizedAgent`, no state change; then same order from an allowlisted Agent passes |
| S-1 | S-9f: revoked Agent signs | `UnauthorizedAgent` |
| S-3 | S-9b: Agent over post-fill leverage | `LeverageCapExceeded` refused before CPI |
| S-2, FR-08 | S-9c: permissionless `trip`, condition false | `ConditionNotMet`; no state change |
| S-2, FR-08 | S-9k: `trip_close` with auto-close off | `ConditionNotMet` |
| S-2 amendment | S-9l: `kill` then Agent order; non-owner `kill` | Agent refused; owner order passes; non-owner `kill` → `OwnerOnly`; `trip` never sets `killed` |
| S-4, FR-11 | S-9d: forged return data | `BadReturnData`; not placed; state re-read from trader account |
| S-5 | S-9e: wrong program id in account set | `AccountMismatch`/typed refusal before CPI |
| S-5, G-1, G-4 | Delegation lifecycle | `create_policy_and_delegate` sets `position_authority == authority_pda`; `revoke_delegation` (and the direct wallet unset) restores the wallet |
| S-11, FR-05 | S-9g–j: no pre-midnight snapshot; 59 vs 61 min; post-midnight only; overnight move | `StaleBaseline` on risk-increasing only; pass at 59 min; post-midnight never the baseline |
| FR-04 | S-12 daily-loss crossing | Equity moved past the limit → next risk-increasing `DailyLossLimit`; reduce-only passes |
| FR-06, G-7 | Tripwire both ways on the fork | Pusher stopped → `VenueTripwire` typed refusal + `trip` succeeds; pusher resumed → risk-increasing restored |
| FR-09 | `trip_close` toggle on + condition true | Reduce-only close lands within `max_slippage_bp` |
| FR-13, G-3 | `try_setup_flight_builder` fill through `order` | Builder fee accrues to the program's builder code |
| S-8, FR-14 | Any refusal case | Domain refusal lands as a **successful** tx: `Refusal` event with correct `reason` and `check_index`, no state change (sole exception: the §3.9 check-5 tripwire breach lands `trip_state → reduce_only`); misuse cases (`OwnerOnly`, `ConditionNotMet` gate) abort with no row |
| S-6, FR-15 | Non-owner `set_limits`/`add_agent` | `OwnerOnly`; owner change emits `PolicyTransition` with previous and new |

---

## Unverified register

| Item | Status |
|---|---|
| Phoenix-side stale-oracle acceptance (risk-increasing and reduce-only) | [UNVERIFIED] — G-7 finding, measured on the labelled fork Day 1 and recorded in SPEC-BE §13; never asserted here |
| Exact `hawkeye::ViewMargin` account list for SOL vs cbBTC collateral (simulation required for non-SOL collateral) | [UNVERIFIED] — pinned from write-path study §4.3 P26 + freshness recon A5 [E70] (archived privately); confirmed against the 0.17.0 typed context at build time |
| `DelegateTrader` unset CPI shape vs direct wallet signature for `revoke_delegation` | [UNVERIFIED] — the direct wallet path is the G-4 guarantee; the program CPI path is confirmed against `phoenix-rise` 0.17.0 contexts |
| Oracle price account ↔ market binding field on the market config | [UNVERIFIED] — read from the Phoenix market account at build time; constraint written once confirmed |
| Flight mainnet builder-fee global cap | [UNVERIFIED] (LiteSVM default 100 bp; write-path study §3 (archived privately)) |
