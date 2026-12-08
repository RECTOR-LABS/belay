# belay — Product Requirements Document

**Status:** design of record pending RECTOR approval; no implementation authorized by this document alone
**Version:** 1.0 · **Date:** 2026-12-05 · **Track:** Solana "Perps and Prediction Markets" hackathon, main track — https://hackathons.solana.com/hackathons/perps-and-prediction-markets, read live 2026-12-05
**Design of record:** `docs/DESIGN.md` (evidence date 2026-12-05) · **Normative sources:** `docs-contract.md` §7B; recon notes 01–13, archived privately (read 2026-12-05 unless stated)
**Companion docs:** DESIGN · SPEC-BE · SPEC-FE · SPEC-UIUX · DESIGN-ADR · **Model identity:** `belay-perps-v1`

**Product in one line:** For anyone whose automation trades perps with their money on Phoenix: belay holds `position_authority` on their existing account and enforces their rope on-chain — max leverage, market allowlist, daily loss limit, venue tripwire, kill switch — on every order signed through it, with zero custody and revocation in one transaction — **not another paste-a-wallet dashboard, not a custody vault**.

An Anchor policy program takes the `position_authority` seat the owner's wallet delegates with one signature. Whoever signs through the guardian — a bot key, an AI agent, a copy-trading service, a junior desk trader — trades under the owner's mandate; the owner's own wallet keeps full control the entire time and revokes in one transaction. Failure is reported as typed on-chain refusals the owner sees as first-class product data, never as silent passes.

---

## 1. Problem

**The user's own recurring question.** Anyone who hands a bot, an AI agent or a junior trader a key that can move leveraged capital asks one question, and asks it every time a new key is cut:

> *How do I give my agent a key that cannot blow the account, without handing over custody, and keep a kill switch that works when my server does not?*

**The venue's own words make the primitive real, and make its limit real.** Phoenix documents a two-seat design: the wallet `authority` "has full account control", while the delegated `position_authority` can trade but "cannot withdraw collateral from Phoenix" (the Phoenix write-path study §2.1, quoting https://docs.phoenix.trade/phoenix/collateral-and-accounts/accounts, read 2026-12-05). Delegation exists; the missing half is the mandate. A raw agent key today is either the full wallet (custody, and the agent can drain it) or a position authority with **no leverage cap, no loss limit, no allowlist and no tripwire** — the agent can open 20× on any market the moment its prompt or its operator goes wrong.

**What exists today and why it stops short.**

| Existing option | What it gives | Where it stops short |
|---|---|---|
| Hand the agent the wallet key | Full automation | Full custody; no bound of any kind |
| Phoenix `position_authority` (raw key) | No withdrawal | Unlimited leverage, no loss limit, no allowlist, no tripwire, no kill switch |
| Wallet agent rails (WalletConnect for Agents) | Scoped transfers | Caps at 0.75 SOL / 50 USDC and cannot trade (`02-trading-tooling.md` Moat lens §1) |
| Venue-side agent keys (Pacifica) | Server-scoped API keys | Venue-mediated, not on-chain; scope is the venue's, not the owner's (the Phoenix write-path study §2.4) |

**The specific gap.** "Guarded agent execution on Solana — scoped keys, caps, revocable mandates" is named in the moat lens as trust + infrastructure that incumbents structurally will not build (`02-trading-tooling.md` Moat lens §3): venues are single-venue, wallet rails cannot trade, and the one agent arena on Solana perps was built on a venue that closed. The mandate layer of this hackathon's own field enforces only on accounts its programs own (custody) or reads only (dashboards) — see §3.

---

## 2. Target users

**Primary.** **Agent owners and bot operators on Phoenix** — a person or team that lets automation (a trading bot, an AI agent, a copy-trading fan-out) sign perp orders with their capital. **Completed job:** delegate `position_authority` to belay's PDA in one transaction; arm a mandate (leverage cap, market allowlist, daily loss limit, tripwires, kill switch); give the agent its key; watch refusals and fills as first-class events; revoke in one transaction when trust ends. The account was never touched custody-wise: deposits, withdrawals and direct trading stay with the owner's wallet, always.

