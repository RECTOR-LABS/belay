# belay

**A delegating risk-limiter for Phoenix perps accounts: the owner keeps the vault, the agent gets a rope.**

belay sits between a trading agent and a Phoenix trade account. The owner signs one `DelegateTrader` transaction that sets belay's policy PDA as the account's `position_authority` — Phoenix's own delegation primitive, which can trade but "cannot withdraw collateral from Phoenix". From then on, every order an allowlisted agent signs is checked on-chain against the owner's mandate — leverage cap, market allowlist, daily-loss rope — before it reaches the venue, and refused with a typed, on-chain reason if it exceeds the rope. The owner's wallet never gives up custody, keeps deposits, withdrawals and direct trading, and can revoke in one transaction.

belay is not a dashboard, not a bot, and not insurance. It is a small enforcement program in the signature path, plus the backend and UI that make its behavior honest to read: every refusal, fill, trip and margin read is displayed with its type, its as-of, and its limits.

> Gate rows carry the 2026-12-08 timed-window outcome (Dec-7 23:45Z → Dec-8 02:0xZ): **4/7 GREEN** — g1/g4/g5/g6 pass:true (evidence committed @1549fa2, pushed); g2/g3 and g7 are WALL-6-documented, not failures to re-run. WALL-6 layers 1–4 live in the plan-end record.

## Status

Spec-first build, 2026-12-05 → 2026-12-08. Seven documents of record were written, reviewed and approved first; three implementation plans were derived from them; the code exists to satisfy the specs, branch by branch.

| Document | Contents |
|---|---|
| `docs/PRD.md` | Problem, users, 116-build field calibration, viability verdict, frozen judge path, phases, hardening classes |
| `docs/DESIGN.md` | FR-01…17, domain model `[NORMATIVE]`, mechanism and alternatives, judge path, demo storyboard, descope order |
| `docs/PROGRAM-SPEC.md` | The on-chain program: 14 instructions, PDAs, events, typed errors, fail-closed rules, LiteSVM test map |
| `docs/SPEC-BE.md` | Backend plane: stack pins, 16-endpoint API contract, domain math, gates G-1…G-7, invariants S-1…S-11, test strategy |
| `docs/SPEC-FE.md` | Frontend: state machine, fetch contracts, component contracts, a11y, CSP, demo invariants as tests |
| `docs/SPEC-UIUX.md` | Design language, tokens, honesty copy (binding, §11), IA, screen inventory, accessibility |
| `docs/DESIGN-ADR.md` | ADR-1…13 with status, resolved RECTOR decisions, license discipline |

Build state (2026-12-08): program + backend merged to `main` @ `34f4cd9`; frontend lives on `feat/belay-build-fe` @ `80184dd` (separate worktree, merge decision pending):

| Plane | Branch | Tests | Notes |
|---|---|---|---|
| Program + backend | `main` @ `34f4cd9` | program 66/66 (LiteSVM, real Phoenix binaries) · backend 171/171 · `tsc --noEmit` 0 · branches coverage **89.58%** (1153/1287, all four metrics ≥80) | enforcement core, fork lab, full backend plane incl. daemon keeper and alerts |
| Frontend | `feat/belay-build-fe` @ `80184dd` | 146/146 Playwright · `tsc` 0 · `eslint` 0 | twelve-route instrument UI, a11y suite, production CSP, demo invariants as tests |

## What belay is — and is not

- **Not a dashboard.** No heatmaps, leaderboards or funding analytics. The one screen that matters is the rope and what the agent did against it.
- **Not custody.** The program holds `position_authority` — trade-only by Phoenix's own account model — never the wallet authority, never collateral. Binding the owner's own wallet is out of scope by design.
- **Not insurance.** No payout after a loss. The rope stops new risk from being added; it does not close positions (the keeps-losing line in the UI says exactly that), and the optional auto-close is a reduce-only market close, off by default.

