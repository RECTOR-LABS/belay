# belay — design SPEC (unapproved for implementation)

Status: design document, written 2026-12-05 for the Solana "Perps and Prediction Markets" hackathon (Solana Foundation main track). **Nothing in this document is approved for implementation.** The normative approach insert is contract §7B, "the Guardian", chosen by RECTOR on 2026-12-05 with a fork-floor demo and mainnet deploy as a stretch. Brand `belay`; production domain `belay.rectorspace.com`; repo `RECTOR-LABS/belay`.

> **Mandatory judge path (frozen, from `12-judge-sim.md` §6.B).** 0:00–0:20 the Phoenix rule on screen: a position authority "cannot withdraw collateral from Phoenix". 0:20–0:50 the trader's wallet signs one transaction, `DelegateTrader`, setting the policy program's PDA as `position_authority`; the mandate reads 5× maximum leverage, one market, 2% daily loss, reduce-only trip, kill switch. 0:50–1:30 the agent asks for 10× — refused on-chain, program log shown, refusal recorded; asks for 3× — filled through Flight, two signatures. 1:30–2:10 the agent attempts a withdrawal — Phoenix rejects it (authority-only instruction); the owner flips the kill switch and the agent is refused; stated plainly that the owner's own wallet keeps full control. 2:10–2:40 agreement check: the policy's Hawkeye margin read equals the Phoenix API's margin for that account. 2:40–3:00 limits: Phoenix only; binds whoever signs through the guardian, not the owner's wallet; program beta, unaudited; test counts.

## 1. Intent and target user

**Intent.** belay is a small trade-only Anchor policy program that holds `position_authority` (a PDA) on an owner's **existing** Phoenix perps account via `DelegateTrader`, and enforces the owner's rope on-chain — maximum leverage, market allowlist, exposure caps, daily loss limit, venue tripwire, kill switch — on every order any allowlisted agent signs through it. Zero custody: the program never holds collateral, and the owner revokes it in one transaction.

**Target user.** Anyone who lets automation trade perps with their money on Phoenix — an AI agent, a bot, a copy-trading service, a junior desk trader — and the owner who wants a hard stop on what that automation can lose. The recurring question in the user's own words: *"give my agent a key that cannot blow the account, without handing over custody, and keep a kill switch that works when my server does not."*

**Secondary user.** The agent developer who wants to ship an autonomous trading agent with a demonstrable, on-chain risk mandate rather than a promise in a README.

**Agent-scoped, never owner-binding.** The policy binds whoever signs **through** the guardian. Phoenix's `position_authority` can place and cancel orders and manage stops; it cannot `WithdrawFunds`, `DepositFunds` or re-delegate (`11-write-paths-and-hooks.md` §4.1, read 2026-12-05). The wallet `authority` "has full account control" (Phoenix docs, P37/P38) — the owner can always trade directly, and the owner's own wallet is never constrained by belay. This is the honest reading of the two seats, established live in `12-judge-sim.md` §3 (C5, read 2026-12-05); the custodial alternative is an anti-goal (§3).

## 1A. Mandatory judge path — hard scope lock

The blockquote above is the frozen scope lock, byte-identical across all six documents. No document narrows, widens or re-words it. Every `FR-xx` below traces to it; anything not required by the judge path or a production-hardening classification is a non-goal.

## 2. Differentiation from existing work

The field is calibrated: **116 public perps-side builds** observed across READMEs, package manifests and live probes (`10-competitive-clusters.md` §4–§5, read 2026-12-05).

| Cluster | Count | Share | belay's separation |
|---|---|---|---|
| Risk sentinel / liquidation alerts / risk dashboards | 33 | 28% | They view and alert; belay **enforces on-chain before an order is signed**. No dashboard features at all. |
| New perp venue / market infrastructure | 20 | 17% | Different product entirely; belay builds on Phoenix, not a venue. |
| Liquidation insurance / hedge cover (pm-AMM) | 19 | 16% | They pay out after the touch; belay prevents the risk from being added. Prediction-market free. |
| Terminal / dashboard / execution analytics | 17 | 15% | Not belay's product. |
| **On-chain risk mandate / permission layer** | 10 | 9% | The contested lane. `tilt` binds a **human** on a program-owned account (custodial lane); Guardrail/Brake/policy-fenced agents enforce only on accounts their own program created, devnet or "not on mainnet". |
| AI trading agent / bot | 8 | 7% | They are the user belay fences, not competitors. |
| Gamified / social / proof-of-PnL | 6 | 5% | Not belay's product. |
| Mobile-first app | 3 | 3% | Not belay's product. |
| Copy trading | 0 | 0% | Copy-trading services are belay users. |

White space belay occupies, each line absent from the field (`10-competitive-clusters.md` §9, read 2026-12-05): enforcement that follows a trader's **existing** account (no observed mandate build touches an account its own program did not create; none is on mainnet); a mandate on a program PDA as `position_authority` with **zero custody**; refusals as first-class product data (typed, on-chain, shown to the owner); venue tripwire (no new risk while the venue's oracle is stale or diverged); production durability with stated budgets and a health signal that tells the trader when protection is degraded.