**Secondary (not the judge path).** **Junior desk traders and delegated human signers** — a desk lead binds a trainee's signing key to a mandate instead of sharing the wallet. **Completed job:** the same delegation and mandate flow, with the lead reading refusals as a coaching log. Also **owner-run keepers**: the owner arms auto-close so that anyone (belay's keeper included) may send the permissionless trip-close once the daily-loss condition is true on-chain.

**Not users by design.**

| Group | Why out |
|---|---|
| Custody seekers | belay never holds collateral. A program-owned account (tilt's lane) is hard enforcement with a custody trade-off — out of scope and stated as such (contract §7B). |
| Owners wanting a bound on their own wallet | belay binds whoever signs through the guardian, never the owner's wallet; the owner keeps full control. Enforcement on the owner is custody. Stated as such in every surface. |
| Traders needing enforcement on Jupiter, Pacifica or GM Trade this hackathon | Jupiter has no trading delegation (the Phoenix write-path study §2.2); awareness only, as roadmap. Phoenix only in-slice. |
| Dashboard, heatmap, leaderboard and carry-analytics consumers | Different product; the field already has 33 of them. |

---

## 3. Competitive landscape

### 3.1 Field calibration

**116 public perps-side builds** observed as of 2026-12-05 (123-row table incl. 6 unverified + 1 non-entry; the competitive cluster scan §3, §4). Risk-adjacent work dominates: 33 sentinel/liquidation-dashboard builds (28%), 19 liquidation-insurance builds (16%), 10 on-chain risk-mandate builds (9%) — 53% of the perps-side field is liquidation protection in total. Maturity: 30 skeleton, 73 demo-able, 13 production-ish; 6 stars across all 123 repos; 0 builds show a mainnet transaction from an outside user (§9 item 7). The 30-second pattern-match risk: a judge sees "paste a wallet, see your liquidation price" 33 times before reaching this submission. belay's counter is structural, not cosmetic: it is the only observed build that enforces on a trader's **existing** account without owning it.

### 3.2 Third-party products

| Existing product | Verified scope (dated, sourced) | Our distinct job |
|---|---|---|
| `noegng/tilt` | On-chain risk mandate for **one Phoenix account whose trader account is owned by Tilt's guard PDA** — program-owned, custody lane. Private demo network running real Phoenix mainnet programs; **not on mainnet, not audited**; claims ~178 tests (83 Rust + 64 TS + 31 service) and a 30-check E2E script; 1 bp Flight fee; 6 visitor wallets / 3 mandates vs 26/24 own (the competitive cluster scan §8.1; the internal judge simulation §3 C1, read 2026-12-05) | **Agent-scoped, no-custody enforcement** — belay holds `position_authority` (a PDA) on the owner's existing account via `DelegateTrader`; the owner never gives up the account. That lane is unoccupied (the internal judge simulation §8, B-α). Plus: venue tripwire, permissionless trip-close, refusal log as product data. |
| `alex csl/gapguard` | Phoenix; "Fix now" reduce-only close or add-collateral via a mainnet Flight builder code; durable-nonce Autopilot "verified on mainnet" **by simulation**; live on Vercel; single-venue alerts (the internal judge simulation §3 C2; the competitive cluster scan §5) | Different user and mechanism entirely: gapguard watches and rescues a human's position; belay binds a signer's authority before orders happen. No overlap in the enforcement primitive. |
| `tubloko/liquidation-guard` | Jupiter + Phoenix read-only alerts, exact liquidation price, Telegram; signed Jupiter add-collateral "not yet proven on mainnet by our build"; GitHub Actions snapshot every ~10 min, drops data older than 6 h (the competitive cluster scan §5; the internal judge simulation §3 C2) | Alerts describe risk; belay prevents it on-chain. No shared surface beyond "risk" vocabulary. |
| Liquidation Autopsy (`yohunshadow/liq-autopsy`) | Read-only post-mortem per Phoenix liquidation: minute-by-minute replay, loss decomposition, "what would have saved you"; "no wallet connect, no keys, no transactions"; graveyard rebuilt every 6 h on GitHub Actions (the competitive cluster scan §8.4) | Autopsy explains losses after the fact; belay is the "what would have saved you" made live and on-chain. Cites it as evidence the post-mortem lane exists. |
| Solflare Perps native features | Phoenix front-end inside the wallet: no bridge, no network fees, USDC stays on Solana; exclusive mobile Perps venue in Frontier Traders Season 1 (`02-trading-tooling.md` Moat lens §2); no policy layer, no agent mandate, no delegation UI | belay composes above it: a Solflare Perps account is a Phoenix account and can delegate to belay without leaving the wallet. Integration depth is Phase 1. |
| Sentinel cluster (33 builds: nowick, lifeline, perp-guard, liqwatch, perp-sentinel, …) | Read-only alerting, mostly single-venue; 94 of 116 field repos ship no alert channel at all; 0 mention Discord or wallet-notification protocols (the competitive cluster scan §5) | Not our lane. belay's alerts (refusal and tripwire events to Discord/Telegram) serve the mandate, they are not the product. |
| Insurance cluster (19 pm-AMM cover builds) | Buy a YES token that pays if price touches the liquidation price; Cushn 2 users, 20 devnet covers (the competitive cluster scan §5, §9) | Insurance pays after loss; belay stops new risk before it. Complementary, not competing. |
| Mandate cluster (Guardrail, Brake, Abhaya, clearguard, mandate-solana) | Program-owned accounts (custody) or whitepapers; "Devnet only"; "not on mainnet and not audited"; none enforces on an existing account (the competitive cluster scan §9 item 1) | The direct cluster. belay's differentiation is exactly the seat: `position_authority` on the owner's account, not ownership of it. |

### 3.3 Against the track's own pattern-match targets

Judges scoring "could this be a real product that people will actually use?" will pattern-match against 33 dashboards and 19 insurance tokens before reading a word. The first screen must therefore show the **seats**, not a number: the Phoenix delegation rule quoted on screen, the owner's wallet and belay's PDA holding `position_authority`, and the rope — before any liquidation-price widget appears. Design ownership sits in SPEC-UIUX.

---

## 4. Viability verdict: MODERATE — and why that is honest

**Why the verdict is not lower.** The enforcement primitive is real and documented: `DelegateTrader` sets `position_authority`, a PDA may hold it and must sign through CPI, and revocation is one transaction (the Phoenix write-path study §2.1). The lane is empty: white-space item 1 is enforcement on a trader's existing accounts, and no observed build does it without owning the account (the competitive cluster scan §9). The closest competitor proves the technical ceiling without occupying the lane: tilt runs the real Phoenix programs on a private demo network with a large claimed test suite — and is not on mainnet. RECTOR's lab already holds the needed rails: kami's preflight-signed transaction loop, nuntius' idempotent Discord fan-out, the adrena arena's perps program patterns, and a LiteSVM CPI-safety harness (the lab assets inventory). The official `close-position-and-withdraw` program on mainnet is the existence proof that a third-party program can CPI into Phoenix (contract §7B risks).

**Why the verdict is not higher.** The demand evidence cuts against the agent framing: primary-source analysis shows the liquidation loser is the **manual** trader — manual traders bear ~96% of liquidation volume and forced exits cost $344M gross (the internal judge simulation §3 C6) — which is why the Rescue scored higher overall. The reference alert product's own data (66.4% of 3,682 liquidations hit accounts whose free balance could have covered the top-up, the perps-infrastructure recon §6 Q4) describes human traders, not agent owners. Phoenix geoblocks the US, Canada and the UK (the hackathon rules recon; the internal judge simulation §6.B), narrowing who can even demo live. The CPI path must be proven on a 0.x SDK (Rise 0.13.0) with **no devnet** — LiteSVM with the real binaries is the only supported test path. And Solflare distribution pull is weaker than the Rescue's (the internal judge simulation §7.3).

**Net.** A MODERATE verdict with the best product thesis in the candidate set (the internal judge simulation §8.1: B-α carries "the best product thesis of the four" and the highest Phoenix ceiling) and the hardest 87-hour mechanics. The fork-floor demo (contract §7B, RECTOR decision 2026-12-05) exists precisely to make this buildable honestly: prove the policy program on a labelled mainnet fork, claim "proven on a mainnet fork, mainnet-ready", and take the mainnet deploy only if the CPI path proves early.

---

## 5. Mandatory judge path (hard scope lock, preserved verbatim)

> **Mandatory judge path (frozen at the internal judge simulation, 2026-12-05).** 0:00–0:20 the Phoenix rule on screen: a position authority "cannot withdraw collateral from Phoenix". 0:20–0:50 the trader's wallet signs one transaction, `DelegateTrader`, setting the policy program's PDA as `position_authority`; the mandate reads 5× maximum leverage, one market, 2% daily loss, reduce-only trip, kill switch. 0:50–1:30 the agent asks for 10× — refused on-chain, program log shown, refusal recorded; asks for 3× — filled through Flight, two signatures. 1:30–2:10 the agent attempts a withdrawal — Phoenix rejects it (authority-only instruction); the owner flips the kill switch and the agent is refused; stated plainly that the owner's own wallet keeps full control. 2:10–2:40 agreement check: the policy's Hawkeye margin read equals the Phoenix API's margin for that account. 2:40–3:00 limits: Phoenix only; binds whoever signs through the guardian, not the owner's wallet; program beta, unaudited; test counts.

**Rule for the demo:** the entire path runs on a **labelled mainnet fork** of Phoenix's production programs; the pitch says "proven on a mainnet fork, mainnet-ready" and never claims mainnet while running fork (contract §7B). The fork demo is a mandatory gate on this path: G-7 fork-demo liveness (Pyth pusher advancing `publish_time`, fork-RPC routing for the venue read path and subscriber, and the tripwire proven on OUR side: with the pusher stopped, the policy program refuses risk-increasing orders with a typed error before any CPI while its own permissionless reduce-only, cancel and trip-close paths stay available). What PHOENIX itself accepts under a stale oracle is UNKNOWN — the perps program is closed and the local phoenix-v1 clone is the old spot DEX, not evidence; it is a recorded G-7 finding, measured on the fork and written into SPEC-BE §13. Phoenix price validation is exercised in the fresh case only. Fallback: §7A the Rescue is the day-one wedge only if G-1/G-2 fail early — never a silent swap.

---

## 6. Decision records (pointers)

| DR | Topic | Default | Details |
|---|---|---|---|
| DR-1 | Approach pick: the Guardian (§7B), not the Rescue (§7A) | §7A is the day-one fallback wedge only | ADR-1 |
| DR-2 | Demo on a labelled mainnet fork; mainnet deploy as stretch; production domain `belay.rectorspace.com` | Fork floor; deploy only if CPI proves early | ADR-7, ADR-13 |
| DR-3 | Brand `belay`; repo `RECTOR-LABS/belay`; brand assets demo-blocking | Chosen 2026-12-05 | ADR-13 |
| DR-4 | Agent-scoped honesty: binds the signer, never the owner's wallet | Normative copy rule (S-10) | ADR-2 |

---

## 7. Phased goals and non-goals

### Phase 0 — Hackathon slice (mandatory gate)

**Judge path end to end on the labelled mainnet fork**, gated by day-one gates G-1 through G-7 (contract §7B): `DelegateTrader` to a PDA-held authority; a CPI order landing on mainnet or fork; Flight fee accruing to a CPI program; one-transaction revoke; margin-read agreement within tolerance; typed refusal of an unauthenticated risk-increasing order while an allowlisted Agent passes; fork-demo liveness. **World-class UI bar (binding)** — "'it works, it's a hackathon' is rejected as a design posture" (the house docs convention §6). **Submission artifacts:** GitHub URL, demo URL (labelled fork), pitch video ≤ 3:00 and technical video ≤ 5:00 (a 600–900-word About with Problem → What it does → How it works → Why Solana → What is live / what is not → Risk), `.env.example`, screenshots, brand assets, attribution for Apache-2.0/MIT design sources, documented limitations (the hackathon rules recon §5).

**Slice non-goals (justified).** No mainnet deploy unless CPI proves early. No Jupiter/Pacifica/GM Trade enforcement. No owner-wallet binding. No venue grades. No dashboard analytics. No Solflare Notifications in-slice (Telegram/Discord deliver events; see §9 rot risks).

### Phase 1 — Production v1

| # | MVP limitation | Production v1 goal | Source |
|---|---|---|---|
| 1 | Demo runs on a labelled mainnet fork | Mainnet deploy of the policy program; claim upgraded live; G-1–G-6 re-proven on mainnet | contract §7B demo decision |
| 2 | Program unaudited beta | Security review of the Anchor program; published program id, upgrade authority, last-deploy slot in the UI status line | S-7 |
| 3 | Demo event channel | Owner alerts (refusals, tripwires, trips, baseline staleness) to Discord/Telegram via Nuntius-style idempotent fan-out with delivery receipts | the lab assets inventory nuntius; watchtower invariants |
| 4 | Demo wallet on the fork | Solflare Perps onboarding depth: delegate from inside the wallet flow; Flight builder code with fee share | the Phoenix write-path study §2.1 |
| 5 | Trip-close keeper proven on the fork only; auto-close default off | Keeper-operated trip-close on mainnet under auto-close, with slippage bounds and honest gap behaviour | S-2 |
| 6 | No Jupiter awareness | Jupiter position awareness (read-only) shown beside the Phoenix account — enforcement stays impossible there and is stated as such | the Phoenix write-path study §2.2 |

### Phase 2 — Growth

| # | Direction | Posture |
|---|---|---|
| 1 | Jupiter Perps | Roadmap only — **awareness**, never enforcement: Jupiter has no trading delegation (the Phoenix write-path study §2.2). |
| 2 | Pacifica | Roadmap only — API agent keys are server-scoped, not on-chain; watch for program-level delegation. |
| 3 | GM Trade | Roadmap only — no trading delegation found (the Phoenix write-path study §2.3). |
| 4 | Copy-trading risk tooling | Near-empty cluster (the competitive cluster scan §9 item 10); a mandate per copied trader is a natural fit. |

### Production-hardening classification

Legend: **PROMOTE-TO-GOAL** in-slice · **KEEP-OUT** never · **HACKATHON-ONLY** labelled demo conditions · **RE-TIERED** moved to Phase 1.

| Item | Class | Disposition |
|---|---|---|
| On-chain policy enforcement with typed refusals (S-1, S-3, S-8) | PROMOTE-TO-GOAL | Every invariant negative-tested on LiteSVM with real Phoenix binaries (S-9) |
| Fail-closed semantics incl. stale baseline (S-11) | PROMOTE-TO-GOAL | `StaleBaseline` refusal with one-signature self-heal |
| CPI return-data authentication (S-4) and account checks (S-5) | PROMOTE-TO-GOAL | Known-answer test table in SPEC-BE |
| Owner-only policy transitions with before/after events (S-6) | PROMOTE-TO-GOAL | In-slice |
| Multisig upgrade authority (S-7) | RE-TIERED | In-slice: published program id + authority + slot; Squads multisig is the Phase 1 default pending RECTOR decision (§12) |
| Mainnet deploy | RE-TIERED | Phase 1 unless CPI proves early (stretch, RECTOR decision 2026-12-05) |
| Fork demo labelling, fork RPC routing, Pyth pusher (G-7) | HACKATHON-ONLY | Demo-blocking in-slice; torn down after judging |
| Discord/Telegram owner alerts | RE-TIERED | Demo shows the refusal log; channel fan-out lands in Phase 1 |
| Custody / program-owned trader account | KEEP-OUT | tilt's lane; trips the unaudited-authority gate |
| Binding the owner's own wallet | KEEP-OUT | Stated as such everywhere; never claimed otherwise |
| Enforcement on other venues | KEEP-OUT | Awareness only, roadmap |

**Explicitly still an MVP (honest list):** unaudited beta program; Phoenix-only enforcement; fork-labelled demo; single market in the demo mandate; no outside users; test counts shown instead of audit reports; alerts demonstrated in-slice only as the refusal log.

### Standing non-goals (kept out, justified) and **Anti-goals**

**Standing non-goals:** prediction markets (RECTOR: "i will not build a prediction app"); custody in any form; binding the owner's wallet; venue grades; dashboards/heatmaps/leaderboards; TP/SL requests as rescue; the words "MEV-protected", "four venues" or "24/7" without receipts; more than one project per track.

**Anti-goals** (failure even if technically working): claiming mainnet while running fork; any copy of the form "lose at most $X" or "cannot lose more than" — the rope "stops adding risk after $X lost today", and open positions can keep losing unless auto-close is on; presenting the what-if line with illustrative numbers instead of the account's actual positions labelled modelled; shipping a mandate the owner cannot revoke in one transaction; refusals hidden from the owner.

---

## 8. Success metrics

**Correctness gates (binary, before anything else counts):** G-1…G-7 each pass or the slice is not done; every S-1…S-11 invariant has its negative test green in CI; G-5 agreement within the tolerance SPEC-BE freezes; the frozen judge path records end to end on the fork in one take.

**Demo/submission gates:** live labelled-fork demo URL a stranger can open; pitch ≤ 3:00 and technical ≤ 5:00 recorded ≥ 12 h before deadline; About 600–900 words with "What is live / what is not"; refusal receipts the judge can click; test counts published, none invented.

**Operational budgets (starting values; SPEC-BE freezes them):** finalized block → refusal/tripwire event visible in the owner's log p95 ≤ 3 s on the serverless path; policy check adds bounded per-order latency, budgeted in SPEC-BE and enforced by test; margin read agreement G-5 within published tolerance; state only in Neon (system of record) and Upstash Redis, never function memory or local disk; subscribers resume from a cursor and reconnect before `maxDuration` (contract §6).

**Product metrics (production):** accounts delegated, orders refused and why (refusal mix as the trust metric), revocations completed in one transaction, trip-close lands bounded by slippage cap, owner alert delivery receipts acknowledged.

---

## 9. Risks

| Risk | Class | Posture |
|---|---|---|
| **Claim conflict** — judges read "agent guard" as binding the owner | Product/trust | Agent-scoped copy everywhere (S-10); the judge path states it plainly at 1:30–2:10 |
| **CPI path on a 0.x SDK with no devnet** (Rise 0.13.0) | Technical | LiteSVM with real Phoenix binaries; the official `close-position-and-withdraw` mainnet program as existence proof; G-2 decided day one |
| **Phoenix geoblocks the US, Canada and the UK** (dated 2026-12-05, the hackathon rules recon; the internal judge simulation §6.B) — rot risk: block list can change | Rot / legal | Demo wallet and recording jurisdiction confirmed day one; fork demo reduces live-venue exposure |
| **Venue status churn** — Drift→Velocity halted new signups/deposits Nov 25–26 2026 after its insurance-fund flaw; Flash Trade winding down Aug 7 2026; Adrena ceased Aug 27 2026 (perp-protocol recon §5.5, §5.8, read 2026-12-05; archived privately) — rot risk: Phoenix's status can change | Rot | Venue facts re-verified before submission day; "never listed as live" enum respected (contract §4) |
| **Solflare Notifications 404s** [UNVERIFIED] — docs reach unconfirmed from RECTOR's session | Rot / distribution | Telegram/Discord are the in-slice channels; Solflare Notifications re-verified before any Phase 1 claim |
| **tilt ships fast** — closest competitor created 2026-12-04 with a large claimed test suite; assumed entering the main track (the internal judge simulation §3 C1, §9 Q8) | Competitive | Differentiate on the seat (no-custody) and the honesty object, not on test-count arms race |
| **G-3 Flight fee** may not accrue to a CPI program | Technical | Decided day one; fee path dropped honestly if it fails — never claimed |
| **Venue stale-oracle behavior UNKNOWN** — what Phoenix itself accepts under a stale oracle is not documented; the perps program is closed and the local phoenix-v1 clone is the old spot DEX, not evidence [UNVERIFIED] — rot/finding risk: any exits-under-stale-oracle claim must be scoped to belay's own permissionless surface | Rot / correctness | Stale-oracle enforcement asserted only for the policy program (typed refusal before CPI); venue behavior measured on the fork as a G-7 finding and recorded in SPEC-BE §13; never claimed venue-side |
| **Daily-loss limit misread as a loss cap** | Trust | Copy rule enforced (S-10); auto-close default off pending RECTOR (§12); UI states gap/slippage behaviour |
| **Deadline mechanics** — submissions close 2026-12-08 21:00 UTC; videos, About and wallet-linked submission consume hours (the hackathon rules recon §1, §5) | Schedule | Fork demo chosen precisely to fit the clock; scope frozen first two hours |

**Unverified register** (all read 2026-12-05; anything not verified live is listed here):

| # | Item | Where carried | Resolution path |
|---|---|---|---|
| PU-1 | Solflare Notifications docs access and latency (reported 404s) | §9 risks (Solflare row); §12 decision 6 | Re-verified before any Phase 1 claim; Telegram/Discord in-slice |
| PU-2 | Phoenix-side stale-oracle behavior — what the venue itself accepts is undocumented; phoenix-v1 clone is the old spot DEX, not evidence | §5 rule for the demo; §9 risks (venue stale-oracle row) | Recorded G-7 finding measured on the fork; written into SPEC-BE §13 |

---

## 10. Key dates

| Date (UTC) | Event |
|---|---|
| 2026-12-01 13:30 | Hackathon opened; 1,115 registered / 18 submissions shortly after launch (the competitive cluster scan §3) |
| 2026-12-05 | RECTOR chose §7B; docs fan-out; field read: 1,551 registered / 177 submissions (the competitive cluster scan §3); 87 h to close at the 05:20 read (the internal judge simulation §3 C8) |
| 2026-12-08 21:00 | **Submissions close** (edits allowed until then) |
| 2026-12-15 21:00 | Judging ends; winners announced on the page |

---

## 11. Compliance / eligibility / editorial policy

"Start something new, or add a feature to a project you already have: judges score what you build during the hackathon" — belay is new; RECTOR-LABS assets (kami, nuntius, adrena arena patterns, LiteSVM skill) are disclosed open-source components, "fine if you say so". One submission per team; wallet linked; judges' contact required. Projects are private until after judging. No perps bounty exists — the only judged track is the pm-AMM prediction bounty, which a perps-only build does not enter (hackathon rules page, verified 2026-12-05).

---

## 12. Open RECTOR decisions

**Resolved at the approval gate (RECTOR, 2026-12-05):** all rows confirmed at their recommended defaults — see DESIGN-ADR ADR-11's resolution note.

No implementation plan is authorized by this PRD alone. Defaults are recommendations, not choices.

| # | Decision | Options | Recommended default |
|---|---|---|---|
| 1 | Stale-baseline behaviour (S-11) | Fail closed for risk-increasing orders vs fail open (soft limit the UI must label soft) | **Fail closed**; reduce-only stays open; owner self-heals in one signature |
| 2 | Snapshot cadence | Per-order plus hourly keeper snapshots vs per-order only | **Per-order plus hourly keeper** |
| 3 | Auto-close default | Off (owner opts into a market close and its slippage) vs on | **Off** |
| 4 | Upgrade authority for the deployed build | Squads multisig vs immutable | **Squads multisig** |
| 5 | Demo wallet jurisdiction and funding, given Phoenix's US/Canada/UK geoblocks | Which wallet, funded where, recorded from where | Decide day one; fork demo minimizes live-venue dependence |
| 6 | Solflare Notifications pursuit | Verify docs access and latency before spending hours vs Telegram/Discord only in-slice | **Telegram/Discord only**; Solflare re-verified before Phase 1 claims ([UNVERIFIED]) |
| 7 | Repo license | House precedent is none; open-source components disclosed | **None**, matching house repos; revisit at Phase 1 |
