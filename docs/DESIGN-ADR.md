# belay — Architecture Decision Records (DESIGN-ADR)

**Status:** decision records written 2026-12-05 for the Solana "Perps and Prediction Markets" hackathon (Solana Foundation main track). **Nothing in this document is approved for implementation**; no record here authorises a build. The normative approach insert is contract §7B, "the Guardian", chosen by RECTOR on 2026-12-05 with a fork-floor demo and the mainnet deploy as a stretch. Companion docs: PRD · DESIGN · SPEC-BE · SPEC-FE · SPEC-UIUX. Authority order on conflicts: PRD > DESIGN-ADR > DESIGN > SPEC-BE > SPEC-FE > SPEC-UIUX.

**Status vocabulary** (closed enum): **Accepted** — binding for the hackathon slice; **Accepted (phased)** — binding now with a recorded production path; **PROPOSED / PENDING RECTOR**; **Recorded** — a register, not a choice; **Informational**. Superseded ADRs would be marked here; none are.

The frozen scope lock every ADR below is measured against:

> **Mandatory judge path (frozen at the internal judge simulation, 2026-12-05).** 0:00–0:20 the Phoenix rule on screen: a position authority "cannot withdraw collateral from Phoenix". 0:20–0:50 the trader's wallet signs one transaction, `DelegateTrader`, setting the policy program's PDA as `position_authority`; the mandate reads 5× maximum leverage, one market, 2% daily loss, reduce-only trip, kill switch. 0:50–1:30 the agent asks for 10× — refused on-chain, program log shown, refusal recorded; asks for 3× — filled through Flight, two signatures. 1:30–2:10 the agent attempts a withdrawal — Phoenix rejects it (authority-only instruction); the owner flips the kill switch and the agent is refused; stated plainly that the owner's own wallet keeps full control. 2:10–2:40 agreement check: the policy's Hawkeye margin read equals the Phoenix API's margin for that account. 2:40–3:00 limits: Phoenix only; binds whoever signs through the guardian, not the owner's wallet; program beta, unaudited; test counts.

---

## ADR-1 — Scope lock: Phase 0 is the judge path, nothing else — Accepted (phased)

**Context.** The window is 87 h to the 2026-12-08 21:00 UTC deadline, the venue has no devnet, and the field is calibrated at 116 public perps-side builds (the competitive cluster scan §4–§5, read 2026-12-05). The tempting broader scope is large: dashboards, venue grades, multi-venue enforcement, Jupiter support, AI-agent integrations. The judge simulation (§3, §7.2–7.6, read 2026-12-05) scored the three candidate approaches against three named judge lenses; the chosen approach, B-α "the Guardian, agent-scoped", won on product thesis — the only non-custodial mandate lane in the field — with its clock risk managed by the fork floor. The hackathon's own rule is "pick one wedge and make it excellent" (live page, read 2026-12-05, per the hackathon rules recon §1).

**Decision.** Phase 0 is exactly the frozen judge path above: delegation of `position_authority` to the policy PDA, mandate set, one refused over-leverage order, one filled order through Flight, one refused withdrawal, kill switch, agreement check, honest limits — on the labelled mainnet fork, ≤ 3:00. Every `FR-01…FR-17` in DESIGN §7 traces to the judge path or to a production-hardening classification in the PRD. The production path is recorded, never improvised: **Phase 1** expands to the durability plane at full budgets, additional Phoenix markets, and the Jupiter awareness layer as roadmap only (no delegation exists on Jupiter — perp-protocol recon §5.1, read 2026-12-05 (archived privately)). Scope change is a RECTOR decision, never a builder one.

**Consequences.** The program kernel must carry the full rope from day one (leverage cap, allowlist, exposure caps, daily-loss check, tripwire, kill switch) because every one of them appears in a frozen beat — there is no "add the check later". No doc may imply venue grades, dashboards or multi-venue enforcement inside Phase 0. The Rescue (§7A) is holstered strictly as the day-one fallback wedge: if `DelegateTrader`-to-PDA proves late by end of Stage 1, the demo degrades to the Rescue's judge path and this scope lock stays untouched.

**Alternatives.**
- *The Rescue as the product (A-cut):* mainnet-provable, but the weakest product thesis and a 33-build alert-sentinel field at 28% share; kept as fallback wedge only.
- *B-β, binding mandate on a program-owned account:* refused outright — an unaudited program as authority over real collateral trips the unaudited-authority gate, `tilt` owns the lane and is ahead; "do not enter this variant" (the internal judge simulation §7.6).
- *B-α + Sentinel surfaces (D):* not a third product; collapses into B-α plus one surface, and the sentinel lane is the field's most crowded.

