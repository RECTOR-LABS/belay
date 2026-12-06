# belay — About (DRAFT)

> **Draft for RECTOR plan-end approval — uncommitted.** The About body below is the 600–900-word submission text (DESIGN §14 headings). Strip this note and the `[RECTORY: …]` block before submission. Word count of the body: ~823 (measured). Gate statuses and test counts are pinned to branch heads `feat/belay-build` @ `7f70f43` and `feat/belay-build-fe` @ `80184dd` (2026-12-06) and must be re-verified after the funded gate re-run and the backend final review.

## Problem

People hand trading agents real keys. A bot, an AI agent, a copy-trading fan-out — all of them sign perps orders with someone's collateral, and on Phoenix today a delegated key can open 20× on any market the moment its prompt, its operator, or its config goes wrong. Phoenix's delegation primitive already fixes half the problem: a `position_authority` can trade but cannot withdraw collateral. The missing half is the mandate — no leverage cap, no market allowlist, no loss limit, no tripwire, no kill switch. The failure mode is quiet and repeated: one bad agent configuration bleeds an account order by order, and perps liquidation falls overwhelmingly on manual traders' side of the book, not on algorithms that break even. Anyone who cuts a new agent key asks the same question every time: how do I give this key a rope without handing over custody, and keep a stop button that works when my server does not?

## What it does

belay is the rope. The owner signs one transaction delegating `position_authority` to belay's policy program, then arms a mandate: maximum leverage, allowed markets, "stops adding risk after $X lost today", a venue tripwire, a kill switch. From then on every order an allowlisted agent signs crosses the program first. In-rope orders fill through Phoenix — two signatures on one landed transaction, the agent's and the program's. Out-of-rope orders are refused on-chain with a typed reason (`LeverageCapExceeded`, `MarketNotAllowed`, `ExposureCapExceeded`) that lands in the owner's activity log as product data, not as an error. One transaction revokes; the owner's wallet never gave up anything — deposits, withdrawals and direct trading stayed with it the whole time.

## How it works

The program holds the delegated seat and does the enforcement where it can be trusted: inside the transaction, before the CPI. Each order passes the rope checks, then the program CPIs into Phoenix through `phoenix-rise` typed contexts and verifies the margin-engine return data against Hawkeye's program id at the ABI boundary. Flight builder codes accrue the builder fee to the policy program. The tripwire reads oracle staleness and divergence at order time and flips the policy to reduce-only — no new risk while the venue's feed looks wrong; closing and cancelling stay available. Auto-close is a permissionless reduce-only market close, off by default. A backend plane records every event into an append-only ledger, streams it over SSE, and fans out typed alerts; a daemon keeps snapshots fresh and drives the trip-close episode with crash-safe confirmation. The UI renders the contract verbatim: refusals with reasons, agreement checks shown as two numbers or the literal word "disagrees", modelled values chipped `Modelled`, every number with its as-of, fork data labelled as fork.

## Why Solana

Because enforcement has to live in the signature path. A venue API key can be scoped, but its scope is the venue's; an off-chain monitor can only shout after the order lands. On Solana the delegation primitive is an on-chain account field, and a program in the CPI path is a real, composable constraint: the owner delegates once, the rope applies to any allowlisted signer, and revocation is one transaction that no agent can block. Phoenix's two-seat account model — full-control `authority` versus trade-only `position_authority` — is exactly the custody boundary belay needs, and belay adds the half Phoenix left open: the mandate. The program is open source, and its test suite runs against real Phoenix binaries under LiteSVM, so the CPI path in the tests is the CPI path in the demo.

## What is live / what is not

Live and tested: the enforcement core — 66/66 program tests on LiteSVM covering every instruction's refusal and abort arms; the backend plane — ledger, order APIs, SSE, alerts, daemon keeper, 107/107 tests; the instrument UI — twelve routes, 146/146 Playwright tests including an accessibility suite, a production CSP and demo invariants enforced as tests. The demo runs on a labelled mainnet fork of Phoenix's production programs: the delegation, revoke and agreement gates are green; the refusal, tripwire and fill gates re-run on 2026-12-07 and their evidence ships as committed JSON. Not live: a mainnet deployment (a stretch trigger, deliberately not on the demo's critical path), post-only order kinds (the venue's delegation surface does not expose them yet — refused with a typed error), Jupiter, Pacifica and GM Trade (no binding delegation to attach to), and an audit. The rope stops new risk; an open position can still lose past the limit, and the UI says so in those words.

## Risk

The program is beta and unaudited, and belay binds whoever signs through the guardian — not the owner's wallet, and we never claim otherwise. Single keeper, single region for the slice, with the durability story recorded rather than improvised. The one honest unknown we cannot close from our side: what Phoenix itself accepts under a stale oracle feed is not verifiable by us — our own typed tripwire refusals and our own exits through belay are.

---

[RECTORY: judgment calls to confirm before this ships]
1. Moat emphasis: I led "Why Solana" with enforcement-in-the-signature-path and closed with open-source + real-binary tests, per the judge-sim lens (Phoenix PULL 9 / SOL 9; the unoccupied non-custodial agent-mandate lane). I did NOT name competitors (tilt, gapguard) in the About — naming them reads as defensive; PRD §3 carries the comparison. Confirm the no-name call.
2. "One bad agent config bleeds an account order by order" is my sharpest problem framing; I kept the AFT statistic out of the body (the 96% front-end liquidation-share number is about manual traders, not agents — citing it invites the "agents are niche" gate). Confirm the cut.
3. Gate honesty: the body states 3 green / 4 re-running with a date. If the funded re-run goes green before submission, upgrade to 7/7 and delete the sentence about diagnoses; do not soften to "most gates green".
4. I kept "66/66 · 107/107 · 146/146" in "What is live" but dropped per-suite breakdowns (a11y/CSP named in prose instead). If you want raw numbers for the "verify it yourself" path, the README carries them.
5. "open source" appears once, in "Why Solana" — but the repo's license ruling is none/all-rights-reserved. Either drop the word from the About or reopen the license ruling; as written the About overclaims relative to the README.
