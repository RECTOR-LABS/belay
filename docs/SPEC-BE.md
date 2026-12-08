# belay — Backend Specification (SPEC-BE)

**Status:** backend specification, written 2026-12-05 for the Solana "Perps and Prediction Markets" hackathon (Solana Foundation main track, submissions close 2026-12-08 21:00 UTC). **Not approved for implementation.** Normative approach: contract §7B, "the Guardian" — an Anchor policy program holding `position_authority` (a PDA) on the owner's existing Phoenix perps account via `DelegateTrader`, enforcing the owner's rope on-chain on every order any allowlisted agent signs through it. Fork-floor demo (labelled mainnet fork); mainnet deploy is a stretch only if the CPI path proves early. Brand `belay`; production domain `belay.rectorspace.com`; repo `RECTOR-LABS/belay`.

**Scope line:** this document is normative for every server-side and on-chain-adjacent behaviour: stack and provider contracts, data model, domain math, policy checks, the BE↔FE API contract, durability, gates and tests. The frontend consumes §8 verbatim; it never calls an endpoint §8 does not define.

**Normative sources + legend:** **[NORMATIVE]** = acceptance criterion (correct iff it holds); **[GATE]** = Day-1 precondition; a gate failure before Day 7 is a re-target decision, not a workaround. Authority order on conflicts: PRD > DESIGN-ADR > DESIGN > SPEC-BE > SPEC-FE > SPEC-UIUX. Current-state facts cite the private recon archive by section (verified 2026-12-05 unless stated; primary sources archived privately); anything not verified live is marked `[UNVERIFIED]` and listed in the unverified register.

> **Mandatory judge path (frozen at the internal judge simulation, 2026-12-05).** 0:00–0:20 the Phoenix rule on screen: a position authority "cannot withdraw collateral from Phoenix". 0:20–0:50 the trader's wallet signs one transaction, `DelegateTrader`, setting the policy program's PDA as `position_authority`; the mandate reads 5× maximum leverage, one market, 2% daily loss, reduce-only trip, kill switch. 0:50–1:30 the agent asks for 10× — refused on-chain, program log shown, refusal recorded; asks for 3× — filled through Flight, two signatures. 1:30–2:10 the agent attempts a withdrawal — Phoenix rejects it (authority-only instruction); the owner flips the kill switch and the agent is refused; stated plainly that the owner's own wallet keeps full control. 2:10–2:40 agreement check: the policy's Hawkeye margin read equals the Phoenix API's margin for that account. 2:40–3:00 limits: Phoenix only; binds whoever signs through the guardian, not the owner's wallet; program beta, unaudited; test counts.

## 1. Stack and provider contracts

**Application stack (normative).** Next.js 16 on **Vercel Functions with Fluid compute**, region pinned **`iad1`**, `maxDuration` set to **800 s** on every streaming route (WebSocket/SSE), the Pro-plan maximum (provider platform recon §2 [V5][V9][V10], verified 2026-12-05; archived privately). Schema library: **Zod** — the single source of truth for the BE↔FE boundary; every API response in §8 has a Zod schema exported from a shared package that SPEC-FE parses at the network boundary. Hashing: ledger identity is `(network, signature, kind-disambiguated instruction ordinal)` — same-kind bundled repeats are a documented residual, replaced when webhook-path attribution lands; record digests use SHA-256 where a stored payload must be detected as changed. Storage: **Neon Postgres** (system of record) and **Upstash Redis** (cache, pub/sub, dedupe locks, streams) — nothing durable in function memory or local disk; local files never hold state. Hosting: Vercel Pro.

**Program stack (normative).** The policy program is Anchor on Rust, CPI into Phoenix through the `phoenix-rise` crate **0.17.0** (`features = ["cpi"]` typed contexts); TypeScript clients and tests use the npm `@ellipsis-labs/rise` SDK **0.13.0**. Two artifacts, both released 2026-12-04 — the crate pins the program's CPI, the npm SDK pins clients and tests; never conflated (recon write-path study §4.3 [P27], verified 2026-12-05; archived privately). LiteSVM fixtures run the real Phoenix binaries (§12.1).

**Providers.** Adding a provider beyond this table is a RECTOR-approved scope change.