**Status:** Accepted (phased) (judge-path lock unchanged).

---

## ADR-2 — Agency boundary: signing delegation on the owner's existing account, zero custody — Accepted

**Context.** Phoenix distinguishes two seats on a trader account: the wallet `authority` "has full account control" (including `WithdrawFunds`, `DepositFunds`, re-delegation), while the delegated `position_authority` can place and cancel orders and manage stops but cannot withdraw or deposit collateral or re-delegate (the Phoenix write-path study §4.1, read 2026-12-05; established live in the internal judge simulation §3 C5). Three honest boundary levels exist: read-only (alerts), signing delegation (this ADR), and custody (program owns the account or the collateral). The custody lane is occupied by `tilt` — a deep, tested submission whose trader account is "owned by Tilt's `guard` PDA" (the internal judge simulation §3 C1) — and trips the unaudited-authority gate (judge gate G4).

**Decision.** belay occupies the signing lane only: the owner signs one `DelegateTrader` transaction setting belay's policy PDA as `position_authority` on the owner's **existing** Phoenix trader account, and revokes in one transaction with no program cooperation (G-4). Zero custody: the program never holds collateral, never becomes the wallet `authority`, and cannot move funds by construction of Phoenix's own permission checks — the enforcement is Solana account semantics plus Phoenix's own checks, not our UI (DESIGN §10). **Agent-scoped honesty, normative copy:** the policy binds whoever signs **through** the guardian; the owner's own wallet is never constrained, keeps full control, and can always trade directly. Every doc and every screen says "binds whoever signs through the guardian, never the owner's wallet" — the the field's known loss condition — a claim the mechanism does not support — is retired by construction.

**Consequences.** The unaudited-authority gate cannot fire: no real collateral ever sits under an unaudited authority. The rope is enforceable only against keys delegated through it — an owner bypassing the guardian is out of scope by design and stated as such. Refusals, trips and snapshots must all work without our keeper, because the program holds the seat, not our servers. The pitch must carry the withdrawal beat (2:10 in the frozen path) to prove the boundary on-chain rather than in prose.

**Alternatives.**
- *Read-only sentinel:* no enforcement, 33-build crowd, no on-chain differentiation — refused.
- *Custody / program-owned trader account (B-β):* stronger-looking enforcement, but gate G4, `tilt`'s occupied lane, and a false "production-ready" — refused (recorded in ADR-1).
- *Custody with audit:* no budget for an audit inside 87 h; not a Phase 0 option.

**Status:** Accepted.

---

## ADR-3 — Transport: Phoenix WS + REST reads, CPI writes through the pinned crates, Flight builder code — Accepted

**Context.** Venue-access facts, verified live 2026-12-05 (the Phoenix write-path study §2.1, §4; the perps-infrastructure recon freshness matrix): Phoenix exposes REST `GET https://perp-api.phoenix.trade/v1/trader/state/{authority}` (margin, capabilities, slot) and WS `wss://perp-api.phoenix.trade/v1/ws` (`traderState` per (authority, pda_index), `marketStatsV2` with `oraclePriceSlot`, `allMids`; mark = median of adjusted oracle, book and external perps; ~5-slot ≈ 2 s spacing observed for SOL). There is no Phoenix devnet (`getAccountInfo` returned null; programs are mainnet-only and upgradeable). Writes from a program are CPIs through `phoenix-rise` typed contexts, and Vercel Functions cannot hold a socket across invocations (`03` A4), which forces an always-on subscriber.

**Decision.** Three transport lanes, each pinned:
1. **Reads:** Phoenix WS + REST as above, consumed by a Vercel Daemon subscriber (always-on, iad1) with slot-guarded writes; the live view is recomputed on read; every displayed number carries its as-of slot. REST `trader/state` is additionally the agreement-check leg (G-5).
2. **Writes:** CPI through **`phoenix-rise` 0.17.0** (Rust facade, `default-features = false, features = ["cpi"]`) inside the Anchor program; **`@ellipsis-labs/rise` 0.13.0** (npm, MIT) serves the TypeScript clients and tests. These are **two artifacts, not one and not a contradiction**: npm 0.13.0 and crates 0.17.0, both released 2026-12-04 (the Phoenix write-path study §4.3 P27; `04` L106). No doc may flag one "conflicting" pin; SPEC-BE pins the crate for the program and the npm SDK for TS clients/tests. Return data is decoded with the SDK decoder and authenticated against the Hawkeye return-data program id `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` (S-4).
3. **Fills:** Flight builder codes route fills and accrue the builder fee to the policy program (G-3) — the monetisation lane and demo beat at 1:30–2:10.