Against `tilt` specifically (`12-judge-sim.md` §3 C1): `tilt` is a strong, complete entry — 178 claimed tests, on-chain stops, Flight, a demo network — but its user binds himself on a `guard`-PDA-owned trader account, i.e. the program owns the account. belay's lane is the agent owner delegating only `position_authority` on an account the owner keeps. The lanes do not collide; MOAT scores 6 versus `tilt`'s lane at 3 (`12-judge-sim.md` §7.3, read 2026-12-05).

## 3. Goals, non-goals and anti-goals

| Goals | Non-goals | Anti-goals |
|---|---|---|
| On-chain, pre-sign enforcement of the rope for every allowlisted signer through the guardian | Binding the owner's own wallet (it keeps full control — never claimed otherwise) | Custody in any form (program as trader `authority`, program-owned collateral) |
| One-transaction delegation and one-transaction revocation | Enforcement on Jupiter Perps (no delegation; awareness only, roadmap) | The dishonest claim: "hard limits" pitched as binding the owner (judge-sim loss condition G1/C5) |
| Typed, on-chain refusals the owner can read | Any venue beyond Phoenix in the hackathon slice (Pacifica, GM Trade: roadmap only; Drift, Adrena, Flash, Velocity: never listed as live) | A binding mandate on a program-owned account — that is `tilt`'s custodial lane and trips the unaudited-authority gate G4 |
| Venue tripwire flipping the policy to reduce-only on oracle staleness or divergence | Venue grades, dashboards, heatmaps, leaderboards, funding analytics | Claiming "lose at most $X" or "cannot lose more than"; claiming mainnet while running the fork |
| Kill switch and permissionless reduce-only surface that work without our keeper | Mainnet deploy inside the window (stretch only, if the CPI path proves early) | Any invented risk score without a published formula |

## 4. Strict hackathon eligibility and submission constraints