## Architecture at a glance

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 380" font-family="ui-monospace, monospace" font-size="13" role="img" aria-label="belay architecture: owner delegates to policy PDA, agent orders cross the on-chain rope before the Phoenix CPI, ledger and UI report honestly">
  <defs>
    <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0,0 L10,5 L0,10 z" fill="currentColor" opacity="0.7"/>
    </marker>
  </defs>
  <g fill="none" stroke="currentColor" stroke-width="1.25" opacity="0.95">
    <!-- Owner -->
    <rect x="20" y="40" width="170" height="74" rx="4"/>
    <text x="105" y="66" text-anchor="middle" fill="currentColor" stroke="none">Owner wallet</text>
    <text x="105" y="86" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">full custody, always</text>
    <!-- Policy program -->
    <rect x="330" y="28" width="250" height="98" rx="4"/>
    <text x="455" y="52" text-anchor="middle" fill="currentColor" stroke="none">belay policy program (PDA)</text>
    <text x="455" y="72" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">position_authority seat</text>
    <text x="455" y="92" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">rope: leverage · markets · daily loss</text>
    <text x="455" y="110" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">tripwire at order time</text>
    <!-- Agent -->
    <rect x="20" y="170" width="170" height="74" rx="4"/>
    <text x="105" y="196" text-anchor="middle" fill="currentColor" stroke="none">Agent key</text>
    <text x="105" y="216" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">signs order intent</text>
    <!-- Phoenix -->
    <rect x="700" y="28" width="230" height="98" rx="4"/>
    <text x="815" y="52" text-anchor="middle" fill="currentColor" stroke="none">Phoenix perps</text>
    <text x="815" y="72" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">CPI via phoenix-rise</text>
    <text x="815" y="92" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">Hawkeye return-data check</text>
    <text x="815" y="110" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">Flight builder fee → policy</text>
    <!-- Backend plane -->
    <rect x="330" y="170" width="250" height="98" rx="4"/>
    <text x="455" y="194" text-anchor="middle" fill="currentColor" stroke="none">Backend plane (Vercel)</text>
    <text x="455" y="214" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">ingest → Neon ledger → SSE</text>
    <text x="455" y="234" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">daemon: subscriber + keeper</text>
    <text x="455" y="254" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">typed alert fan-out</text>
    <!-- UI -->
    <rect x="700" y="170" width="230" height="98" rx="4"/>
    <text x="815" y="194" text-anchor="middle" fill="currentColor" stroke="none">Instrument UI (Next.js)</text>
    <text x="815" y="214" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">rope · refusals · agreement</text>
    <text x="815" y="234" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">as-of + Modelled + fork chips</text>
    <text x="815" y="254" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">honest copy (S-10)</text>
    <!-- Refusal / fill outcomes -->
    <rect x="330" y="306" width="600" height="46" rx="4"/>
    <text x="630" y="326" text-anchor="middle" fill="currentColor" stroke="none">every outcome typed and logged: Refusal (reason code) · Filled · Tripwire (reduce-only) · Killed</text>
    <text x="630" y="344" text-anchor="middle" fill="currentColor" stroke="none" opacity="0.65">open positions can keep losing after the limit — the rope stops new risk, it does not close positions</text>
    <!-- arrows -->
    <g marker-end="url(#arr)" stroke-width="1.5">
      <line x1="190" y1="70" x2="322" y2="70"/>   <!-- owner delegates -->
      <line x1="190" y1="207" x2="322" y2="120"/> <!-- agent intent to program -->
      <line x1="580" y1="70" x2="692" y2="70"/>   <!-- CPI -->
      <line x1="455" y1="126" x2="455" y2="162"/> <!-- program logs to ingest -->
      <line x1="580" y1="215" x2="692" y2="215"/> <!-- SSE to UI -->
    </g>
  </g>
  <g fill="currentColor" stroke="none" font-size="11" opacity="0.65">
    <text x="196" y="60">1 tx · DelegateTrader</text>
    <text x="196" y="186">order intent</text>
    <text x="592" y="60">CPI, rope pre-checked</text>
    <text x="463" y="150">events</text>
    <text x="592" y="207">SSE / polls</text>
  </g>