**Consequences.** The Daemon becomes a load-bearing component with cursor-resume reconnect before `maxDuration` (800 s on Pro) and slot-guarded writes; nothing in function memory. The 0.x SDK is a churn risk acknowledged in the internal judge simulation; it is mitigated by LiteSVM fixtures with the real Phoenix binaries, not by version improvisation. Rate limits are unpublished ([UNVERIFIED] UA-5): one shared subscription per tracked account, fan-out locally, conservative budgets.

**Alternatives.**
- *REST polling only:* loses the ~2 s freshness the tripwire staleness check needs and burns rate budget on identical snapshots — refused for the subscriber; REST retained for snapshots and the agreement check.
- *Yellowstone/gRPC streams:* mainnet gRPC is Helius Business $499/mo and Yellowstone is AGPL-3.0 (never copied) — refused for the slice.
- *Browser-held sockets:* fragile, dies with the tab, no server-side tripwire evaluation — refused.

**Status:** Accepted.

---

## ADR-4 — Core method: on-chain enforcement inside our CPI path, fail-closed; the dishonest shortcuts refused — Accepted

**Context.** Three shortcuts could each "ship the demo" faster, and each is dishonest or fatal: (a) client-side limits — the dashboard checks the rope before letting the agent's request through, enforced by our frontend; (b) fork-only unlabelled — run the demo on a fork and let judges assume mainnet; (c) custody — take the account authority so enforcement is trivially total (this trips the unaudited-authority gate). The internal judge simulation's known loss condition fires when an enforcement claim outruns the mechanism.

**Decision.** Enforcement lives **on-chain, inside belay's CPI path**: before every order the program checks the rope — market allowlist, notional within remaining caps, limit price within `max_slippage_bp` of the reference, post-fill leverage `L_after ≤ max_leverage`, daily-loss check `D = B − E_now ≥ daily_loss_limit_usd` refuses risk-increasing orders (S-3) — and only then executes the CPI into Phoenix; after the CPI it authenticates the return data (S-4) and re-reads state from the trader account, never from unverified return data. **Fail-closed semantics:** any failed check refuses the order with a typed reason, emits a `Refusal` event, and changes no state (S-8); caller authentication requires the Owner or an allowlisted Agent for risk-increasing instructions (S-1); the permissionless surface is reduce-only by construction (S-2). Refusals are first-class product data the owner reads, not log noise (FR-14). The shortcuts are refused **as product decisions, not merely as risks**: the client-side limit is a UI suggestion — one forked client bypasses it, and the judge beat requires an on-chain refusal with a program log; the unlabelled fork is an honesty violation (fork is always labelled); custody trips G4 and is another company's lane.

**Consequences.** Every invariant needs a negative LiteSVM test with the real Phoenix binaries (S-9) — the test suite is the enforcement proof, and the demo's beat assertions are those tests. The rope cannot evolve without an on-chain policy transition (Owner-only, evented, S-6). Latency of one extra program hop is accepted: the product's value is the refusal, not the fastest fill.

**Alternatives.**
- *Client-side limits:* bypassable, unverifiable, judge-fatal — refused.
- *Post-hoc monitoring with alerts:* enforcement after the fill is not enforcement — refused.
- *Program-owned custody (B-β):* recorded and refused in ADR-1/ADR-2.

**Status:** Accepted.

---

## ADR-5 — The identity invariant: the equity-drop identity no relabelling can break — Accepted

**Context.** A risk product lives or dies on whether its central number can be re-labelled, re-based or re-defined into compliance by a future change. Candidate formulations all had escape hatches: "drawdown since session start" (relabellable), "loss on our fills only" (ignores unrealised), "a 0–100 risk score" (invented formula, anti-goal).