Each rule quoted from the live page ([hackathons.solana.com/hackathons/perps-and-prediction-markets](https://hackathons.solana.com/hackathons/perps-and-prediction-markets), scraped 2026-12-05, per `04-judges-and-winning-patterns.md` §1):

| Constraint | Quote | Source |
|---|---|---|
| Deadline | "Submissions close Tuesday 8 December 2026, 4:00pm ET; edits allowed until then" | hackathon page |
| Judging window | "through 15 December. Winners announced here." | hackathon page |
| The one question | "could this be a real product that people will actually use?" — judges look for "a real user and problem, a working end-to-end demo, a reason it belongs on Solana, and quality of execution" | hackathon page, "Judging" |
| Wedge discipline | "Pick one wedge and make it excellent." | hackathon page |
| Built during the hackathon | "judges score what you build during the hackathon"; new features on existing projects allowed with disclosure | hackathon page, "How to win" + "Eligibility" |
| One per team | one submission per team | hackathon page |
| Open source | open-source components "fine if you say so" | hackathon page |
| Demo deployment | "Deployed to devnet or mainnet"; fork/devnet acceptable **only if labelled** (Stocklana 2nd and 3rd did this) | how-it-works; Stocklana winner pages |
| Videos | pitch ≤ 3 min, technical ≤ 5 min — both present in 5 of 5 Stocklana main-track winners | how-it-works; Stocklana pages |
| Submission mechanics | registered, Solana wallet linked, at least one of GitHub/Demo/pitch/technical link, judges' contact required | submit-form bundle, fetched 2026-12-05 |
| Judges | main track: World, Phoenix, Solflare, "and more"; they "score 1 to 10" | hackathon page |
| Prizes | $51,000 total = $50,000 main track + $1,000 judged bounty ("Best use of the pm-AMM by PREDICT" — prediction-only, out of scope) | hackathon page |

belays wedge: **Infrastructure — risk dashboards, hardened into enforcement**; perps side only. "i will not build a prediction app" is a standing non-goal. The demo is a labelled mainnet fork — compliant with the labelling rule, and the pitch claims "proven on a mainnet fork, mainnet-ready", never "on mainnet".

## 5. Core mechanism and alternatives considered

**Core mechanism.** The owner signs one `DelegateTrader` transaction setting belay's policy PDA as `position_authority` on an existing Phoenix trader account. Every order an allowlisted agent submits goes through belay's program as a CPI into `phoenix-rise` (typed contexts; `11-write-paths-and-hooks.md` §4.3, read 2026-12-05 — `phoenix-rise` 0.17.0, facade `features = ["cpi"]`). Before the CPI the program checks the rope (§8); after the CPI it decodes return data with the SDK decoder and verifies the return-data program id equals Hawkeye `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` (P26). Flight builder codes route fills and accrue the builder fee to the policy program (G-3). The mandate, allowlist, limits and trips live in the policy account; every change is Owner-signed and emits before/after events (S-6).

**Alternatives considered** — the judge simulation (`12-judge-sim.md` §7.2–§7.6, read 2026-12-05) scored each approach per criterion against the three named judges (0–10 per criterion; USER, DEMO, SOL, EXEC, PULL, MOAT, LIFE):

| Approach | Phoenix | Solflare | Foundation | Total /30 | Verdict |
|---|---|---|---|---|---|
| A-cut, the Rescue (7A) | 6.55 | 7.20 | 6.95 | **20.70** | Highest r1 score: mainnet-provable in 87 h, sharpest pain, weakest product thesis. |
| **B-α, the Guardian, agent-scoped (chosen)** | **6.85** | 5.05 | 6.15 | **18.05** | Best product thesis; highest Phoenix ceiling of all candidates; MOAT 6 vs `tilt`'s 3. Weakest EXEC (4) against the clock — the fork floor exists to fix exactly this. |
| B-β, binding mandate on a program-owned account | 6.10 | 4.75 → **4.00** (gate G4 fires on Solflare only) | 5.70 | **15.80** | Refused: unaudited program as authority over real collateral; `tilt` owns the lane and is ahead. "Do not enter this variant." |
| D, B-α + Sentinel surfaces | 6.80 | 5.65 | 6.35 | **18.80** | Not a third product; collapses into B-α plus one surface. |

**Why RECTOR's choice won.** The table above carries per-judge composites; the per-criterion scores (USER · DEMO · SOL · EXEC · PULL · MOAT · LIFE, per judge P/S/F, r1, `12-judge-sim.md` §7.2–§7.3) are:

| Criterion | A-cut, the Rescue | B-α, the Guardian (chosen) | B-β, binding mandate |
|---|---|---|---|
| USER | 8 / 8 / 8 | 6 / 5 / 6 | 7 / 7 / 7 |
| DEMO | 8 / 8 / 8 | 6 / 5 / 5 | 4 / 3 / 4 |
| SOL | 6 / 6 / 6 | 9 / 7 / 9 | 9 / 7 / 9 |
| EXEC | 7 / 7 / 7 | 4 / 4 / 4 | 3 / 3 / 3 |
| PULL | 6 / 8 / 7 | 9 / 5 / 7 | 8 / 4 / 7 |
| MOAT | 4 / 5 / 4 | 6 / 5 / 6 | 3 / 4 / 3 |
| LIFE | 6 / 7 / 7 | 7 / 5 / 7 | 7 / 5 / 7 |

The fork floor and the day-one gates exist to move B-α's EXEC (4) up without touching its MOAT (6, the only non-custodial mandate lane in the field); B-β is refused outright on gate G4, and A-cut wins the Tuesday clock but loses the January product. The judge-sim's switch condition names the path forward: B-α overtakes A-cut once the CPI path proves early. RECTOR chose the Guardian with three structural moves that convert its weakness (EXEC 4) into managed risk: **(1) fork floor** — the demo runs on a labelled mainnet fork of Phoenix's production programs, so no mainnet CPI gamble sits on the demo's critical path; **(2) mainnet stretch** — mainnet deploy happens only if the CPI path proves early in the window, upgrading the claim live; **(3) day-one fallback wedge** — §7A, the Rescue, is retained as the fallback demo if delegation itself proves late. The judge-sim's stated judgement holds: "B is the product I would rather own in January; A-cut is the submission I would rather defend on Tuesday." RECTOR chose to defend a fork-labelled B and keep A in the holster.

## 6. End-to-end user flow

| Step | Actor | Action | Result |
|---|---|---|---|
| 1 | Owner | Connects wallet; belay reads the Phoenix trader account(s) | Positions, margin and current authority shown, with as-of |
| 2 | Owner | Composes the rope: max leverage, market allowlist, exposure caps, daily loss limit, auto-close toggle (default off), slippage cap | The rope preview states: "stops adding risk after $X lost today"; never a loss cap claim |
| 3 | Owner | Signs `DelegateTrader` → policy PDA becomes `position_authority`; signs mandate creation; allowlists agent keys | Armed. Owner's own wallet unchanged, full control |
| 4 | Agent | Submits a risk-increasing order through the guardian | Pre-CPI rope checks; pass → CPI into Phoenix (two signatures), fill receipt; fail → typed `Refusal`, on-chain, shown to the owner |
| 5 | Anyone | `reduce_only_close`, `cancel_all`, `trip` (when its condition is true on-chain), `trip_close` (auto-close on, daily-loss condition true) | Risk-reducing actions never blocked by authentication |
| 6 | Keeper | Hourly `snapshot_equity`; evaluates trips; targets the demo fork during the demo | Day baseline stays fresh; venue tripwire demonstrated both ways (G-7) |
| 7 | Owner | Reads the dashboard: rope, refusals, equity curve, agreement check, program status line (id, upgrade authority, deploy slot) | Full visibility; revokes with one transaction at any time |

```mermaid
flowchart LR
  OW[Owner wallet] -- DelegateTrader + mandate --> PP[(Policy account)]
  AG[Agent key] -- order request --> GY[Guardian program]
  GY -- rope checks --> GY2{pass?}
  GY2 -- no --> REF[Typed Refusal event]
  GY2 -- yes --> CPI[CPI phoenix-rise PlaceMarketOrder + Flight]
  CPI --> PH[Phoenix mainnet programs]
  ANY[Anyone] -- reduce-only / cancel / trip / trip_close --> GY
  KP[Keeper] -- snapshot_equity hourly; trips --> GY
  PH -- return data --> GY3[decode + Hawkeye program-id check]
```

## 7. Functional requirements and acceptance criteria

| ID | Requirement | Acceptance criterion |
|---|---|---|
| FR-01 | `DelegateTrader` sets the policy PDA as `position_authority` on an existing Phoenix trader account | On a mainnet fork, delegation signs in the target wallets and the trader account's `position_authority` equals the policy PDA (G-1) |
| FR-02 | Revocation restores the wallet as authority | One transaction, no program cooperation; trader account authority is the owner wallet again (G-4) |
| FR-03 | Rope enforcement pre-CPI: leverage cap, market allowlist, per-market and total exposure caps, limit-price band | Each bound has a negative test on LiteSVM with the real Phoenix binaries; a bound breach yields a typed refusal and no CPI (S-9) |
| FR-04 | Daily loss limit: risk-increasing orders refused once the equity drop since the day baseline reaches the limit | A test moves equity past the limit and shows the next risk-increasing order refused; reduce-only still passes |
| FR-05 | Day baseline: permissionless `snapshot_equity`, written by the program before every order and by the keeper at least hourly; StaleBaseline semantics per §8 | Tests: no pre-midnight snapshot; snapshot 59 vs 61 minutes old; post-midnight snapshot never used as baseline |
| FR-06 | Venue tripwire: oracle stale or diverged flips the policy to reduce-only — our program refuses risk-increasing orders with a typed error before any CPI; its permissionless reduce-only/cancel/close paths stay available | On the fork, pusher stopped → our program's risk-increasing refusal typed and logged; pusher resumed → restored. Phoenix's own stale-oracle acceptance is a G-7 finding measured on the fork — never asserted (G-7) |
| FR-07 | Kill switch: Owner-only `trip`; afterwards only reduce-only/cancel pass for agents | Agent order refused after kill; owner order passes |
| FR-08 | Permissionless surface: `reduce_only_close`, `cancel_all`, conditional `trip`, conditional `trip_close` | Unauthenticated calls succeed where their on-chain condition is true; `ConditionNotMet` otherwise (S-2) |
| FR-09 | Auto-close at limit: Owner-set toggle, default off; `trip_close` sends a reduce-only market close bounded by `max_slippage_bp` | Toggle off → `trip_close` refused; on + condition true → close lands within slippage cap on the fork |
| FR-10 | Agent allowlist: Owner adds/revokes agent keys; risk-increasing orders require Owner or allowlisted signer | Unauthenticated risk-increasing order refused with `UnauthorizedAgent`; same order from allowlisted Agent passes (G-6, S-1) |
| FR-11 | CPI response authentication | Forged or wrong-program return data → `BadReturnData`, order treated as not placed, state re-read from the trader account (S-4) |
| FR-12 | Agreement check: policy's Hawkeye margin read equals the Phoenix API margin within tolerance | Divergence beyond tolerance shows "disagrees" in the UI; within tolerance in the demo run (G-5) |
| FR-13 | Flight builder fee accrues to the policy program | Fill through Flight shows the fee accrued to the program's builder code (G-3) |
| FR-14 | Refusals are first-class product data | Every refusal emits a typed `Refusal` event, is stored, and is rendered to the owner with reason and time (S-8) |
| FR-15 | Policy transitions are Owner-only and evented | Non-owner change refused; every change emits previous and new values (S-6) |
| FR-16 | Demo fork infrastructure: Pyth pusher keeps oracle `publish_time` advancing; fork-RPC routing for the venue read path and the subscriber | On the demo network the tripwire demonstrably works both ways and displayed numbers carry fork-labelled as-of slots (G-7) |
| FR-17 | Owner status line publishes program id, upgrade authority, last-deploy slot | Rendered in the UI at all times (S-7) |

## 8. Domain model: formulas, units and assumptions `[NORMATIVE — copied verbatim into SPEC-BE §5]`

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

## 9. Verified venue endpoint-to-feature map

All verified live 2026-12-05; citations `11-write-paths-and-hooks.md` §2.1, §4, §5; `03-perps-infrastructure.md` freshness matrix (P/J/E references as in recon).

| Endpoint / primitive | What it returns or does | belay feature it carries |
|---|---|---|
| Phoenix REST `GET https://perp-api.phoenix.trade/v1/trader/state/{authority}` | Snapshot with `margin`, `capabilities`, per-subaccount state, `slot` | Dashboard state; agreement-check leg (G-5) |
| Phoenix WS `wss://perp-api.phoenix.trade/v1/ws` — `traderState` per (authority, pda_index) | Snapshot then deltas; every message carries `slot`, deltas carry `sequenceNumber` | Always-on subscriber input; equity/margin updates |
| Phoenix WS `marketStatsV2`, `allMids` | Oracle price with `oraclePriceSlot`; mark (median of adjusted oracle, book, external perps); observed ~5-slot (~2 s) spacing for SOL | Venue tripwire inputs (staleness, divergence); limit-price band reference |
| Phoenix program `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` | Order, collateral, delegation instructions | The pinned program id in S-5 |
| `DelegateTrader` / reset | One `position_authority` per trader account; wallet signs; new authority need not sign; reset by delegating back | FR-01, FR-02 |
| `phoenix-rise` 0.17.0 CPI contexts (`PlaceMarketOrder`, `PlaceLimitOrder`, `CancelAll`, …) | Typed CPI into Phoenix; trader/position-authority/PDA signs the outer transaction | The enforcement path; program log evidence in the demo |
| Hawkeye `ViewMargin` and CPI return data | Margin views; decode via `decode_matching_engine_cpi_response`; return-data program id `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` | `E` for the daily-loss math; S-4 response authentication; G-5 |
| Flight builder codes | Builders "collect a fee on the volume you bring"; maker + taker; fee accrues to a CPI program | FR-13 (G-3); monetisation lane |
| LiteSVM fixtures (`phoenix-rise-litesvm-test`, `default-localnet.json`; helpers `delegate_position_authority`, `add_pda_trader`, `try_setup_flight_builder`) | Real Phoenix protocol binaries locally | The entire S-9 negative-test suite |
| Phoenix existence proof | `close-position-and-withdraw` at `6oy4nTsJWjAyMX86fxbWVK7UfpWPzzG6AdLouhLNkoen` deployed on mainnet | A third-party program CPIs into Phoenix on mainnet — the stretch's plausibility proof |
| Jupiter Perps REST `https://perps-api.jup.ag/v1` | Positions with venue `liquidationPrice`, no key | Awareness only in this slice: no delegation exists (every position action owner-signed, J5/J6) — roadmap |
| Solflare | Solflare Perps accounts are the same Phoenix accounts; Solflare Notifications API exists but needs dashboard access | Not a demo dependency; distribution surface, roadmap |

**There is no Phoenix devnet** (`getAccountInfo` on devnet returned null; programs are mainnet-only, upgradeable) — hence LiteSVM with real binaries for tests and the labelled mainnet fork for the demo (§11, G-7). Terms: Phoenix's ToS (updated 2026-11-23) permits API use within conditions; nothing forbids monitoring or alerting (P13).

## 10. Meaningful Solana integration

The integration is protocol state, not a wallet badge: belay's program is a **deployed Solana program** whose PDA is recorded in Phoenix's own trader-account state as the `position_authority`; Phoenix itself then refuses withdrawals from that seat — the enforcement is Solana account semantics plus Phoenix's own checks, not our UI. Refusal events are on-chain program logs. The rope lives in an on-chain policy account; trips and snapshots are on-chain instructions callable by anyone under their on-chain conditions. The "reason it belongs on Solana" is exactly this: a risk mandate that lives in the same state the venue reads, revocable in one transaction, enforced without our servers. Flight builder codes additionally make the guardian a monetisable router from day one — the same model Solflare itself uses against Phoenix.

## 11. Architecture and operational controls

**Shape: Variant C, "queue-and-cursor risk and alerts plane", extended with an always-on venue-socket subscriber** (`07-oss-architecture-references.md` §5 Variant C; the extension is required because serverless functions cannot hold the Phoenix socket across invocations — `03-perps-infrastructure.md` A4, read 2026-12-05). Provider contracts per `05-vercel-platform-map.md` §9 (read 2026-12-05): Next.js on Vercel Functions, Fluid, region `iad1`, `maxDuration` 800 s on streaming routes; **Neon Launch** (aws-us-east-1) as system of record with an append-only event ledger keyed `(signature, ix index)`; **Upstash Redis** (iad1) for cache, pub/sub, dedupe locks, price snapshots (eviction off for state-bearing keys); **Vercel Queues** for on-platform fan-out, **QStash** if a DLQ becomes required; **Vercel Daemon** (≥2 instances, iad1) hosting the always-on venue-socket subscriber, the tripwire keeper and the hourly `snapshot_equity`; **Helius Developer** as the one deliberate external service (webhooks, enhanced WebSocket); SSE relay from Redis Streams with cursor resume, client reconnect ≤ every 800 s.

```mermaid
flowchart TB
  subgraph Chain["Solana — mainnet or labelled fork"]
    PH[Phoenix programs] ; PY[Pyth oracle] ; GP[Guardian program]
  end
  subgraph Daemon["Vercel Daemon (always-on, iad1)"]
    SUB[Venue-socket subscriber: traderState + marketStatsV2, slot-guarded writes]
    KP[Keeper: hourly snapshot_equity; tripwire evaluation; trip_close]
    PUSHER[Pyth pusher — fork only]
  end
  subgraph Vercel["Vercel Functions (Fluid, iad1)"]
    ING[Ingest: verify, normalize, enqueue event_id=(signature,ix)]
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

**Operational controls.** Rate budget: one shared Phoenix subscription per tracked account, fan-out locally (venue guidance); read-path freshness: live view recomputed on read (latest snapshot plus latest price), margin freshness bounded by price ticks (~2 s observed for SOL); finalized block → alert/refusal visible p95 ≤ 3 s on the serverless path; nothing in function memory or local disk; webhooks and queues are at-least-once — dedupe on insert by natural key; cursors never pass unprocessed work; failed/deployed-away consumers reconciled by a cron diffing cursors against the chain. Region pinning iad1 across Vercel, Neon, Upstash, QStash; RPC keys server-side only; WAF rate limits on `/api/*`; no public RPC proxy.

**G-7 fork-demo infrastructure.** The demo network is a labelled mainnet fork running Phoenix's production programs. It adds: a **Pyth pusher** on the fork keeping oracle `publish_time` advancing (and stoppable on command, to demonstrate the tripwire); **fork-RPC routing** so both the FE venue read path and the Daemon subscriber target the fork RPC for the demo; the trip-close keeper targeting the fork. Every displayed number is labelled as fork data with its as-of slot; the pitch claims "proven on a mainnet fork, mainnet-ready" — never mainnet while running fork. SPEC-BE treats G-7 as demo-blocking.

## 12. Verification and validation

| Layer | Method | Known-answer spine |
|---|---|---|
| Program invariants | LiteSVM with the real Phoenix binaries; a negative test per invariant (S-9) | Unauthenticated risk-increasing order; allowlisted Agent over limit; permissionless trip with condition false; forged return data; wrong program id; revoked Agent |
| Delegation lifecycle | Fixture helpers `delegate_position_authority` / `reset_position_authority` | G-1 and G-4 as automated tests before they are demo steps |
| Daily-loss math | Property tests over equity paths; known-answer table: snapshot ages 59/61 min, post-midnight snapshot, overnight move | FR-05 acceptance table |
| Margin agreement | Policy `ViewMargin` read compared against Phoenix REST state in CI fixtures and live on the fork | G-5 tolerance published in SPEC-BE §5 |
| Tripwire | Fork scenario tests: pusher stopped/resumed; injected divergence | G-7 both ways |
| Ingest plane | Duplicate and gap injection into webhooks/queue; replay from cursors | At-least-once + dedupe proven, watchtower invariants (cursors, dedupe key, pending queue) |
| Demo invariants | The demo script is a test script: every judge-path beat asserts a state | G-1…G-7 all green is the submission gate |

Independent comparison: every on-chain number shown in the demo is cross-checked against the venue REST read at the same slot; disagreement beyond tolerance renders "disagrees" rather than a wrong number.

## 13. Security, financial risk and privacy

**Security invariants (S-1…S-11, normative for SPEC-BE §13 and the program spec):** S-1 caller authentication — risk-increasing instructions require the Owner or an allowlisted Agent, else typed `UnauthorizedAgent`, no state change. S-2 permissionless surface — only `reduce_only_close`, `cancel_all`, conditional `trip`, conditional `trip_close`; Owner-only policy transitions. S-3 order bounds checked before the CPI (allowlist, caps, slippage band, post-fill leverage, daily-loss check). S-4 CPI response authentication — decoder + Hawkeye return-data program id; mismatch is `BadReturnData`, order treated as not placed, state re-read from the trader account. S-5 account checks — pinned program id, authority ownership, allowlisted market accounts, `position_authority` equals the policy PDA (else `NotDelegated`). S-6 Owner-only transitions with before/after events. S-7 upgrade authority — multisig or immutable for the deployed build; id, authority and deploy slot published in the UI. S-8 fail closed — every failed check refuses with a typed reason; refusals are product data. S-9 every invariant has a negative LiteSVM test. S-10 honest copy — "stops adding risk after $X lost today", never "lose at most $X"; what-if computed from actual positions, labelled modelled, no illustrative numbers. S-11 day-baseline integrity per §8, including the 60-minute `StaleBaseline` fail-closed rule and its test table.

**Financial risk, stated plainly.** A daily-loss limit stops new risk; open positions can keep losing. A real cap exists only through the explicit auto-close toggle, and even then gaps, halted markets and oracle bands can land the close beyond the limit — the UI says so. The program is beta and unaudited; this is stated on screen and in the About. The owner's own wallet is never bound and revokes in one transaction. Geo risk: Phoenix blocks the US, Canada and the UK (`04-judges-and-winning-patterns.md`, P89).

**Privacy.** No custody of keys or funds; agent keys are Owner-recorded allowlist entries, revocable at any time; server-side data is the policy state, refusals and snapshots needed to operate the rope; no third-party analytics on position data; RPC keys and any credentials server-side only.

## 14. Reproducible README and submission artifacts

Submission set, per the mechanics above: public GitHub repo (the docs, the program, the test suite with counts), live demo URL (the labelled fork environment), pitch video ≤ 3 min (the storyboard below), technical video ≤ 5 min (architecture, invariants, test run), About of 600–900 words with headings Problem → What it does → How it works → Why Solana → What is live / what is not → Risk. Every number in the About is reproducible from a committed command; the "verify it yourself" path is the transaction signatures and program logs from the demo run plus the test counts. Facts cite the recon files with read dates; anything unverified sits in §18A.

## 15. ≤3-minute demo storyboard — preregistered

The frozen judge path **is** the storyboard spine; beats, screen content and assertions are fixed before recording, and each beat's assertion is a test (§12).

| Clock | Beat (frozen) | Screen | Assertion |
|---|---|---|---|
| 0:00–0:20 | "Give your agent the keys, not the vault." The Phoenix rule on screen | Phoenix rule rendered: a position authority "cannot withdraw collateral from Phoenix" | Rule citation + on-chain account field visible |
| 0:20–0:50 | Owner signs `DelegateTrader`; mandate reads 5× max leverage, one market, 2% daily loss, reduce-only trip, kill switch | Signature in wallet; mandate card | `position_authority` = policy PDA on-chain (G-1) |
| 0:50–1:30 | Agent asks 10× — refused on-chain, log shown, refusal recorded; asks 3× — filled through Flight, two signatures | Refusal event with typed reason; fill receipt | Refusal logged; Flight fee accrued (G-3) |
| 1:30–2:10 | Agent attempts withdrawal — Phoenix rejects (authority-only); owner flips kill switch; agent refused; owner's wallet keeps full control, stated plainly | Phoenix rejection; kill switch state; owner order passes | Agent refused post-kill; owner path unaffected |
| 2:10–2:40 | Agreement check | Policy Hawkeye margin vs Phoenix API side by side, with as-of | Within published tolerance (G-5) |
| 2:40–3:00 | Limits, honestly: "Phoenix only. Binds whoever signs through the guardian, not the owner's wallet. Program beta, unaudited." Test counts on screen | Status line: program id, upgrade authority, fork label, test counts | G-7 fork labelling visible throughout |

Fork-only bonus beat if time remains: Pyth pusher stopped → next risk-increasing order refused by the tripwire; resumed → restored.

Note on "two signatures" (the 3× fill): the agent key signs the order intent (fee payer/order signer) and the policy PDA co-signs the CPI into Phoenix as `position_authority` — both signatures are on the one landed transaction.

## 16. Build-window sequence and descope order

Deadline: 2026-12-08 21:00 UTC (4:00 pm ET). Order is risk-front-loaded; each stage ends with its gate green.

| Stage | Window | Deliverable | Gate |
|---|---|---|---|
| 0 | Hour 0–4 | LiteSVM harness with real Phoenix binaries; `DelegateTrader` fixture | G-1 in fixtures |
| 1 | Day 1 | Order CPI path on the fork (Rise typed contexts, return-data auth) | G-2 on the fork |
| 2 | Day 1–2 | Rope checks pre-CPI, refusals, policy account, Owner transitions | S-9 negatives green |
| 3 | Day 2 | Flight builder fee accrual; agreement check | G-3, G-5 |
| 4 | Day 2 | Revocation; permissionless surface; kill switch | G-4, S-2 |
| 5 | Day 2–3 | Daily-loss math, `snapshot_equity`, StaleBaseline tests; tripwire + G-7 fork infrastructure (Pyth pusher, fork-RPC routing) | FR-04/05/06 |
| 6 | Day 3 | Dashboard UI on the fork: rope, refusals, agreement, status line | Judge path runs end to end |
| 7 | Day 3–4 | Auto-close toggle + `trip_close` bounded by slippage; durability plane (Neon/Upstash/Queues/Daemon subscriber) | FR-08/09; budgets |
| 8 | Day 4 | Videos recorded against the pinned build ≥ 12 h before deadline; About written | Submission complete |

**Descope order** (drop from the bottom, never from the judge path): auto-close `trip_close` → durability-plane extras (queue DLQ, multi-instance Daemon) → fork bonus beat (tripwire live in video; kept as a test) → anything else is already outside the slice. The Rescue (§7A) stays holstered as the day-one fallback wedge: if `DelegateTrader`-to-PDA proves late by end of Stage 1, the demo degrades to the Rescue's judge path and the docs' scope lock stays untouched.

**Mainnet stretch.** Only if G-2 proves on mainnet early (before end of Stage 3): deploy the program, re-run the same gates against mainnet, upgrade the claim from "mainnet fork" to "on mainnet". The existence proof (`close-position-and-withdraw` on mainnet) makes this plausible; nothing in the plan depends on it.

## 17. Builder-settled assumptions versus RECTOR-only decisions

**Resolved at the approval gate (RECTOR, 2026-12-05):** the D-table defaults below and the UI/FE decisions were confirmed unchanged; kill authority Owner-only; tripwire on-chain at order time; fork hosted lab-run behind a tunnel; agent auth typed signed order-intent; the program spec becomes the seventh document `PROGRAM-SPEC.md`. See DESIGN-ADR ADR-11's resolution note.

**Builder-settled** (settled here; a sensible builder proceeds without asking): SDK pins — `@ellipsis-labs/rise` 0.13.0 (TypeScript SDK) and `phoenix-rise` 0.17.0 (Rust CPI crate, facade `features = ["cpi"]`; both released 2026-12-04, `04` L106 and `11` [P27]) — these are two artefacts, not a contradiction, per `11-write-paths-and-hooks.md` §4.3; LiteSVM fixture layout; tolerance value for G-5 within the published band; Redis key naming; SSE reconnect interval (≤ 800 s); the 60-minute StaleBaseline threshold (from S-11); event-ledger keying `(signature, ix index)`; fork RPC routing mechanics.

**Open RECTOR decisions** (pre-loaded in contract §7B; each with a recommended default — none resolved silently):

| # | Decision | Options | Recommended default |
|---|---|---|---|
| D-1 | Stale-baseline behaviour | Fail closed for risk-increasing orders (recommended) versus fail open (a soft limit the UI must label soft) | Fail closed; reduce-only stays open; Owner self-heals in one signature |
| D-2 | Snapshot cadence | Per-order plus hourly keeper snapshots (recommended) versus per-order only | Per-order + hourly keeper |
| D-3 | Auto-close default | Off (recommended; Owner opts in to a market close and its slippage) versus on | Off |
| D-4 | Upgrade authority for the deployed build | Squads multisig (recommended) versus immutable | Squads multisig; publish id + authority + deploy slot |
| D-5 | Mainnet stretch trigger | "CPI proves early" needs a clock | If G-2 is green on mainnet by end of Stage 3 (Day 2), deploy; else fork-only |

## 18. Primary documentation used

| Source | Used for | Read date |
|---|---|---|
| `artifacts/docs-contract.md` §7B (normative insert), §5, §6, §8 | Scope, invariants, glossary, writer rules | 2026-12-05 |
| `artifacts/recon/12-judge-sim.md` §3 (C1, C5), §6.B, §7.2–7.6, §8 | Alternatives scores, loss conditions, demo path, risks | 2026-12-05 |
| `artifacts/recon/11-write-paths-and-hooks.md` §2.1, §4, §5 | Phoenix delegation, CPI detail, endpoints, LiteSVM | 2026-12-05 |
| `artifacts/recon/10-competitive-clusters.md` §4, §5, §9 | 116-build field, clusters, white space | 2026-12-05 |
| `artifacts/recon/04-judges-and-winning-patterns.md` §1, §5, §7(c) | Live hackathon rules and quotes, checklist, judge hooks | 2026-12-05 |
| `artifacts/recon/03-perps-infrastructure.md` freshness matrix | Phoenix stream freshness, mark/oracle, serverless socket constraint | 2026-12-05 |
| `artifacts/recon/07-oss-architecture-references.md` §5 Variant C | Architecture shape, durability invariants | 2026-12-05 |
| `artifacts/recon/05-vercel-platform-map.md` §9, §10 | Provider contracts, budgets, gotchas | 2026-12-05 |
| `artifacts/recon/08-house-docs-convention.md` §8.0 form (A) | This document's skeleton | 2026-12-05 |
| hackathons.solana.com hackathon + how-it-works pages (via 04) | Quoted constraints | 2026-12-05 |

## 18A. Unverified until Day-1 or RECTOR confirmation `[UNVERIFIED] register`

| # | Item | Why unverified | Resolution path |
|---|---|---|---|
| DU-1 | PDA as `position_authority` signing Phoenix order CPIs **on mainnet** | Docs show the path; only the program-owned-authority variant is proven locally (`tilt`, demo network); the mainnet `close-position-and-withdraw` program is the existence proof, not our path | Stage 1 G-2 on the fork, then mainnet stretch |
| DU-2 | Phoenix oracle vendor | `03` A5: "vendor not named in the docs read" | Day-1: read the on-chain oracle account on the fork; tripwire keys off `oraclePriceSlot`, which is verified |
| DU-3 | Exact divergence threshold (`tripwire_divergence_bp`) for "healthy" | Chosen default, not measured | Calibrate against live `marketStatsV2` spread in Stage 5 |
| DU-4 | Flight fee accrual to a CPI program in practice | Documented capability (G-3), no third-party proof found | Stage 3 fill on the fork |
| DU-5 | Phoenix REST/WS numeric rate limits | Not published; "authenticated sessions receive higher API limits" (P12) | Probe during Stage 1; budget conservative subscriptions |
| DU-6 | Vercel Daemon behaviour under deploy churn for the subscriber | Beta; SIGTERM 30 s, replaced at any time (05 §10.6) | Cursor-resume + reconnect test in Stage 7 |
| DU-7 | Phoenix's own acceptance of orders under a stale oracle | The perps program is closed; the local `phoenix-v1` clone is the old spot DEX (not evidence). Only our program's stale-oracle refusal is specified | G-7 finding measured on the fork; written into SPEC-BE §13 |

## 19. Measurable definition of done (mandatory submission gate)

| # | Done means | Measured by |
|---|---|---|
| DoD-1 | G-1…G-7 all green against the pinned build | Automated gates + recorded demo run |
| DoD-2 | Every S-1…S-11 invariant has its negative LiteSVM test passing | CI test counts shown in the video |
| DoD-3 | The frozen judge path runs end to end on the labelled fork, ≤ 3:00, recorded | Pitch video file |
| DoD-4 | Every displayed number carries its as-of and fork label; no honesty-copy violation anywhere in product or docs | Copy audit against S-10 |
| DoD-5 | Revocation proven: one transaction, wallet authority restored | G-4 test + demo |
| DoD-6 | Repo, demo URL, both videos, About (600–900 words), judges' contact submitted before 2026-12-08 21:00 UTC | Submission confirmation |
| DoD-7 | Docs set (all six) approved by RECTOR before any build begins | Approval recorded in the handoff chain |