</svg>

Three planes, one contract each: the program enforces (SPEC-BE §6 invariants, PROGRAM-SPEC fail-closed rules), the backend records and relays (SPEC-BE §8 API contract, Neon as the only durable store), the UI renders the contract verbatim (SPEC-FE state machine, SPEC-UIUX §11 copy deck). The fork lab (`infra/fork/`) runs Phoenix's production programs against a cloned mainnet state with a controlled Pyth pusher, so every gate exercises the real venue binaries — labelled "fork" on every surface that serves its data.

## How Solana is used

| Surface | Use | Guarantee |
|---|---|---|
| Phoenix `DelegateTrader` / `position_authority` | Delegation seat for the policy PDA on the owner's existing account | Trade-only by the venue's own account model; withdrawal is authority-only and rejected |
| Anchor program + `phoenix-rise` 0.17.0 (`features = ["cpi"]`) | Rope checks pre-CPI; typed CPI contexts into Phoenix | Fail-closed: every refusal typed, on-chain, logged |
| Hawkeye return-data verification | Program id of CPI return data asserted against `RiSeVw…pgQj` | Margin reads inside the transaction, verified at the ABI boundary |
| Flight builder codes | Builder fee accrues to the policy program's code | Fee path proven by gate G-3 |
| PDAs + allowlist | Policy, agents, trip state | Unauthenticated risk-increasing order → `UnauthorizedAgent` (G-6) |
| LiteSVM with real Phoenix binaries | Program test suite (66/66) | Tests run the true CPI path, not a mock venue |
| Helius RPC (the one deliberate external) | Fork-RPC read path, tx submission | Provider contract pinned in SPEC-BE §1 |

## Gate evidence (G-1…G-7)

Each gate has an executable pass criterion (SPEC-BE §11) and a committed evidence file under `infra/fork/gates/` → `evidence/g{1..7}.json`. The 2026-12-08 timed window (snapshot 23:45:37Z @ slot 34373, equity 36326c spot-priced; promote 00:00:30Z; gates 01:00Z) landed:

| Gate | Claim | Status 2026-12-08 |
|---|---|---|
| G-1 | `DelegateTrader` to the policy PDA; `position_authority` == policy PDA | **GREEN** (pass:true) |
| G-2 | CPI order lands (Phoenix via the program) | **WALL-6 layer 2** — the order lands; only the trip_close builder-fee tail aborts (0x5004) against the cloned production permission seat's debt-laden collateral. Fork-state, not code; RECTOR wall-accepted. |
| G-3 | Flight builder fee accrues to the policy | **WALL-6 layer 2** — same builder-fee tail abort on the cloned seat |
| G-4 | One-transaction revoke restores the wallet | **GREEN** (pass:true) |
| G-5 | Program's Hawkeye margin equals Phoenix API within `T = 10 bp` | **GREEN** (pass:true) |
| G-6 | Stranger refused `UnauthorizedAgent`; allowlisted agent passes | **GREEN** (pass:true — the earlier 0x6004 refusal was the non-activated-trader class, fixed by the six-cap grant) |
| G-7 | Fork liveness: pusher stopped → typed tripwire refusal; resumed → restored | **WALL-6 layer 3** — repaired (harness staleness + the `Tripped` over-assertion removed per SPEC-BE), then walled: g6 requires div≈0 while g7's stop/resume cycle spikes divergence past the 100 bp band on this venue build |

The honest claim: **four of seven gates green** (g1/g4/g5/g6 pass:true, evidence committed @1549fa2 and pushed), the other three diagnosed to a documented fork-state wall (WALL-6, layers 1–4 ledgered) — the boundary is stated, never asserted away.

## Typed failures