**Decision.** The invariant is an identity over on-chain snapshots, stated once and never re-derived: **D = B − E_now**, where `E` is account equity (realised + unrealised, read on-chain via `hawkeye::ViewMargin`), `B` is the day baseline — the latest on-chain equity snapshot whose timestamp precedes UTC midnight — and `D` is loss today. The rope refuses a risk-increasing order when `D ≥ daily_loss_limit_usd`. Two structural properties make it relabelling-proof: (1) **every input is on-chain** — the snapshot instruction `snapshot_equity` writes equity at a slot, and both `B` and `E_now` are reads of chain state, so no client, keeper or UI can redefine either term; (2) **a program cannot read past equity** — without a snapshot there is no baseline, so history cannot be silently re-based; the baseline moves only forward in time. Derived semantics are fixed with it: the limit stops new risk and never closes a position by itself; StaleBaseline (newest pre-midnight snapshot older than 60 minutes) fails closed for risk-increasing orders while reduce-only, cancel and close stay available (S-11); a post-midnight snapshot is never used as the baseline; an overnight move is measured from the last pre-midnight snapshot, never from a lazily rolled value.

**Consequences.** SPEC-BE §5 must carry this formula verbatim from DESIGN §8; any change to the identity (a different baseline rule, a different equity source) is a new ADR requiring RECTOR approval, not a code change. Copy discipline follows mechanically: "stops adding risk after $X lost today", never "lose at most $X" — because the identity provably does not cap realised future losses. The margin-agreement check (G-5) anchors `E_now` to the venue's own numbers within a published tolerance; disagreement renders "disagrees", never a silently substituted number.

**Alternatives.**
- *Realised-PnL-only loss:* hides unrealised bleeding — refused.
- *Session-relative drawdown:* trivially reset by reconnecting — refused.
- *Venue-reported liquidation proximity as "loss":* measures a different thing (single-position, not account equity) — refused as the invariant; retained only as displayed margin health.

**Status:** Accepted.

---

## ADR-6 — The one in-slice promotion: permissionless auto-close `trip_close`, default off — Accepted (phased)

**Context.** The honest-copy rule creates a product gap: the daily-loss limit stops new risk, but open positions can keep losing; the only real cap is a market close after the limit hits. Adding auto-close is the single most valuable promotion available inside the slice — but it is also the riskiest instruction in the program, because it lets anyone send a market close on the owner's account. The alternative promotion candidates (a custody vault for "real caps", multi-venue enforcement, venue grades) all fail the scope lock or the honesty rules.

**Decision.** Exactly one promotion enters the slice: **`trip_close`** — when the Owner-set auto-close toggle is on **and** `D ≥ daily_loss_limit_usd` holds on-chain, anyone (our keeper included) may call the permissionless `trip_close`, a reduce-only market close bounded by the Owner's `max_slippage_bp`. Default is **off**: the Owner opts in to a market close and its slippage, because a default-on instruction that anyone can trigger during an oracle incident is a foot-gun. Guards: the reduce-only bound makes it risk-decreasing by construction; the slippage bound caps execution damage; gaps, halted markets and oracle bands can still land the close beyond the limit — the UI says so (S-10). Production path: auto-close is recommended for owners running unattended agents; the toggle state and its `max_slippage_bp` are Owner-only transitions, evented (S-6).

**Consequences.** FR-09 acceptance covers toggle-off refusal, toggle-on execution within the slippage cap on the fork, and the closed enum of `trip_close` failure outcomes in SPEC-BE §6. Descope order in DESIGN §16 drops `trip_close` first if the window tightens — it is a promotion, not a judge-path beat. The kill switch and `trip` remain separate Owner/condition-gated controls; no doc merges them.

**Alternatives.**
- *Custody vault to guarantee the cap:* trips the unaudited-authority gate, occupies `tilt`'s lane, contradicts ADR-2 — refused.
- *Auto-close default on:* a stranger-triggerable market close by default — refused as a default; the toggle exists for opting in.
- *Keeper-only auto-close:* the cap would die with our server; the frozen path demands a kill switch that works when the server does not — refused; permissionless is the point.

**Status:** Accepted (phased).

---

## ADR-7 — Demo fixture, wallet and target: LiteSVM for tests, labelled mainnet fork for the demo, never unlabelled — Accepted

**Context.** Phoenix has no devnet — programs are mainnet-only, upgradeable, and `getAccountInfo` on devnet returned null (verified 2026-12-05, the Phoenix write-path study §4). The hackathon allows devnet/fork demos **only if labelled** (live page + Stocklana 2nd/3rd precedent, read 2026-12-05). The CPI path runs against a 0.x SDK with no devnet to rehearse on, and the tripwire needs a controllable oracle to demonstrate staleness both ways (G-7).