| Provider | Role | Required surface | Explicitly not required | Limits, cost, durability (contract §6 facts) | Source |
|---|---|---|---|---|---|
| Vercel Functions (Fluid) | API, ingest, queue consumers, SSE/WS relay | `maxDuration` 800 s; 4 GB / 2 vCPU max; 4.5 MB bodies; 1,024 FD/instance; iad1 | Edge runtime, multi-region, 1,800 s duration (beta) | $20/mo Pro fee incl. $20 credit; invocations $0.60/1M; transfers beyond the 1 TB CDN tier $0.15/GB; stateless — no durability guarantee, all state external | 05 §2 [V1][V5][V7] |
| Neon Launch | System of record + append-only event ledger | Pooled `DATABASE_URL`, PITR window 7 d, region `aws-us-east-1` (= iad1) | Read replicas, branches beyond preview | $0.106/CU-h + $0.35/GB-mo; durable: WAL quorum + object storage; ledger writes `INSERT … ON CONFLICT (event_id) DO NOTHING`; **ACID, the only durable store** | 05 §3–§4 [N1][N5][N7] |
| Upstash Redis (iad1) | Cache, pub/sub, Redis Streams cursors, `SET NX` dedupe locks, price snapshots | Fixed 1 GB plan ($20/mo); eviction **off** on state-bearing keys; a separate evictable DB for price snapshots | Pub/sub as a durable transport (it is not) | Persistent on disk, replication on paid plans (single-leader; brief unavailability on election); Redis Stream IDs are the resume cursor; not a ledger | 05 §4.3 [U1][U3][U5] |
| Vercel Queues | On-platform fan-out ingest → consumers | Topics, consumer groups, idempotency keys, visibility timeout | FIFO (approximate order only), a built-in DLQ (there is none) | **At-least-once ⇒ dedupe on insert**; messages ≤100 MB; retention ≤7 d; pinned to the publishing deployment; Beta — pin SDK versions, keep the QStash fallback designed. **If a dead-letter queue is required, QStash is the DLQ provider** (PAYG $1/100K msg; DLQ retention 7 d; iad1 region; `Upstash-Deduplication-Id` dedupe on publish) | 05 §3 [V17][V18][U6][U10] |
| Vercel Daemon | Always-on venue-socket subscriber + keeper | Dockerfile image; prod only; no inbound; ≥2 instances; SIGTERM + 30 s grace | Autoscaling, inbound HTTP, preview deployments (`vercel dev` does not run daemons) | Public Beta; Pro quota 16 vCPU/32 GiB; "an instance can stop at any time" — every job idempotent, ack after DB commit, state only in Neon/Redis; ≈ $25–109/mo per 2 GiB instance | 05 §2, §7 [V13][V14][V15] |
| Helius (Solana RPC — the one deliberate external) | RPC reads, tx submission, WS subscriptions for the fork-RPC path | Developer plan $49/mo: 50 RPS, 10 M credits, standard WS, webhooks | LaserStream gRPC mainnet ($499/mo Business — not needed; the venue read path is Phoenix's own API) | Webhooks at-least-once, 200-in-1-s, 3 retries then drop, auto-disable ≥95% failure ⇒ reconciliation sweep; credits 1/RPC, 10/`getProgramAccounts` | 05 §3, §4.6 [H1][H4][H5] |
| Phoenix venue API | Venue evidence read path (§7) | REST `perp-api.phoenix.trade` + WS `/v1/ws` (`traderState`, `marketStatsV2`, `allMids`) | JWT auth (only for higher limits — not needed at demo scale), position writes via venue-built txs | Free, keyless for reads; "share one subscription per market or trader and fan out locally"; numeric limits unpublished, back off on `429` | 03 A1 [P1][P8][P12]; 11 §2.1 |

**Secrets.** Vercel Secret env vars per environment; KMS (Beta) for signing material; RPC keys and the keeper's signing key server-side only; never bake secrets into Daemon images (Daemons receive deployment env vars). Rotation is followed by an immediate redeploy of every consuming environment (05 §10.13). No public RPC proxy (fair-use rule) — WAF rate limits keyed IP+JA4 on `/api/*` (05 §10.20, [V4][V37]).

## 2. Architecture overview

Shape: **Variant C, "queue-and-cursor risk and alerts plane", extended with an always-on venue-socket subscriber** (the OSS architecture references §5 Variant C, read 2026-12-05). The extension is mandatory: serverless functions cannot hold the Phoenix socket across invocations (the perps-infrastructure recon A4 point 1), so a Vercel Daemon owns the outbound venue WebSocket and feeds Redis; Functions serve reads and relays.

**Module boundaries.** `program` (the Guardian Anchor program — enforcement, §6), `daemon` (venue subscriber, keeper, fork Pyth pusher), `ingest` (webhook/queue consumers → ledger), `domain` (the §5 math, shared with tests), `api` (the §8 contract), `relay` (SSE/WS over Redis Streams). The UI never writes chain state directly except by handing the owner's signature to a transaction the API builds.

```mermaid
flowchart TB
  subgraph Chain["Solana — mainnet or labelled fork"]
    PH[Phoenix programs] ; PY[Pyth oracle] ; GP[Guardian program]
  end
  subgraph Daemon["Vercel Daemon (always-on, iad1, 2+ instances)"]
    SUB[Venue-socket subscriber: traderState + marketStatsV2, slot-guarded writes]
    KP[Keeper: hourly snapshot_equity; tripwire evaluation; trip_close]
    PUSHER[Pyth pusher — fork only, stoppable on command]
  end
  subgraph Vercel["Vercel Functions (Fluid, iad1)"]
    ING[Ingest: verify, normalize, enqueue event_id=(network,signature,kindOrdinal:kind)]
    Q[Queues consumer]
    API[Dashboard API: s-maxage 5-30s + SWR; as-of on every number]
    SSE[SSE relay over Redis Streams, cursor resume]
  end
  NEON[(Neon: events, policies, refusals, snapshots, cursors)]
  REDIS[(Upstash Redis: cache, dedupe, streams)]
  UI[Next.js UI]
  PH --> SUB --> NEON ; PY --> PUSHER --> PH
  SUB --> Q --> ING --> NEON
  NEON --> API --> UI ; REDIS --> SSE --> UI
  NEON -- due jobs --> KP --> GP ; GP --> PH
  UI -- sign --> OW[Owner wallet] --> GP
```

**Absolute invariants [NORMATIVE], each enforced by test:**

| # | Invariant | Enforced by |
|---|---|---|
| A-1 | Events are keyed `event_id = (network, signature, kind-disambiguated instruction ordinal)`; a duplicate insert is a no-op, never a second row. | Ledger duplicate/gap injection test (§12.1) |
| A-2 | Cursors never pass unprocessed work; on restart work resumes from the cursor, and gap-fill replays from it. | Cursor-resume and replay tests (§12.1) |
| A-3 | Webhooks and queues are at-least-once; every consumer dedupes on insert by natural key before any side effect. | Duplicate-injection test |
| A-4 | Stored row slots never decrease per entity; a stale-slot write is rejected. | Slot-guard DB-trigger test (`07` §5 Variant C correctness invariants; templates indexer slot-guarded writes, MIT) |
| A-5 | Every displayed number carries its as-of slot or timestamp; the API never returns a number without one. | API contract test: schema rejects a missing `asOf` |
| A-6 | Risk-increasing enforcement happens on-chain, in the Guardian program, before any Phoenix CPI; the server plane records, it never decides. | S-9 LiteSVM negative tests (§12.1) |
| A-7 | The server plane holds no keys that can move user funds: zero custody; the keeper signs only with the policy PDA it is delegated. | Key-inventory test + S-1/S-5 on-chain checks |
| A-8 | Nothing durable lives in function memory, `/tmp`, or Daemon local disk; Neon and Redis are the only stateful stores. | Restart/kill test: kill -9 a Daemon mid-job, state survives |

## 3. Pipeline stages

Deterministic, numbered; each stage is idempotent and safe to re-run.

| # | Stage | Runs on | Input → output | Failure semantics |
|---|---|---|---|---|
| 1 | Subscribe | Daemon | Phoenix WS `traderState` (per authority+`pda_index`), `marketStatsV2`, `allMids` → slot-guarded Redis writes | Disconnect → cursor frozen, exponential backoff reconnect, resume from last slot/sequenceNumber |
| 2 | Fan-out | Daemon | Redis stream per tracked account → publish to Vercel Queues with idempotency key `event_id` | Queue publish failure → message stays in the Redis stream until acked by the consumer |
| 3 | Normalize/ingest | Function (queue consumer) | Raw venue event → typed row; decode, validate; `INSERT … ON CONFLICT DO NOTHING` into the Neon ledger | Duplicate → no-op; poison → retry, then QStash DLQ (contract §6) |
| 4 | Reconcile | Scheduled function | Diff received signatures vs chain (`getSignaturesForAddress` sweep), re-queue gaps; diff cursors against chain height | Idempotent; safe under cron at-least-once jitter (05 §6 [V21]) |
| 5 | Serve | Function (API) | Read model recomputed on read: latest snapshot + latest price; `s-maxage` 5–30 s + SWR; as-of on every number | DB down → 502 with 30 s error cache; CDN serves last good copy |
| 6 | Relay | Function (SSE/WS) | Redis Streams XREAD → client; `Last-Event-ID` / stream-ID resume | Reconnect before `maxDuration` 800 s; client resubscribes with cursor |
| 7 | Keep | Daemon keeper | Hourly `snapshot_equity` (permissionless), tripwire evaluation, `trip_close` when armed and due, fork-RPC targeting per G-7 | Leader election via Redis `SET NX EX`; on-chain instructions are idempotent no-ops when conditions are false |
| 8 | Record | Function + program | Refusals, trips, snapshots persisted with typed reason, slot, previous/new values | A refusal is first-class product data; the owner sees every one (FR-14) |

## 4. Data model

All rows carry `created_at`, `updated_at` (UTC ISO-8601 in text, `timestamptz` in Postgres) and `slot` where chain-derived. Units: USD to the cent (integer cents in code); prices at venue precision; durations seconds; slots integers; rates `bp`.

| Entity | Required fields |
|---|---|
| `policy` | `policy_pda`, `owner_wallet`, `delegate_state` (enum), `max_leverage`, `max_notional_per_market_bp`, `max_notional_total_bp`, `daily_loss_limit_usd`, `max_slippage_bp`, `auto_close_enabled` (bool, default false), `trip_state` (enum), `markets_allowlist[]`, `agents_allowlist[]`, `updated_slot` |
| `event` (ledger) | `event_id` **UNIQUE** `= (network, signature, kind-ordinal:kind)`, `slot`, `kind` (enum), `payload_json`, `digest_sha256`, `received_at` |
| `refusal` | `signature`, `policy_pda`, `agent_key`, `reason` (typed enum §6), `details_json`, `slot`, `created_at` |
| `snapshot` (day baseline candidates) | `policy_pda`, `equity_usd_cents`, `taken_at` (UTC), `slot`, `writer` (enum `order_path` \| `keeper` \| `owner`), `signature` |
| `order_record` | `signature`, `policy_pda`, `agent_key`, `market`, `side`, `notional_usd_cents`, `risk_class` (enum), `outcome` (enum), `landed_slot` |
| `receipt` | Per §8.2 fixed field set |
| `cursor` | `(stream, entity)` unique; `last_slot`, `last_seq`, `updated_at` |
| `delivery` (alert/rescue notifications) | `channel`, `message_id`, `dedupe_key`, `sent_at`, `acknowledged_at`, `state` (enum) |

**Closed enums [NORMATIVE] — SPEC-UIUX and SPEC-FE reference these by name, never synonyms:**

| Enum | Values |
|---|---|
| `delegate_state` | `wallet_authority` · `policy_pda` |
| `trip_state` | `armed` · `reduce_only` (venue tripwire) · `killed` (kill switch) |
| `risk_class` | `risk_increasing` · `reduce_only` · `cancel` · `policy_transition` |
| `outcome` | `filled` · `refused` · `pending` · `unknown` (never guessed; §6) |
| `refusal_reason` | Full typed list in §6 (closed) |
| `margin_health` | `healthy` · `watch` · `danger` · `at_risk` — derived only from the venue-reported liquidation price and mark price via the §5.2 thresholds; no invented 0–100 score |
| `freshness` | `live` · `delayed` · `stale` · `disagrees` (G-5 divergence beyond tolerance) |
| `delivery_state` | `pending` · `sent` · `delivered` · `failed` |

**Timestamp and slot semantics.** Chain-derived truth is ordered by `slot` (target slot ≈ 200 ms; `finalized` ≈ 150 ms behind production, Alpenglow mainnet since 2026-10-21 — `07` §5 chain anchors). Ledger rows carry the venue's `slot` and, where deltas apply, the venue `sequenceNumber`. Balances, equity and PnL decisions use `finalized`-grade data; `processed`-grade updates are UI hints only (05 §10.18). Wall-clock fields (`taken_at`, `sent_at`) are UTC ISO-8601 and never substitute for a slot in any chain-facing comparison — the day baseline uses `taken_at` only because the baseline rule is a wall-clock rule (§5).

**Hash layers.** Layer 1: identity `(signature, ix_index)` (dedupe). Layer 2: `digest_sha256` over the canonicalized payload (change detection, replay verification). Layer 3: aggregate receipts (§8.2) carry the signature set they summarize.

## 5. Domain model [NORMATIVE]

### 5.0 Base model — copied verbatim from DESIGN §8

Units: USD to the cent; prices at venue precision; durations in seconds in code and data; timestamps UTC ISO-8601; Solana slots as integers; rates in basis points (`bp`).

| Concept | Definition, units, formula |
|---|---|
| Account equity `E` | Realised + unrealised, read on-chain via `hawkeye::ViewMargin` at slot `s`. USD to the cent. |
| Leverage `L` | `L = notional / E`, notional in USD to the cent. The rope's `max_leverage` is checked on the **post-fill** state: `L_after ≤ max_leverage`. |
| Per-market exposure cap | `notional_market ≤ max_notional_per_market_bp × E / 10_000`. |
| Total exposure cap | `Σ_market notional ≤ max_notional_total_bp × E / 10_000`. Remaining headroom is `cap − current`, checked before the CPI. |
| Limit-price band | A market order is refused unless `|limit_or_expected − reference| ≤ max_slippage_bp × reference / 10_000`, reference = Hawkeye or mark price; or the order is post-only. |
| Day baseline `B` | The latest on-chain equity snapshot whose timestamp precedes UTC midnight. Written by the permissionless `snapshot_equity` instruction: by the policy program before every order it signs, and by the keeper at least hourly. A program cannot read past equity; without a snapshot there is no baseline. |
| Loss today `D` | `D = B − E_now` (equity drop since the baseline, realised + unrealised). |
| Daily loss limit check | Refuse the risk-increasing order when `D ≥ daily_loss_limit_usd`. **The limit stops new risk; open positions can keep losing; the limit never closes a position by itself.** |
| StaleBaseline | If the newest pre-midnight snapshot is older than 60 minutes, risk-increasing orders fail closed with `StaleBaseline`; reduce-only, cancel and close remain available; the Owner refreshes with one signature. A post-midnight snapshot is never used as the baseline. An overnight move between the last snapshot and midnight is measured from that snapshot, never from a lazily rolled value. |
| Auto-close at limit | Owner-set toggle, default off. When on, anyone may call `trip_close` while `D ≥ daily_loss_limit_usd` holds on-chain: a reduce-only market close bounded by `max_slippage_bp`. Gaps, halted markets and oracle bands can make the close land beyond the limit — the UI says so. A real cap exists only through this toggle. |
| Venue tripwire | Oracle stale (`oraclePriceSlot` older than `tripwire_stale_slots`) or diverged (`|oracle − mark| / mark > tripwire_divergence_bp`) → policy state `reduce_only`. Under a stale oracle it is **our** policy program that refuses risk-increasing orders (typed error, before any CPI), while its own permissionless reduce-only, cancel and close paths stay available. What Phoenix itself accepts under a stale oracle is UNKNOWN — the perps program is closed and the local `phoenix-v1` clone is the old spot DEX (not evidence). This is a recorded G-7 finding, measured on the fork and specified in SPEC-BE §13; no venue-side stale-oracle behaviour is ever asserted. Exits under a stale oracle are scoped to our program's permissionless surface. Phoenix price validation is exercised in the fresh case only. |
| Rope | The Owner-visible budget in the UI: leverage cap, allowed markets, daily loss limit (plus the auto-close toggle and slippage cap). Copy rule: "stops adding risk after $X lost today", never "lose at most $X". Mandate shorthand "2% daily loss" is computed once at arm time as 2% of baseline equity and frozen into `daily_loss_limit_usd`; the rope displays USD only. |
| What-if line | Computed from the account's actual positions (entry, size, collateral, liquidation price) by these formulas, displayed with its assumptions and labelled modelled; no illustrative numbers in product copy (S-10). |

Assumptions published with any modelled number: margin read source (`hawkeye::ViewMargin`), mark/oracle reference and slot, snapshot timestamp. Every displayed number carries its as-of.
### 5.1 Liquidation price sourcing (per venue)

| Source | Value | Use | Trust class |
|---|---|---|---|
| Phoenix margin calculator (Rise SDK `computeTraderMarginFromInputs` / Hawkeye `ViewMargin`) | Liquidation price computed from on-chain trader state | The policy's own read and the what-if line | **venue-modelled** |
| Phoenix REST `GET /v1/trader/state/{authority}` | Venue-reported `margin`, `capabilities`, per-subaccount state, `slot` | The agreement-check leg (G-5) and dashboard cross-check | **venue-reported** |
| Jupiter Perps REST `https://perps-api.jup.ag/v1` | Venue `liquidationPrice` | Awareness only in this slice — no delegation exists; roadmap (`11` §2.2 [J1][J5][J6]) | **venue-reported** |

**Agreement rule [NORMATIVE].** `liquidation_price(modelled)` must equal `liquidation_price(venue)` within tolerance `T = 10 bp of the venue value` (G-5 tolerance, frozen here). The **margin leg** — the frozen beat's comparison — is checked on the same tolerance: the policy's Hawkeye margin read must equal the Phoenix API's reported `margin` within `T = 10 bp` of the venue value. Both comparisons run server-side; the UI renders both. Beyond tolerance the freshness enum is `disagrees`; the UI shows "disagrees" — never a silently wrong number. Tolerance holds in the demo run (FR-12) and is re-measured on the fork on Day 1.

### 5.2 Margin health thresholds

Derived only from the venue-reported (or venue-modelled) liquidation price `P_liq` and mark price `P_mark`, with the position's side so distance is direction-correct: distance `d = |P_mark − P_liq| / P_mark`.

| State | Condition |
|---|---|
| `healthy` | `d ≥ 0.25` |
| `watch` | `0.10 ≤ d < 0.25` |
| `danger` | `0.05 ≤ d < 0.10` |
| `at_risk` | `d < 0.05` or the venue reports a `reduce_only`/`frozen` capability state |

### 5.3 Time to liquidation (modelled)

`ttl_seconds = (d × P_mark) / σ_per_s`, where `σ_per_s = σ_daily / √86 400` — per-second scaling of the trailing-24 h realized volatility `σ_daily` of the venue mark (drift 0; σ sampled at the marketStatsV2 tick, ~2 s observed for SOL, `03` A4). Always displayed with its assumptions (drift 0, the stated σ window, per-second units) and its as-of slot; it is **modelled**, never a venue number.

### 5.4 Scenarios (known-answer spine for §12)

| Scenario | Expected |
|---|---|
| Fresh snapshot 59 min old, `D < limit` | Order passes |
| Snapshot 61 min old, `D < limit` | Risk-increasing refused with `StaleBaseline`; reduce-only passes |
| Only snapshot is post-midnight | Baseline = last pre-midnight snapshot; if none exists → `StaleBaseline` |
| Overnight move between last snapshot and midnight | Measured from that snapshot, never a lazily rolled value |
| `D` crosses the limit with auto-close off | Refusals typed `DailyLossLimit`; no close is sent |
| `D ≥ limit`, auto-close on, slippage band violated at fill time | Close attempted once; band breach → typed refusal, one retry after re-quote, then `unknown` |
| Oracle pusher stopped on fork | Risk-increasing refused typed `VenueTripwire`; permissionless exits pass; pusher resumed → restored |
| Forged CPI return data | `BadReturnData`; order treated as not placed; state re-read from trader account |

### 5.5 Decision-rule precedence

Evaluated in order; the first failure is the typed outcome; **all checks precede any Phoenix CPI** (S-3):

1. Signature authority — Owner or allowlisted Agent, else `UnauthorizedAgent` (S-1).
2. Kill switch / trip state — `killed` refuses everything but Owner reduce-only/cancel; `reduce_only` refuses risk-increasing with `VenueTripwire`.
3. `NotDelegated` — the trader account's `position_authority` must equal the policy PDA (S-5).
4. Daily-loss gate — compute `D` from `B` and live `E`; `D ≥ limit` → `DailyLossLimit`; stale baseline → `StaleBaseline` (checked first: without a valid baseline `D` is undefined, so baseline validity precedes the limit comparison).
5. Market allowlist; per-market and total exposure caps; post-fill leverage cap.
6. Limit-price band (or post-only).
7. CPI, then response authentication (S-4) — `BadReturnData` ⇒ not placed, state re-read.
8. Ledger record + `Refusal` event on any refusal (S-8).

## 6. Fail-closed thresholds and typed outcomes [NORMATIVE]

| Check | Default threshold | Failure outcome (typed, closed) | What must never happen |
|---|---|---|---|
| Caller authentication (S-1) | Signer ∈ {Owner} ∪ agents allowlist | `UnauthorizedAgent` — no state change | An unallowlisted key reaching the CPI |
| Delegation (S-5) | Trader account `position_authority == policy PDA` | `NotDelegated` | Enforcement assumed without reading delegation state |
| Delegate build (S-5 inverse) | Trader account has no `position_authority` (or it is the wallet) | `AlreadyDelegated` | Building a second delegation over an existing mandate |
| Trader-account creation (build guard) | No existing Phoenix trader account for the authority | `TraderAccountExists`; account lookup with none → `NoTraderAccount` | Creating a duplicate account; guessing an account that is not there |
| Day baseline (S-11) | Newest pre-midnight snapshot ≤ 60 min old | `StaleBaseline` — risk-increasing refused; reduce-only/cancel/close stay open | A post-midnight snapshot used as baseline; a lazily rolled value |
| Daily loss (S-3) | `D < daily_loss_limit_usd` | `DailyLossLimit` | Any automatic close when auto-close is off |
| Market allowlist | Market ∈ allowlist | `MarketNotAllowed` | A CPI to a non-allowlisted market |
| Exposure caps | Remaining headroom ≥ order notional (per-market and total) | `ExposureCapExceeded` | Headroom computed from a stale equity read |
| Leverage cap | `L_after ≤ max_leverage` on post-fill state | `LeverageCapExceeded` | Pre-fill leverage substituted for post-fill |
| Limit-price band | `|expected − reference| ≤ max_slippage_bp × reference / 10_000`, or post-only | `SlippageBandExceeded` | A market order sent unbounded |
| Venue tripwire | `oraclePriceSlot` age ≤ `tripwire_stale_slots` (default 30 slots ≈ 6 s); `\|oracle − mark\|/mark ≤ tripwire_divergence_bp` (default 100 bp) | `VenueTripwire` — policy flips `reduce_only`; exits stay open | A risk-increasing order sent while stale/diverged |
| Permissionless condition (S-2) | `trip`/`trip_close` called only while its on-chain condition is true (auto-close toggle must be on for `trip_close`) | `ConditionNotMet` | A trip executed with the condition false |
| CPI response (S-4) | Decoder succeeds; return-data program id == Hawkeye `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` | `BadReturnData` — order treated as **not placed**, state re-read from the trader account | Trusting unverified return data |
| Policy transition (S-6) | Owner signature present | `OwnerOnly` | A non-owner changing allowlist/limits/toggles |
| Venue read path | WS message age ≤ 10 s, else REST refresh | `VenueReadStale` → freshness `delayed`/`stale`; numbers still shown with as-of | Rendering without as-of, or a fabricated fallback value |
| RPC provider | `429` → backoff; 4xx ≠ 429 → fatal alert, not retried (`07` §5, explorer classification) | `UpstreamFatal` — page returns last good data marked stale | Retry storms against a failing provider |

Every failure outcome is a typed failure or an explicit `unknown` receipt — never a default answer (contract §8.3).

## 7. Venue evidence adapter — Phoenix

**7.0 Subscription lifecycle.** One Daemon instance owns the venue socket per tracked account; the account set is read from Neon at start and re-read on `SIGHUP`-equivalent config ticks. The subscriber joins `traderState` for each `(authority, pda_index)`, `marketStatsV2` and `allMids` per allowlisted market, and writes each message into the account's Redis stream (capped `MAXLEN`) before any fan-out, so a crash replays from the stream rather than losing frames. Sequence-number gaps inside a `traderState` delta burst force an immediate REST resync of that account before further fan-out. Connection loss follows the retry ladder: immediate reconnect, then exponential backoff capped at 30 s; 5 consecutive failures page operations and set `freshness = stale` for every account on that socket.

**7.1 Live orientation/unit checks.** On connect (and in CI fixtures) the adapter asserts: WS handshake on `wss://perp-api.phoenix.trade/v1/ws` returns `subscriptionStatus: subscribed`; every `traderState` message carries `slot`; deltas carry `sequenceNumber` monotonically per channel; `marketStatsV2` carries `oraclePrice` **and** `oraclePriceSlot`; prices are in the venue's precision (SOL markets observed ~5-slot ≈ 2 s tick spacing, `03` A1/A4, read 2026-12-05). Any violation parks the account in `freshness = stale` and triggers a REST resync.

**7.2 Rate budget, cache TTL, token bucket, ceilings, retry classes.**

| Surface | Budget | Cache TTL | Retry class |
|---|---|---|---|
| WS `traderState` per (authority, `pda_index`) | One shared subscription per tracked account, fanned out locally (venue guidance, `03` A1) | n/a (push) | reconnect + resume from slot/sequence |
| WS `marketStatsV2` / `allMids` | One per market | Redis snapshot, overwrite on message; 10 s staleness bound before REST refresh | reconnect + REST fallback |
| REST `GET /v1/trader/state/{authority}` | Token bucket: ≤ 6 requests/min/account (well under unpublished limits; JWT would raise them — not used) | 5 s (`s-maxage 5 + SWR`) | 429 → exponential backoff (class R1); 5xx → backoff + fallback to WS snapshot (R2); schema violation → fatal alert (R3) |
| RPC reads (fork-RPC path, G-7) | Helius Developer 50 RPS shared | 2 s for chain-derived reads | R1/R2/R3 per §6 |

Per-run ceilings: the API serves at most one upstream fetch per request window (CDN converges pollers); the keeper performs ≤ 1 `snapshot_equity` per policy per hour plus the per-order snapshot written by the program itself.

**7.3 Data-quality controls.** Slot monotonicity guard on every write (A-4); `sequenceNumber` gap detection forces a REST resync; every stored value keeps its raw payload (`payload_json` + digest) so decoders can be re-run; the G-5 agreement check runs continuously server-side and its state is exposed in §8 so the UI can render `disagrees`; on-chain math uses `hawkeye::ViewMargin` — accounts with SOL or cbBTC collateral need Hawkeye simulation rather than the naive calculator (`03` A5 [E70]).

## 8. API contract (BE↔FE) [NORMATIVE]

Every response body validates against a shared Zod schema; every number carries `asOf: {slot?: int, at?: ISO-8601}`. Fork-labelled data carries `network: "mainnet-fork"`.

| Endpoint | Body / query | Outcomes |
|---|---|---|
| `GET /api/state?policy=<pda>` | — | 200 `{policy, rope, tripState, freshness, ownerStatusLine}`; domain outcomes are 200 (taxonomy below) |
| `GET /api/positions?policy=<pda>` | — | 200 `[{market, side, size, entry, collateral, liqPriceVenue, liqPriceModelled, agreement: agree\|disagrees, marginHealth, ttl: {seconds, assumptions}, asOf}]` |
| `GET /api/rope?policy=<pda>` | — | 200 `{maxLeverage, markets, dailyLossLimitUsd, autoCloseEnabled, maxSlippageBp, lostTodayUsd, baseline: {equityUsd, takenAt, ageMinutes, fresh: bool}}` |
| `GET /api/events?policy=<pda>&cursor=<streamId>` | — | 200 `{events[], nextCursor}` — ledger events incl. refusals, typed |
| `GET /api/refusals?policy=<pda>` | — | 200 `[{reason, details, slot, agentKey, at}]` |
| `POST /api/orders/build` | `{policy, agentKey, order:{market, side, notionalUsd, kind, limitPrice?}}` | 200 `{transactionBase64, preflightChecks[], signers[]}` — risk-increasing builds require a **typed signed order-intent**: the agent signs the canonical order-intent message with its allowlisted key and the API verifies the signature against the on-chain allowlist with a 60 s replay window before building (API-side shadow of S-1; RECTOR decision 2026-12-05); Owner builds carry the wallet-session context; refusal-class outcomes in-body |
| `POST /api/orders/submit` | `{signedTxBase64}` | 200 receipt (§8.2) |
| `POST /api/delegate/build` | `{mode: delegate\|revoke, owner, rope?: {maxLeverage, markets[], dailyLossLimitUsd, maxSlippageBp, autoCloseEnabled}}` — Owner-wallet signing context; `rope` required for `delegate` mode | 200 `{transactionBase64, preflightChecks[], signers:[owner]}` — builds the unsigned `DelegateTrader` set/unset transaction (delegate mode creates the policy account + mandate in the same transaction, contract §7B); `AlreadyDelegated` in-body on delegate if `position_authority` is already set, `NotDelegated` on revoke if it is not |
| `GET /api/account?authority=<wallet>` | — | 200 trader-account state by authority (venue read; feeds `/connect` paste-preview and the G-5 agreement leg); no account → `NoTraderAccount` in-body |
| `POST /api/account/build` | `{owner}` — Owner-wallet signing context | 200 `{transactionBase64, preflightChecks[], signers:[owner]}` — builds the unsigned Phoenix trader-account creation transaction; `TraderAccountExists` in-body if one exists |
| `POST /api/policy` | Owner-signed `{action: addAgent\|revokeAgent\|setLimits\|setAutoClose\|rearm, previous…, new…}` | 200 receipt; non-owner → `OwnerOnly` in-body; `rearm` moves `trip_state killed → armed` (Owner-only, S-2/S-6) |
| `POST /api/rescue` | `{policy, kind: close, params}` (Owner-signed, routed through the guardian) | 200 rescue receipt: `{signature, slot, landedSlot, postState}`. **No `topUp` kind**: a `position_authority` cannot deposit, so a top-up renders as a direct owner→Phoenix transaction hint, owner-signed outside the guardian — never an endpoint |
| `POST /api/kill` | Owner-signed `{policy}` | 200 receipt `trip_state = killed` |
| `GET /api/stream?policy=<pda>` (SSE) | `Last-Event-ID` cursor | text/event-stream; resume by cursor; reconnect before 800 s |
| `GET /api/health` | — | 200 `{ledgerLag, daemonHeartbeat, cursorLag, freshness}` |
| `GET /api/venue-finding` | — | 200 the recorded G-7 venue finding (§13), `null` until measured |
| `POST /api/csp-report` | browser CSP violation report — `{"csp-report": {…}}` or Report-To `{"body": {…}}`; legacy `application/csp-report` accepted | **deploy-hardening (2026-12-06)**, outside the §8.1 taxonomy (no FE consumer): 204 No Content, empty body; body > 64 KiB → 413; malformed JSON / wrong shape → 400; non-POST → 405; never 5xx on bad input, never reflects the payload; no auth, no persistence — one structured log line per violation with the blocked target reduced to scheme+host |

**8.1 Response taxonomy — three classes.** (i) **Import/validation rejections** — HTTP 400/422, malformed request, schema violation. (ii) **Terminal gate failures** — HTTP 200 with `outcome: refused` and a typed `refusal_reason` from §6 (domain outcomes are 200; a refusal is product data, not an HTTP error). (iii) **Normal receipts** — HTTP 200 with a full §8.2 receipt, including `outcome: unknown` where the chain state is genuinely ambiguous (expired/ambiguous tx confirmation, `07` §4.1 confirmation semantics) — never a guessed state.

**8.2 Receipt schema (fixed field set).** `{signature, policyPda, kind, outcome: filled|refused|pending|unknown, refusalReason?, slot, landedSlot?, asOf, network, checks: [{check, passed, detail}]}` — every field always present; optionals null, never absent.

## 9. Durability, scheduling, idempotency, restart, replay

**Where the loop lives.** The product's loop is: venue/chain event → ledger → read model → owner-visible state; plus the keeper's scheduled actions.

| Concern | Contract |
|---|---|
| Durability | State only in Neon (ledger, policies, refusals, snapshots, cursors) and Redis (streams, dedupe locks, price snapshots). Functions and Daemons are disposable; Neon is ACID and PITR-7 d on Launch; Redis state-bearing keys have eviction off |
| Scheduling | Keeper on the Daemon: **hourly `snapshot_equity`** per active policy (S-11 cadence: per-order snapshots are written by the program itself; keeper snapshots are the hourly floor — snapshot-cadence decision O-2 below), tripwire **observation** from its own WS view — demonstrative only; the authoritative check is the program's on-chain oracle read at order time (RECTOR decision, approval gate 2026-12-05), and the keeper never writes `trip_state` as enforcement — `trip_close` evaluation ≤ 5 s cadence when armed. Reconcile cron: signature diff vs chain, cursor-vs-chain diff. Cron/Schedules are at-least-once with 1/min precision and jitter — every scheduled job is idempotent and leader-elected via Redis `SET NX EX` |
| Idempotency | Ledger `ON CONFLICT (event_id) DO NOTHING`; queue publishes carry idempotency keys; alert/notify dedupe key `(rule, event_id)` (watchtower invariant, MIT); on-chain instructions are no-ops when their condition is false |
| Delivery semantics | Webhooks and queues at-least-once ⇒ **dedupe on insert** (contract §6); exactly-once *effect* via dedupe key + pending queue; sinks retry on 429 with backoff, message stays `pending` until acked |
| Restart | Daemon crash/deploy: in-process state discarded; subscriber resumes from the Redis cursor (last slot + sequenceNumber); keeper leader election re-forms; a mid-flight `trip_close` is safe to re-evaluate (on-chain condition re-checked) |
| maxDuration discipline | Every WS/SSE route reconnects (server-side) or resumes (client-side) before the 800 s cap; after a deploy old connections stay on the old deployment until close — clients must resubscribe |
| Replay | From any cursor: Redis Stream ID for the live relay, `(signature, ix)` ledger for history, `getSignaturesForAddress` for chain-gap replay. Replay never re-sends an on-chain action — it rebuilds read state only |

**Fork-RPC targeting (G-7).** The FE venue read path, the Daemon subscriber and the trip-close keeper all target the fork RPC via one `SOLANA_RPC_ENDPOINT` config; a `network` field on every stored row makes mainnet and fork data unmixable. The **Pyth pusher** is a third Daemon job on the fork only: it publishes fresh oracle prices so `publish_time` advances, with a control channel to stop and resume publishing on command — the G-7 both-ways demonstration. Pusher state (running/stopped, last published slot) is written to Redis so the UI shows the tripwire exercise truthfully; while stopped, our program's typed `VenueTripwire` refusals are the evidence the demo shows. **Hosting (RECTOR decision, approval gate 2026-12-05):** the fork runs as a lab-run Docker `solana-test-validator --clone` (Phoenix programs, markets, oracle accounts and the trader account cloned from mainnet), exposed to the Daemon and FE via a tunnel; it is kept alive through judging (2026-12-15) and torn down after (PRD hardening table).


## 10. Failure modes (fail-closed table)

| Failure | Required outcome | What must never happen |
|---|---|---|
| Phoenix WS drop | Cursor frozen, backoff reconnect, REST resync; UI freshness `delayed` | Silent gap; numbers without as-of |
| Neon down | API 502 with 30 s error cache; CDN serves last good; enforcement unaffected (it is on-chain) | Enforcement dependent on our DB |
| Redis down | Streams/relay pause; dedupe falls back to the ledger's unique key | Dedupe skipped |
| Daemon killed mid-keeper-job | Leader re-election; job re-run is an on-chain no-op if conditions changed | Double `trip_close` send |
| Queue message replayed | Ledger dedupe no-op | Duplicate refusal/order record |
| Fork RPC unreachable (demo) | UI shows fork-labeled stale state with as-of; fail-closed on risk-increasing builds | Falling back silently to mainnet data |
| Oracle pusher stopped (fork, deliberate) | `VenueTripwire` refusal typed + logged; exits open (FR-06) | A risk-increasing order slipping through |
| CPI returns undecodable/mismatched program id | `BadReturnData`; not placed; state re-read from trader account | Position state taken from unverified return data |
| Snapshot writer offline > 60 min | `StaleBaseline` fail-closed on risk-increasing; Owner refresh path advertised | Soft-limit semantics without the O-1 decision |
| Helius webhook loss (3 retries then drop) | Reconcile sweep re-queues from chain | Accepting permanent event loss |

## 11. Day-1 gate checklist [GATE]

A gate failure before Day 7 is a re-target decision, not a workaround.

| Gate | Pass criterion | If it fails | Evidence path |
|---|---|---|---|
| G-1 | `DelegateTrader` to the policy PDA signs in the target wallets; trader account's `position_authority` == policy PDA | Re-target delegation approach | `evidence/g1-delegation.md` + LiteSVM test log |
| G-2 | An order placed by CPI from the policy program lands on mainnet or the labelled mainnet fork | Re-target to 7A Rescue wedge | `evidence/g2-cpi-order.md` (signature, slot) |
| G-3 | Flight builder fee accrues to the policy program's builder code | Monetisation lane descope, enforcement unaffected | `evidence/g3-flight-fee.md` |
| G-4 | Revoke in one transaction restores the wallet as authority | Re-target | `evidence/g4-revoke.md` |
| G-5 | Policy's Hawkeye margin read equals the Phoenix API margin within `T = 10 bp` | Re-measure; widen only with RECTOR approval; render `disagrees` meanwhile | `evidence/g5-agreement.json` (both reads, same slot) |
| G-6 | Unauthenticated risk-increasing order refused with `UnauthorizedAgent`; same order from an allowlisted Agent passes | Blocking — program incomplete | `evidence/g6-authz.md` + LiteSVM test id |
| G-7 | Fork-demo liveness: Pyth pusher keeps `publish_time` advancing; FE read path and subscriber target the fork RPC; tripwire works both ways (pusher stopped → typed refusal; resumed → restored) | Demo-blocking infrastructure — fix before demo | `evidence/g7-fork-liveness.md`; the **venue-side stale-oracle finding** is measured on the fork and recorded into §13 — never assumed |

## 12. Test strategy [NORMATIVE CI gates]

**12.1 Known-answer table** — every row is a CI gate; the S-9 negatives run on **LiteSVM with the real Phoenix binaries** (`phoenix-rise-litesvm-test`; fixture `default-localnet.json`; helpers `delegate_position_authority`, `add_pda_trader`, `try_setup_flight_builder`; binaries fetched from mainnet or local SBF, write-path study §4.4 [P31] (archived privately)).

| Test | Expected result |
|---|---|
| S-9a unauthenticated risk-increasing order | Typed `UnauthorizedAgent`, no state change |
| S-9b allowlisted Agent over its limit (`LeverageCapExceeded` case) | Typed refusal before CPI |
| S-9c permissionless `trip` with condition false | `ConditionNotMet` |
| S-9d forged return data | `BadReturnData`; order treated as not placed; state re-read |
| S-9e wrong program id in account set | Typed refusal before CPI |
| S-9f revoked Agent signs | `UnauthorizedAgent` |
| S-9g no pre-midnight snapshot | `StaleBaseline` on risk-increasing; reduce-only passes |
| S-9h snapshot 59 min old vs 61 min old | Pass / `StaleBaseline` respectively |
| S-9i post-midnight snapshot only | Never used as baseline |
| S-9j overnight move before midnight | Measured from last pre-midnight snapshot |
| S-9k `trip_close` with auto-close off | `ConditionNotMet` |
| S-9l kill switch then agent order | Refused; owner order passes |
| Delegation lifecycle | G-1 and G-4 as automated tests (`delegate_position_authority` / `reset_position_authority`) |
| Ledger duplicate + gap injection | Dedupe no-op; replay fills the gap from cursor |
| Margin agreement fixture | Policy read vs Phoenix REST fixture within 10 bp |
| API contract | Every §8 endpoint: schema round-trip, as-of presence (A-5), taxonomy class correctness |
| Demo invariants | Every judge-path beat asserts a state (the demo script is a test script) |

**12.2 Independent comparison.** Every on-chain number shown in the demo is cross-checked against the venue REST read at the same slot; beyond tolerance renders `disagrees` (G-5).
**12.3 Sensitivity.** Property tests over equity paths for the daily-loss math; tripwire thresholds swept around their boundaries; TTL formula sanity under σ windows 1 h/24 h.
**12.4 Post-submission, not blockers.** Jupiter awareness reads, Solflare distribution surface, mainnet deploy stretch artifacts.

## 13. Security [NORMATIVE]

| ID | Invariant |
|---|---|
| S-1 | **Caller authentication** — risk-increasing instructions (open, increase, limit, conditional) require a signer that is the Owner or a key in the policy account's allowlist. Failure = typed `UnauthorizedAgent`, no state change |
| S-2 | **Permissionless surface** — only `reduce_only_close`, `cancel_all` and `trip` (reduce-only trip or kill switch) may be called by anyone, and `trip` only when its condition is true on-chain (else `ConditionNotMet`). `trip_close` is callable by anyone only while auto-close is on and the daily-loss condition is true on-chain. Adding or revoking an Agent and changing any limit or toggle are Owner-only. **Amendment (RECTOR-approved, approval gate 2026-12-05): the kill switch is Owner-only** (`POST /api/kill`); the parenthetical "(reduce-only trip or kill switch)" is superseded — the permissionless surface never includes the kill |
| S-3 | **Order bounds, checked before the CPI** — market in the allowlist; notional within remaining caps; limit price within `max_slippage_bp` of the Hawkeye or mark price, or post-only; leverage after the fill within the cap. The daily-loss check compares current account equity (`hawkeye::ViewMargin`) with the day baseline and refuses once the drop reaches the limit — it stops new risk and never closes a position by itself |
| S-4 | **CPI response authentication** — decode with `decode_matching_engine_cpi_response`; return-data program id must equal Hawkeye `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj`; mismatch is `BadReturnData`, order treated as not placed, state re-read from the trader account — never from unverified return data |
| S-5 | **Account checks** — Phoenix program id equals the pinned `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`; trader account authority equals the Owner recorded in the policy; market and seat accounts belong to an allowlisted market; `position_authority` equals the policy PDA (else `NotDelegated`) |
| S-6 | **Owner-only policy transitions** — every change to allowlist, limits or trips carries the Owner's signature and emits an event with previous and new values |
| S-7 | **Upgrade authority** — a multisig or immutable for the deployed build; program id, upgrade authority and last-deploy slot published and shown in the UI's status line (FR-17) |
| S-8 | **Fail closed** — any failed check refuses the order and emits a typed `Refusal` event; refusals are first-class product data the Owner sees |
| S-9 | **Tests** — every invariant has a negative test on LiteSVM with the real Phoenix binaries (§12.1) |
| S-10 | **Honest copy** — "stops adding risk after $X lost today", never "lose at most $X"; the what-if line computed from actual positions, labelled modelled; no illustrative numbers in product copy |
| S-11 | **Day baseline integrity** — baseline = latest on-chain equity snapshot whose timestamp precedes UTC midnight; written by permissionless `snapshot_equity` (program on the order path after every rope check passes and before the venue CPI — refused orders write nothing; keeper at least hourly); > 60 min old ⇒ `StaleBaseline` fail-closed on risk-increasing only; tests per §12.1 |

**Recorded G-7 venue finding (placeholder, measured on fork Day 1):** what Phoenix itself accepts under a stale oracle is **unknown** today — the perps program is closed source and the local `phoenix-v1` clone is the old spot DEX, not evidence (DESIGN §8; contract §7B). Day 1 measures it on the labelled fork and records the finding here and via `GET /api/venue-finding`. Until recorded, no venue-side stale-oracle behaviour is asserted anywhere in product, docs or UI; exits under a stale oracle are scoped to our program's permissionless surface, and if exits are refused venue-side too, the UI says so (S-10 honesty rule). Finding fields: `{oracleAgeSlots, venueAcceptedRiskIncrease: true|false|unknown, venueAcceptedReduceOnly: …, signature, slot, measuredAt}`.

**Input security.** All API inputs Zod-validated at the boundary; WAF rate limits (IP+JA4) on `/api/*`; transaction builds are simulated (preflight) before being handed to a wallet; no client-supplied account list is trusted — accounts are derived from the policy. **In-product risk disclosures:** beta/unaudited status on screen and in About; daily-loss limit semantics stated as stops-new-risk; auto-close gaps disclosure; Phoenix geo-blocking of the US, Canada and the UK stated (the hackathon rules recon P89). **Secrets and privacy:** no custody of keys or funds; server-side data limited to policy state, refusals and snapshots needed to operate the rope; no third-party analytics on position data; RPC keys server-side only.

## 14. Retention and operations

Ledger and refusals retained 30 d in Neon then rolled to monthly aggregates; snapshots retained 90 d; delivery receipts 30 d; logs: Observability Plus (30 d) + Axiom free tier for audit-grade traces; Sentry for errors. Alerts fire on: queue age, Daemon restart count, cursor lag, webhook 4xx rate, snapshot-writer heartbeats. Spend notifications at $200/cycle before launch (05 §10.21).

## 15. Functional requirements traceability

| FR (DESIGN §7) | Owning section |
|---|---|
| FR-01 delegation, FR-02 revocation | §6 (`NotDelegated`), §11 G-1/G-4, §12.1 lifecycle tests |
| FR-03 rope enforcement | §5.5 precedence, §6 bounds table, S-3 |
| FR-04 daily loss limit | §5.0 `D`, §6 `DailyLossLimit` |
| FR-05 day baseline | §5.0 `B`/`StaleBaseline`, S-11, §9 keeper scheduling |
| FR-06 venue tripwire | §5.0 tripwire, §6 `VenueTripwire`, §13 G-7 finding |
| FR-07 kill switch | §5.5 step 2, S-2 |
| FR-08 permissionless surface | S-2, §6 `ConditionNotMet` |
| FR-09 auto-close at limit | §5.0 auto-close, §9 keeper, S-2 |
| FR-10 agent allowlist | S-1, §12.1 S-9a/f, G-6 |
| FR-11 CPI response authentication | S-4, §6 `BadReturnData` |
| FR-12 agreement check | §5.1 agreement rule, G-5 |
| FR-13 Flight builder fee | §11 G-3 |
| FR-14 refusals as product data | §4 `refusal`, §8 `/api/refusals`, S-8 |
| FR-15 owner-only transitions | S-6, §8 `/api/policy` |
| FR-16 fork infrastructure | §9 fork-RPC targeting, G-7, FR-16 tests |
| FR-17 owner status line | S-7, §8 `/api/state` `ownerStatusLine` |

## Open RECTOR decisions

| # | Decision | Options | Recommended default |
|---|---|---|---|
| O-1 | Stale-baseline behaviour | Fail closed for risk-increasing (reduce-only stays open, Owner self-heals in one signature) vs fail open (soft limit the UI must label soft) | **Fail closed** |
| O-2 | Snapshot cadence | Per-order plus hourly keeper snapshots vs per-order only | **Per-order + hourly keeper** |
| O-3 | Auto-close default | Off (Owner opts in to a market close and its slippage) vs on | **Off** |
| O-4 | Upgrade authority for the deployed build | Squads multisig vs immutable | **Squads multisig** |
| O-5 | G-5 tolerance if the fork re-measure exceeds 10 bp | Widen tolerance (with a published value) vs render `disagrees` until Day 7 | **Render `disagrees`; widen only with approval** |
| O-6 | QStash DLQ activation | Enable QStash on the money path now vs ledger-only retry until a DLQ loss is observed | **Enable QStash for ingest fan-out** (Queues Beta has no DLQ) |

## Unverified register

| Item | Status |
|---|---|
| Phoenix numeric REST/WS rate limits and per-connection subscription caps | [UNVERIFIED] — unpublished; adapter budgets are self-imposed (`11` §2.1 [P12]) |
| Helius region serving iad1 callers; WS per-message credit consumption on Developer | [UNVERIFIED] — measure from a deployed function (05 §11) |
| Flight mainnet builder-fee global cap | [UNVERIFIED] (LiteSVM default 100 bp; write-path study §3 (archived privately)) |
| Upstash Redis Vercel-injected env-var names | [UNVERIFIED] (05 §11) |
| The G-7 venue-side stale-oracle finding | **Placeholder by design** — measured on fork Day 1, then recorded in §13; never asserted |