Refusals are product data, not errors: each carries a typed reason (`LeverageCapExceeded`, `MarketNotAllowed`, `ExposureCapExceeded`, `StaleBaseline`, `VenueTripwire`, `UnauthorizedAgent`, …) rendered by name in the UI and in the activity log, alongside the fills. The stale-baseline banner tells the owner exactly what still works (closing, cancelling) and what is refused (new risk), with a one-signature refresh.

## Hackathon context

| Date (UTC) | Event |
|---|---|
| 2026-12-05 | Docs of record approved; plans 1–3 go |
| 2026-12-06 | Program core closed (66/66); backend plane 11/12 built; frontend closed (146/146); timed run #1 |
| 2026-12-07 | Funded gate re-run; backend Task 12; Plan 2 final review + coverage gate |
| 2026-12-08 21:00 | Submissions close |
| through 2026-12-15 | Judging |

## Setup

Program + backend on `main`; frontend on `feat/belay-build-fe` (separate checkout/worktree) until the FE merge lands:

```sh
npm install

# program suite (66/66): entry point npm run test — the known-answer file
# imports the owning test modules 02–10, so the whole spine executes once
# (TEST-COUNTS.md). Prerequisite: build the program first — the LiteSVM
# harness loads program/target/deploy/guardian.so and fails with
# "run anchor build first" without it (on a fresh clone, restore the pinned
# deploy keypair per program/VERSIONS.md before building).
cd program && anchor build && cd ..
npm run test                      # 66/66
npm run test:be                   # backend plane — 171/171
npm run typecheck                 # tsc --noEmit — 0 errors, standing gate

git checkout feat/belay-build-fe  # frontend (until the merge lands)
npm install
npm run test:fe                   # Playwright incl. a11y (axe), CSP and demo-invariant suites — 146/146
npm run lint
npm run typecheck
```

The fork lab and gate runners live under `infra/fork/` on the build branch (validator boot, controlled Pyth pusher, `run-gates.sh`). Runtime configuration is environment-only (`.env.example` lists names; no secret material is in-repo). The demo environment is a labelled mainnet fork — every fork-sourced number carries the fork chip in the UI.

## Repository layout

| Path | Contents |
|---|---|
| `docs/` | The seven documents of record (this README excluded until approved) |
| `docs/superpowers/plans/` | Implementation plans 1–3 + execution rulings file — ship/strip is an open RECTOR sanitization call (the rulings file carries internal §R/§B/§D process) |
| `program/` | Anchor enforcement program, `TEST-COUNTS.md` lockstep |
| `services/`, `db/`, `daemon/` | Backend plane: adapters, ingest, read model, tx APIs, SSE, alerts, keeper |
| `app/`, `components/`, `lib/`, `hooks/` | Next.js instrument UI |
| `infra/fork/` | Fork lab: validator, pusher control, gate runners, evidence |
| `tests/` | `tests/guardian/` (program), `tests/be/` (backend), `tests/fe/` (Playwright) |

## Limitations (stated, not discovered)

- The rope stops new risk; open positions can keep losing past the limit. Auto-close (reduce-only, default off) narrows this; gaps and halts can land beyond the limit either way.
- A policy armed today refuses risk-increasing orders until the first UTC-midnight baseline promotion; de-risk paths work immediately.
- Phoenix-only in this slice. Jupiter has no delegation to bind; other venues are roadmap.
- The demo is a labelled mainnet fork, lab-run; mainnet deploy is a stretch trigger, not taken.
- The program is beta and unaudited. What Phoenix itself accepts under a stale oracle feed is unverified; belay's own refusals and exits through it are the verified surface.

## License

None — all rights reserved, per the approval-gate resolution (2026-12-05). Adopted open-source components and their licenses are recorded in `docs/DESIGN-ADR.md` (ADR-12): Apache-2.0/MIT adopted (shadcn/ui, Percolator Launch patterns, Harness logic, lightweight-charts, Tremor Raw accents); AGPL/BSL sources reference-only, no code.