**Decision.** Two environments, both pinned:
1. **Tests:** LiteSVM with the **real Phoenix protocol binaries**, using the published fixtures (`phoenix-rise-litesvm-test`, `default-localnet.json`; helpers `delegate_position_authority`, `add_pda_trader`, `try_setup_flight_builder`). Every S-invariant has its negative test here; gates G-1, G-4 and the S-9 suite run in CI before they are ever demo steps.
2. **Demo:** a **labelled mainnet fork** running Phoenix's production programs — hosted as a lab-run Docker `solana-test-validator --clone` behind a tunnel, kept alive through judging (2026-12-15) per the RECTOR decision at the approval gate — with G-7 infrastructure treated as demo-blocking: a Pyth pusher keeping oracle `publish_time` advancing (stoppable on command), fork-RPC routing for both the FE venue read path and the Daemon subscriber, and the trip-close keeper targeting the fork. Every displayed number is labelled fork with its as-of slot; the pitch claims "proven on a mainnet fork, mainnet-ready" and **never** claims mainnet while running fork.
3. **Wallets and target:** the demo resolves owner, agent and keeper to deterministic fixture keypairs on the fork; the target is the owner's fork-cloned Phoenix trader account delegated to the policy PDA. **Mainnet stretch**, not alternative: only if G-2 proves on mainnet before end of Stage 3 does the program deploy and the claim upgrade live (RECTOR decision D-5 clocks this). The recorded alternative — an unlabelled fork or a fake "mainnet" claim — is **never a fallback**; it is an honesty violation, not a plan B.

**Consequences.** G-7 is the riskiest infrastructure item and is scheduled at Stage 5 with the tripwire; the fork label and as-of are UI invariants (DoD-4). Fixture drift between LiteSVM and the fork is bounded by using the same real binaries in both.

**Alternatives.**
- *Localnet-only demo:* weaker than a fork of production programs; the fork is strictly more evidence — refused.
- *Mainnet-first demo:* an unaudited program CPI-gambling on the demo's critical path, the exact risk the fork floor exists to remove — refused.
- *Devnet:* does not exist for Phoenix — unavailable.

**Status:** Accepted.

---

## ADR-8 — Pre-registration as anti-cherry-picking — Accepted

**Context.** A demo of a risk-enforcement product is trivially cherry-pickable: choose the market, the moment and the take that flatter it, then generalise. Judges reward "a working end-to-end demo", and the strongest credibility asset available is showing the machinery was fixed before the run.

**Decision.** The demo is **pre-registered**: the storyboard (DESIGN §15) is the frozen judge path itself, with beats, screen content and assertions fixed before recording; each beat's assertion is an automated test (DESIGN §12), so "the demo passes" and "the test suite passes" are the same statement. The mandate values shown (5× maximum leverage, one market, 2% daily loss) are fixed in the storyboard, not chosen at record time. The agreement check (G-5) and its tolerance are published before the run; the tripwire demonstration is scripted both ways (pusher stopped → refused; resumed → restored) rather than shown only on the happy path. Test counts are shown on screen at 2:40–3:00. Nothing in the recorded video may be re-cut to remove a failed assertion; a failed assertion blocks the recording until fixed.

**Consequences.** The storyboard doubles as the demo-script source of truth for SPEC-FE's demo invariants; recording is pinned to the build (DESIGN §16 Stage 8, ≥ 12 h before deadline). Post-hoc edits to beats or tolerances require a RECTOR-approved ADR amendment, recorded here.

**Alternatives.**
- *Free-form demo recording:* cherry-pickable, unreproducible, and untestable — refused.
- *Scripted but assertions-free:* a script without assertions is theatre; the binding to tests is what makes pre-registration verifiable — refused.

**Status:** Accepted.

---

## ADR-9 — Replay and fixture publication terms — Accepted

**Context.** Judges and users must be able to reproduce claims without trusting the video; the submission set promises "every number in the About is reproducible from a committed command" (DESIGN §14). Publication terms must be decided before anything is published: what is committed, what is fork-scoped, and what may be claimed from a replay.

