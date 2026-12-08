<div align="center">

<img src="docs/media/hero.png" alt="belay — the guardian seat for delegated Phoenix perps trading" width="720">

**One transaction delegates. Every order after that walks the rope — leverage, market allowlist, daily loss.**

[![Live demo](https://img.shields.io/badge/live-belay.rectorspace.com-ff5a00)](https://belay.rectorspace.com)
[![Program tests](https://img.shields.io/badge/program%20tests-66%20pass-4ade80)](#test-suite)
[![Backend tests](https://img.shields.io/badge/backend%20tests-177%20pass-4ade80)](#test-suite)
[![Frontend tests](https://img.shields.io/badge/frontend%20tests-146%20pass-4ade80)](#test-suite)
[![Gate evidence](https://img.shields.io/badge/gates-4%2F7%20green%20·%203%20documented-ff8a3d)](#gate-evidence)
[![Demo](https://img.shields.io/badge/demo-labelled%20mainnet%20fork-ff8a3d)](#proven-where)

</div>

> **Canonical demo:** <https://belay.rectorspace.com> · **Pitch video:** [`docs/media/pitch.mp4`](docs/media/pitch.mp4) ([stream](https://zw0myaqsu5aauaez.public.blob.vercel-storage.com/pitch-final.mp4)) · **Technical video:** [stream](https://zw0myaqsu5aauaez.public.blob.vercel-storage.com/tech-final.mp4) · **Replay:** [recorded fork demo, beat by beat](https://belay.rectorspace.com/replay)

belay is an **on-chain guardian, not a dashboard**. The owner signs one `DelegateTrader` transaction making belay's policy PDA the `position_authority` on their own Phoenix trader account — custody never moves. From then on, every risk-increasing order an agent signs CPIs through the guardian, which enforces the rope **before the venue ever sees the order**: leverage cap, market allowlist, daily-loss limit, oracle tripwire. Refusals are typed, on-chain, first-class events. Risk-reducing actions are never blocked. The owner keeps full control the entire time.

---

## Table of contents

- [The 30-second version](#the-30-second-version)
- [The problem](#the-problem)
- [The guardian model](#the-guardian-model)
- [Architecture](#architecture)
- [The check ladder](#the-check-ladder)
- [Live demo](#live-demo)
- [Proven where?](#proven-where)
- [Gate evidence](#gate-evidence)
- [Test suite](#test-suite)
- [Quickstart](#quickstart)
- [Repository layout](#repository-layout)
- [Limitations (stated, not discovered)](#limitations-stated-not-discovered)
- [Roadmap](#roadmap)
- [FAQ](#faq)
- [License](#license)

## The 30-second version

- **The problem:** delegated trading on Phoenix is all-or-nothing. Hand a trading bot, a script, or an AI agent `position_authority` and nothing on-chain stops a bad config from sizing 20×, trading unapproved markets, or bleeding the account one bad loop at a time.
- **The belay answer:** a policy program takes the delegation seat. The owner's rope — leverage cap, allowlist, daily loss, slippage — is enforced by CPI, pre-sign, with typed on-chain refusals.
- **The guarantee:** with the rope armed, a delegated agent cannot add risk past the leverage cap, outside the market allowlist, once the daily-loss limit is hit, or on a stale oracle — and the owner can end all new risk with one signature.
- **The proof:** 66 program tests against real Phoenix binaries, 177 backend, 146 frontend; 4 of 7 gate artifacts green with machine-written evidence in this tree; the demo runs on a labelled mainnet fork of Phoenix's production programs.
- **The honesty rule:** every displayed number carries its as-of and a fork chip. We never claim mainnet while running the fork. Beta, unaudited.

## The problem

Delegated trading today is all-or-nothing:

| Today | What it means |
|---|---|
| Agent holds `position_authority` | It can size 20×, trade any market, and walk the account off a cliff through bad trades — the venue enforces its own solvency, not your intent |
| Dashboard "limits" | Client-side, unenforced, decorative |
| Custodial vaults | The program takes the account — trust the operator, hope the smart contracts hold |
| Nothing at all | One bad loop bleeds the account; manual traders already bear most liquidations, unattended agents multiply it |

What's missing is an **enforcement seat between the agent's signature and the venue**.

## The guardian model

| Property | How |
|---|---|
| **Delegation** | Owner signs one `DelegateTrader` tx → policy PDA becomes `position_authority` on the owner's existing Phoenix trader account |
| **The rope** | Max leverage · market allowlist · daily-loss limit ("stops adding risk after $X lost today") · exposure caps · slippage band |
| **Enforcement** | Guardian CPI checks the rope, then forwards to Phoenix — typed `Refusal` with the check index on every bound |
| **Tripwire** | Oracle staleness/divergence flips the policy to reduce-only automatically, on-chain, at order time |
| **Kill switch** | Owner-only, one signature; permissionless `reduce_only_close` / `cancel_all` / condition-gated `trip` work without our keeper |
| **Custody** | None. The owner's wallet keeps full control; the seat only trades |

## Architecture

```mermaid
flowchart LR
    O[Owner wallet<br>keeps custody] -->|DelegateTrader · 1 tx| G
    A[Agent keys<br>allowlisted] -->|signs order| G
    subgraph G[Guardian program · policy PDA]
        R[rope checks<br>§3.9 ladder]
    end
    G -->|CPI only after rope passes| P[Phoenix venue]
    K[Keeper + permissionless trip] -.-> G
```

The program reads the oracle price account itself — staleness via slot age, divergence vs the mark — **before any CPI**. The venue tripwire is enforced on-chain at order time; the keeper only observes and demonstrates.

## The check ladder

Every risk-increasing `order` walks the same fixed ladder; the **first failure is the typed outcome**, with the check index recorded in the refusal event ([PROGRAM-SPEC §3.9](docs/PROGRAM-SPEC.md)):

| # | Check | Refusal |
|---|---|---|
| 1 | Signer ∈ {owner} ∪ allowlisted agents (S-1) | `UnauthorizedAgent` |
| 2 | `trip_state`: `killed` refuses risk-increasing for everyone (owner reduce-only/cancel pass); `reduce_only` refuses risk-increasing (S-2) | `VenueTripwire` / kill refusal |
| 3 | `position_authority` == policy PDA (S-5) | `NotDelegated` |
| 4 | Baseline valid: newest pre-midnight snapshot ≤ 60 min — risk-increasing only (S-11) | `StaleBaseline` |
| 5 | On-chain tripwire: oracle slot age and divergence vs the mark, read at order time — breach flips `trip_state → reduce_only` | `VenueTripwire` |
| 6 | Daily loss `D = B − E_now` under limit, equity via `hawkeye::ViewMargin` — risk-increasing only (ADR-5) | `DailyLossLimit` |
| 7 | Market allowlist · exposure headroom · post-fill leverage cap | `MarketNotAllowed` / `ExposureCapExceeded` / `LeverageCapExceeded` |
| 8 | Limit-price band vs reference, or post-only (S-3) | `SlippageBandExceeded` |

Refused orders write nothing. Reduce-only orders skip checks 4–6's refusal paths (they pass under `StaleBaseline` and `DailyLossLimit`) but never skip 1–3 — **the rope never blocks you from getting safer**.

## Live demo

<https://belay.rectorspace.com> — the instrument, deployed: landing renders the read path before any wallet connects, every number carries its as-of and a fork chip, and the health endpoint degrades honestly when a probe can't answer.

[![The rope refusing a risk-increasing order, on-chain](docs/screenshots/refusal-terminal.png)](https://zw0myaqsu5aauaez.public.blob.vercel-storage.com/pitch-final.mp4)

*Click the frame to watch the pitch video (2:57) — the agent's order refused with `StaleBaseline`, the owner's kill switch, the post-kill refusal, live on the fork.*

| Landing (pre-wallet) | Connect | Armed (honest degraded state) |
|---|---|---|
| ![Landing](docs/screenshots/landing.png) | ![Connect](docs/screenshots/connect.png) | ![Armed](docs/screenshots/armed.png) |

The armed page above renders the honest state of a stream that is not connected — placeholders stay placeholders. We don't fake freshness.

## Proven where?

On a **labelled mainnet fork**: Phoenix Eternal, Hawkeye and Flight cloned from mainnet-beta into an agave 4.4.2 test validator (execution parity via `--clone-feature-set`), plus the production SOL-PERP market, the oracle surface and the collateral-transfer permission account. The fork lab lives in [`infra/fork/`](infra/fork/README.md) — provisioned genesis overrides, a controllable oracle pusher, and the gate runner that writes the evidence.

- Every screen in the demo carries the fork chip and its as-of slot.
- The pitch claims "**proven on a mainnet fork, mainnet-ready**" — never "on mainnet".
- The mainnet deploy is a **stated stretch** (G-2), not taken.

## Gate evidence

Machine-written evidence, committed to [`infra/fork/gates/evidence/`](infra/fork/gates/evidence/):

| Gate | Claim | Result |
|---|---|---|
| G-1 | `DelegateTrader` → `position_authority` = policy PDA | ✅ pass — [`g1.json`](infra/fork/gates/evidence/g1.json) |
| G-4 | Revoke in one transaction, no program cooperation | ✅ pass — [`g4.json`](infra/fork/gates/evidence/g4.json) |
| G-5 | Hawkeye margin vs venue model, same slot, ≤ 10 bp | ✅ pass — [`g5.json`](infra/fork/gates/evidence/g5.json) |
| G-6 | UnauthorizedAgent refused · allowlisted agent passes | ✅ pass — [`g6.json`](infra/fork/gates/evidence/g6.json) |
| G-2 / G-3 / G-7 | CPI fill landing · builder-fee tail · fork liveness both ways | ⚠️ documented fork-state wall (WALL-6) — [`g2.json`](infra/fork/gates/evidence/g2.json) · [`g3.json`](infra/fork/gates/evidence/g3.json) · [`g7.json`](infra/fork/gates/evidence/g7.json) |

The three walls are diagnosed and ledgered — **shown, not hidden**. A pitch that claims green gates it doesn't have fails the same honesty bar this product enforces.

## Test suite

| Suite | Count | Runner | What it proves |
|---|---|---|---|
| Program | 66 pass / 0 fail | LiteSVM + real Phoenix binaries (`npm test`) | Every S-invariant, each with its negative test |
| Backend | 177 pass / 0 fail | `npm run test:be` | Ingest identity, read models, tx APIs, SSE resume, alerts |
| Frontend | 146 pass / 0 fail | Playwright (`npm run test:fe`) | Routes, tokens, a11y, journey — including `demo_1…demo_10`, the ten numbered judge-path assertions |

The judge path **is** a test script: `tests/fe/09-demo.spec.ts` pins the demo invariants (landing pre-wallet, mandate assembly, refusal surfacing, stream-kill → Last-Event-ID resume) as tests before they are demo steps.

## Quickstart

```bash
git clone https://github.com/RECTOR-LABS/belay && cd belay
npm install
npm test              # program suite (LiteSVM, 66)
npm run test:be       # backend suite (177)
npm run test:fe       # frontend suite (Playwright, 146)
```

The fork lab (validator boot, oracle pusher, gate runner) is documented in [`infra/fork/README.md`](infra/fork/README.md) — it clones production Phoenix state into a local agave 4.4.2 validator and needs a mainnet RPC URL in `FORK_MAINNET_RPC_URL`. Runtime configuration is environment-only; [`.env.example`](.env.example) lists the names, no secret material is in-repo.

## Repository layout

| Path | Contents |
|---|---|
| `program/` | Anchor enforcement program, `TEST-COUNTS.md` lockstep |
| `services/`, `db/`, `daemon/` | Backend plane: adapters, ingest, read model, tx APIs, SSE, alerts, keeper |
| `app/`, `components/`, `lib/`, `hooks/` | Next.js instrument UI |
| `infra/fork/` | Fork lab: validator, pusher control, gate runners, evidence |
| `tests/` | `tests/guardian/` (program) · `tests/be/` (backend) · `tests/fe/` (Playwright) |
| `docs/` | The documents of record: `DESIGN-ADR.md`, `DESIGN.md`, `PRD.md`, `PROGRAM-SPEC.md`, `SPEC-BE.md`, `SPEC-FE.md`, `SPEC-UIUX.md` |

## Limitations (stated, not discovered)

- The rope stops new risk; open positions can keep losing past the limit. Auto-close (reduce-only, default off) narrows this; gaps and halts can land beyond the limit either way.
- A policy armed today refuses risk-increasing orders until the first UTC-midnight baseline promotion; de-risk paths work immediately.
- Phoenix-only in this slice. Jupiter has no delegation to bind; other venues are roadmap.
- The demo is a labelled mainnet fork, lab-run; mainnet deploy is a stretch trigger, not taken.
- The program is beta and unaudited. What Phoenix itself accepts under a stale oracle feed is unverified; belay's own refusals and exits through it are the verified surface.

## Roadmap

| Phase | Item | Status |
|---|---|---|
| Stretch | Mainnet deploy of the guardian program (G-2) | stated, not taken |
| Roadmap | Jupiter perps delegation binding | awareness, no delegation surface yet |
| Roadmap | Pacifica / GM Trade — multi-venue enforcement | roadmap only — never listed as live |
| Recorded | Second RPC provider behind retry/failover; webhook gap reconciliation | expansion, recorded in [DESIGN-ADR](docs/DESIGN-ADR.md) |

## FAQ

**Why a CPI and not an off-grid pre-check?** Off-grid checks are advisory — the venue never sees them. A CPI refusal is on-chain, typed, evented, and ordered before the venue's own risk engine; it binds whoever signs through the guardian.

**Can the agent drain the account?** No. The delegated seat only trades. Withdrawals fail with Phoenix's own authority check — collateral movement isn't part of the seat.

**What stops belay from being the rug?** Custody never moves. The mandate binds the program, not the operator; the kill switch and permissionless reduce-only surface work without our keeper; the program is upgrade-authority-pinned and its id is displayed on every screen.

**Why is the demo a fork?** Phoenix's production programs, cloned — real state, real CPI, no mainnet gamble on the demo's critical path, labelled everywhere. A localnet mock would prove less; an unlabelled fork would be an honesty violation.

## License

None — all rights reserved, per the approval-gate resolution (2026-12-05). Adopted open-source components and their licenses are recorded in [`docs/DESIGN-ADR.md`](docs/DESIGN-ADR.md) (ADR-12).