**Decision.**
1. **Fixtures committed:** the LiteSVM fixture set (`default-localnet.json` plus the helper wrappers) and every known-answer test input are committed to the repo; the S-9 negative suite is runnable with one command from a clean checkout.
2. **Replay committed:** the demo run's transaction signatures and program logs are committed as a replay manifest; the "verify it yourself" path is those signatures plus the test counts — no video-only evidence.
3. **Claim terms:** a replay on the fork may claim "proven on a labelled mainnet fork"; only a live mainnet run may claim "on mainnet"; a replay never upgrades either claim. Fixture-derived numbers are labelled fixture-derived, never presented as live.
4. **Boundary:** nothing owner-identifying is published; demo wallets are fixture keypairs; the fork RPC endpoints ship in the repo as demo configuration, labelled as such.

**Consequences.** SPEC-BE's replay section (cursors, event ledger keyed `(network, signature, kind-disambiguated instruction ordinal)`) and the repo's README inherit these terms; the submission About links the replay manifest. Any future claim outside this vocabulary is a documentation violation (DoD-4).

**Alternatives.**
- *Video-only evidence:* unreproducible — refused.
- *Publishing nothing until after judging:* forfeits the credibility asset during judging — refused.
- *Claiming fork results as mainnet-ready without the label:* honesty violation — refused.

**Status:** Accepted.

---

## ADR-10 — Single-key, single-provider for the slice; recorded production redundancy path — Accepted (phased)

**Context.** The slice needs exactly one deliberate external service: a Solana RPC provider (reads, WebSocket subscriptions, transaction submission). Vercel first-party primitives cover everything else (the provider platform map §2–§9, read 2026-12-05). Helius Free gives 1 M credits/mo at 10 RPS with standard WebSockets; Developer $49 adds 50 RPS and enhanced WS (`05` §4.6). Multi-provider failover before the deadline would spend the window on infrastructure the demo never exercises.

**Decision.** For the slice: **one RPC provider, one API key, server-side only** — Helius or an equivalent (Helius recommended for the SDK and watchtower invariants we port; final provider pick is builder-settled). The provider is the one deliberate external dependency; there is no public RPC proxy, no client-side keys, no second provider. **Production path (Phase 1, recorded):** a second provider behind the `helius-sdk` retry/failover transport pattern (the OSS architecture references §4.1, MIT), rate-budget monitoring, and webhook gap reconciliation via `getSignaturesForAddress` backfill — the redundancy is a recorded expansion, not improvised.

**Consequences.** A provider outage degrades the demo-visible read path and the keeper's view; the health signal in the status line must say so rather than show stale numbers as live (durability principle). Every client obligation in SPEC-FE assumes transport-only retry against this single endpoint. Key rotation and the provider's rate profile belong in SPEC-BE §1's provider contract.

**Alternatives.**
- *Public RPC endpoints:* no WebSocket reliability, rate-uncapped, no SLA — refused.
- *Dual-provider from day one:* spends the window on failover the demo cannot exercise; deferred by this ADR, not dropped — recorded as Phase 1.
- *Self-hosted RPC:* hardware and operations the window cannot absorb — refused.

**Status:** Accepted (phased).

---

## ADR-11 — Open RECTOR decisions and recommended defaults — Recorded

The four decisions pre-loaded by contract §7B, each with its recommended default. None is resolved silently; the defaults below are what the program kernel assumes **if RECTOR does not override by the docs-approval gate**.

| # | Decision | Options | Recommended default | Rationale anchor |
|---|---|---|---|---|
| D-1 | Stale-baseline behaviour | Fail closed for risk-increasing orders vs fail open (a soft limit the UI must label soft) | **Fail closed** — reduce-only, cancel and close stay available; a policy armed today accepts de-risk orders only until the first UTC-midnight baseline promotion, and the owner self-heals with one `snapshot_equity` signature once the window opens | S-11; a soft daily-loss limit contradicts S-10 copy discipline |
| D-2 | Snapshot cadence | Per-order + hourly keeper snapshots vs per-order only | **Per-order + hourly keeper** — keeps StaleBaseline out of reach once the first baseline is promoted, and survives idle periods | S-11; FR-05 |
| D-3 | Auto-close default | Off vs on | **Off** — the Owner opts in to a market close and its slippage | ADR-6; a default-on stranger-triggerable close is a foot-gun |
| D-4 | Upgrade authority for the deployed build | Squads multisig vs immutable | **Squads multisig**, publishing program id, upgrade authority and last-deploy slot in the UI status line | S-7; immutable blocks the mainnet-stretch claim upgrade |
| D-5 | Mainnet stretch trigger | Clock on "CPI proves early" | **If G-2 is green on mainnet by end of Stage 3 (Day 2), deploy; else fork-only** | DESIGN §16 Stage 3; recorded here because it bounds the stretch claim in ADR-7 |

**Resolved at the approval gate (RECTOR, 2026-12-05).** Every row above is confirmed at its recommended default. Gate resolutions: kill authority **Owner-only** (contract §7B S-2 amendment recorded); tripwire locus **on-chain at order time** (the program reads oracle staleness/divergence itself; the keeper only observes and demonstrates); fork hosting **lab-run Docker `solana-test-validator --clone` + tunnel**, alive through judging; agent API auth **typed signed order-intent** verified against the on-chain allowlist (60 s replay window); program spec **seventh document** `PROGRAM-SPEC.md` (contract §3.7). Also confirmed unchanged: UI/FE defaults (U-1, U-2, F-1…F-4), F-5 (delegate/revoke build + rearm stay as the orchestrator resolved them), repo license none, and the public-submission sanitization line (internal scoring → private appendix before any public repo).

**Status:** Resolved — all rows confirmed by RECTOR at the approval gate, 2026-12-05.

---

## ADR-12 — UI stack and design-language adoption, with every license — Accepted

**Context.** RECTOR's binding principles: Radix + Tailwind + shadcn/ui, "unique and easy to use", no AI slop. The design base is fixed by contract §6 from `06-oss-design-references.md` (Recommendation, read 2026-12-05); every adopted component must carry its license in the docs, and the reference-only set must never be copied.

**Decision.**
1. **Stack (pinned):** Next.js on Vercel; **shadcn/ui** in the `new-york-v4` style on **Tailwind CSS v4** over **Radix** primitives; **shadcn-admin** (MIT) as the application shell.
2. **Token strategy:** the ownable parts are the disciplines, not palettes — Percolator's "sharp/small radii — a terminal, not rounded-lg SaaS" and neutral-depth shadows; dYdX's semantic token roles and rem-only spacing (pattern, no code); Harness's separation of the UI accent from long/short green/red (green/red reserved for PnL and side). Palette is a RECTOR call in SPEC-UIUX.
3. **Design language + license discipline:** Percolator Launch (Apache-2.0) — token discipline, `StatusLine` + `UserMessage`, explainer modals, route-level `error.tsx`/`loading.tsx`; Harness (Apache-2.0) — onboarding/ticket/alert logic ported framework-neutral; **`lightweight-charts` 5.3.0** (Apache-2.0) for charts; Tremor Raw (Apache-2.0) for `BarList`/`ProgressBar`/`Callout` accents.
4. **Interaction conventions:** plain language in the first ticket, errors as words with details folded, one line-icon set (Lucide), motion 150/300 ms with `prefers-reduced-motion`.
5. **Anti-slop floor (binding):** the 14 anti-slop rules are normative in SPEC-UIUX, each with its check (lint, unit test, design review); no gradients, glows, glass, uniform card grids, default Inter, or emoji as icons.
6. **Signature moment:** the refusal — a typed, on-chain refusal event rendered to the owner with reason, time and program log — specified in SPEC-UIUX and SPEC-FE.
7. **Reference-only, never copied:** dYdX v4-web (AGPL-3.0 plus termination clause), GMX interface (BSL 1.1), Jupiter Perps' closed UI, Mango (AGPL-3.0); TradingView's charting library (proprietary) — patterns only where noted, code never.

**Specification of record:** SPEC-FE §1 (stack, tokens, component inventory) and SPEC-UIUX §1a.

**Consequences.** Every adopted file carries its license notice at import; sloplint (`hallmark` scope app) gates UI tasks at zero `FAIL` per the house convention. License discipline is verifiable in review; any new dependency repeats the table here or in SPEC-FE.

**Alternatives.**
- *Custom widget kit over raw Radix:* rebuilds what shadcn ships; more slop surface, less review coverage — refused.
- *TradingView charting library:* proprietary archive — refused (ADR-12 item 7).
- *Component code from the AGPL/BSL reference set:* license-incompatible with the repo — refused.

**Status:** Accepted.

---

## ADR-13 — Production domain `belay.rectorspace.com` and the brand-asset set as demo-blocking — Accepted

**Context.** PRD DR-3 fixes brand `belay`, repo `RECTOR-LABS/belay`, and brand assets as demo-blocking (ADR pointer for DR-3: this record). The production domain is served by the house convention: Vercel Pro team `LABS-1`, push-to-deploy, production domain `<project>.rectorspace.com` with Cloudflare DNS, deployments behind Vercel Authentication until the submission flip (the house docs convention §3.6, read 2026-12-05). A demo with placeholder branding reads as unfinished to judges scoring "quality of execution".

**Decision.** Production domain **`belay.rectorspace.com`**, deployed on the house Vercel stack, behind Vercel Authentication until the submission flip. The brand-asset set is **demo-blocking**: logo direction and the usage rules (where the mark appears, fork labelling placement, the status line's program id / upgrade authority / deploy slot) must exist before the pitch video is recorded — a recording cannot be re-shot after submission to add them. Brand voice follows the honesty copy rules everywhere the mark appears: "stops adding risk after $X lost today", "binds whoever signs through the guardian, never the owner's wallet", the fork label on every screen.

**Consequences.** SPEC-UIUX owns the brand-asset table and usage rules; the build window places asset completion before Stage 8 (video recording). Domain and DNS work is builder-settled inside the house convention; the submission flip (Authentication off) is a RECTOR action at submission time.

**Alternatives.**
- *Vercel preview URL as the demo link:* unbranded, reads as a staging environment — refused.
- *Separate marketing domain:* another surface to maintain inside 87 h; the house domain convention already exists — refused.
- *Assets deferred to after the build:* collides with the fixed recording slot and DoD-4 — refused.

**Status:** Accepted.

---

## Cross-reference and pointer alignment

| Decision record (PRD §6) | Subject | ADR of record |
|---|---|---|
| DR-1 | Approach pick: the Guardian, not the Rescue | ADR-1 (scope lock), ADR-2 (boundary) |
| DR-2 | Fork-floor demo; mainnet stretch; production domain | ADR-7 (fork), ADR-1 (phased path), ADR-13 (domain) |
| DR-3 | Brand, repo, brand assets demo-blocking | ADR-13 |
| DR-4 | Agent-scoped honesty | ADR-2 |

## Sources

| Source | Used for | Read date |
|---|---|---|
| `artifacts/docs-contract.md` §3.6, §6, §7B, §8 | ADR list, normative insert, invariants, writer rules | 2026-12-05 |
| `artifacts/docs-fanout-briefs.md` §2 W6 | Writer brief | 2026-12-05 |
| House docs convention §8.0 form (B), §3.6 (archived privately) | ADR skeleton, status vocabulary, house domain convention | 2026-12-05 |
| Internal judge simulation §3, §6, §7.2–7.6, §8 (archived privately) | Alternatives scores, gates G1/G4, `tilt` deep dive, loss conditions | 2026-12-05 |
| Phoenix delegation + CPI write-path study §2, §4 (archived privately) | Phoenix seats and delegation, CPI detail, SDK pins P27, LiteSVM fixtures | 2026-12-05 |
| Provider platform map §2–§9 (archived privately) | Provider tiers, RPC limits, delivery semantics | 2026-12-05 |
| OSS design references, Recommendation (archived privately) | UI stack, licenses, token disciplines | 2026-12-05 |
| OSS architecture references §4 (archived privately) | Commodity components and licenses, failover transport | 2026-12-05 |
| `~/local-dev/RECTOR-LABS/belay/docs/DESIGN.md` | Alternatives table, FRs, domain model, storyboard, build sequence, unverified register | 2026-12-05 |
| `~/local-dev/RECTOR-LABS/belay/docs/PRD.md` §6 | Decision records and ADR pointers | 2026-12-05 |

## Unverified register

| # | Item | Why unverified | Resolution path |
|---|---|---|---|
| U-A1 | Phoenix's own acceptance of orders under a stale oracle | Perps program closed; local `phoenix-v1` clone is the old spot DEX (not evidence) | G-7 finding measured on the fork; written into SPEC-BE §13; never asserted (inherited from DESIGN UA-7) |
| U-A2 | Flight fee accrual to a CPI program in practice | Documented capability, no third-party proof | Stage 3 fill on the fork (G-3) |
| U-A3 | Phoenix REST/WS numeric rate limits | Not published | Probe during Stage 1; conservative budgets (ADR-3) |
| U-A4 | PDA as `position_authority` signing CPIs on mainnet | Docs show the path; only program-owned variants proven locally | G-2 on the fork, then the stretch |
| U-A5 | RPC provider region co-location with iad1 | Not documented by providers | Measure from a deployed function before pinning (ADR-10) |
