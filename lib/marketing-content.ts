// lib/marketing-content.ts — the landing copy, copied verbatim from
// README.md at the shipped commit (numbers unchanged; the README's ✅/⚠️ gate
// glyphs are replaced by the typed `state` field — no emoji anywhere on the
// site). `**`, backtick and [label](href) markers are kept for InlineText;
// relative README hrefs are rewritten to absolute repo URLs.
import { GITHUB_REPO_URL } from "./site.ts";

export const HERO: { headline: string; quote: string; quoteSource: string } = {
  headline: "One transaction delegates. Every order after that walks the rope — leverage, market allowlist, daily loss.",
  quote:
    "give my agent a key that cannot blow the account, without handing over custody, and keep a kill switch that works when my server does not.",
  quoteSource: "docs/DESIGN.md §1 — the target user, in their own words",
};

export const THIRTY_SECOND: ReadonlyArray<{ label: string; text: string }> = [
  {
    label: "The problem",
    text: "delegated trading on Phoenix is all-or-nothing. Hand a trading bot, a script, or an AI agent `position_authority` and nothing on-chain stops a bad config from sizing 20×, trading unapproved markets, or bleeding the account one bad loop at a time.",
  },
  {
    label: "The belay answer",
    text: "a policy program takes the delegation seat. The owner's rope — leverage cap, allowlist, daily loss, slippage — is enforced by CPI, pre-sign, with typed on-chain refusals.",
  },
  {
    label: "The guarantee",
    text: "with the rope armed, a delegated agent cannot add risk past the leverage cap, outside the market allowlist, once the daily-loss limit is hit, or on a stale oracle — and the owner can end all new risk with one signature.",
  },
  {
    label: "The proof",
    text: "66 program tests against real Phoenix binaries, 177 backend, 146 frontend; 4 of 7 gate artifacts green with machine-written evidence in this tree; the demo runs on a labelled mainnet fork of Phoenix's production programs.",
  },
  {
    label: "The honesty rule",
    text: "every displayed number carries its as-of and a fork chip. We never claim mainnet while running the fork. Beta, unaudited.",
  },
];

export const GUARDIAN_MODEL: ReadonlyArray<{ property: string; how: string }> = [
  {
    property: "Delegation",
    how: "Owner signs one `DelegateTrader` tx → policy PDA becomes `position_authority` on the owner's existing Phoenix trader account",
  },
  {
    property: "The rope",
    how: "Max leverage · market allowlist · daily-loss limit (\"stops adding risk after $X lost today\") · exposure caps · slippage band",
  },
  {
    property: "Enforcement",
    how: "Guardian CPI checks the rope, then forwards to Phoenix — typed `Refusal` with the check index on every bound",
  },
  {
    property: "Tripwire",
    how: "Oracle staleness/divergence flips the policy to reduce-only automatically, on-chain, at order time",
  },
  {
    property: "Kill switch",
    how: "Owner-only, one signature; permissionless `reduce_only_close` / `cancel_all` / condition-gated `trip` work without our keeper",
  },
  {
    property: "Custody",
    how: "None. The owner's wallet keeps full control; the seat only trades",
  },
];

export const LADDER: {
  intro: string;
  rows: ReadonlyArray<{ n: number; check: string; refusal: string }>;
  rule: string;
} = {
  intro: `Every risk-increasing \`order\` walks the same fixed ladder; the **first failure is the typed outcome**, with the check index recorded in the refusal event ([PROGRAM-SPEC §3.9](${GITHUB_REPO_URL}/blob/main/docs/PROGRAM-SPEC.md)):`,
  rows: [
    {
      n: 1,
      check: "Signer ∈ {owner} ∪ allowlisted agents (S-1)",
      refusal: "`UnauthorizedAgent`",
    },
    {
      n: 2,
      check: "`trip_state`: `killed` refuses risk-increasing for everyone (owner reduce-only/cancel pass); `reduce_only` refuses risk-increasing (S-2)",
      refusal: "`VenueTripwire` / kill refusal",
    },
    {
      n: 3,
      check: "`position_authority` == policy PDA (S-5)",
      refusal: "`NotDelegated`",
    },
    {
      n: 4,
      check: "Baseline valid: newest pre-midnight snapshot ≤ 60 min — risk-increasing only (S-11)",
      refusal: "`StaleBaseline`",
    },
    {
      n: 5,
      check: "On-chain tripwire: oracle slot age and divergence vs the mark, read at order time — breach flips `trip_state → reduce_only`",
      refusal: "`VenueTripwire`",
    },
    {
      n: 6,
      check: "Daily loss `D = B − E_now` under limit, equity via `hawkeye::ViewMargin` — risk-increasing only (ADR-5)",
      refusal: "`DailyLossLimit`",
    },
    {
      n: 7,
      check: "Market allowlist · exposure headroom · post-fill leverage cap",
      refusal: "`MarketNotAllowed` / `ExposureCapExceeded` / `LeverageCapExceeded`",
    },
    {
      n: 8,
      check: "Limit-price band vs reference, or post-only (S-3)",
      refusal: "`SlippageBandExceeded`",
    },
  ],
  rule: "Refused orders write nothing. Reduce-only orders skip checks 4–6's refusal paths (they pass under `StaleBaseline` and `DailyLossLimit`) but never skip 1–3 — **the rope never blocks you from getting safer**.",
};

export const GATES: {
  rows: ReadonlyArray<{
    gate: string;
    claim: string;
    state: "pass" | "documented fork-state wall (WALL-6)";
    evidence: ReadonlyArray<string>;
  }>;
  footer: string;
} = {
  rows: [
    {
      gate: "G-1",
      claim: "`DelegateTrader` → `position_authority` = policy PDA",
      state: "pass",
      evidence: ["g1.json"],
    },
    {
      gate: "G-4",
      claim: "Revoke in one transaction, no program cooperation",
      state: "pass",
      evidence: ["g4.json"],
    },
    {
      gate: "G-5",
      claim: "Hawkeye margin vs venue model, same slot, ≤ 10 bp",
      state: "pass",
      evidence: ["g5.json"],
    },
    {
      gate: "G-6",
      claim: "UnauthorizedAgent refused · allowlisted agent passes",
      state: "pass",
      evidence: ["g6.json"],
    },
    {
      gate: "G-2 / G-3 / G-7",
      claim: "CPI fill landing · builder-fee tail · fork liveness both ways",
      state: "documented fork-state wall (WALL-6)",
      evidence: ["g2.json", "g3.json", "g7.json"],
    },
  ],
  footer:
    "The three walls are diagnosed and ledgered — **shown, not hidden**. A pitch that claims green gates it doesn't have fails the same honesty bar this product enforces.",
};

export const TEST_SUITES: ReadonlyArray<{
  suite: string;
  count: string;
  runner: string;
  proves: string;
}> = [
  {
    suite: "Program",
    count: "66 pass / 0 fail",
    runner: "LiteSVM + real Phoenix binaries (`npm test`)",
    proves: "Every S-invariant, each with its negative test",
  },
  {
    suite: "Backend",
    count: "177 pass / 0 fail",
    runner: "`npm run test:be`",
    proves: "Ingest identity, read models, tx APIs, SSE resume, alerts",
  },
  {
    suite: "Frontend",
    count: "146 pass / 0 fail",
    runner: "Playwright (`npm run test:fe`)",
    proves: "Routes, tokens, a11y, journey — including `demo_1…demo_10`, the ten numbered judge-path assertions",
  },
];

export const TESTS_NOTE: string =
  "The judge path **is** a test script: `tests/fe/09-demo.spec.ts` pins the demo invariants (landing pre-wallet, mandate assembly, refusal surfacing, stream-kill → Last-Event-ID resume) as tests before they are demo steps.";

export const PROVENANCE: { intro: string; bullets: ReadonlyArray<string> } = {
  intro: `On a **labelled mainnet fork**: Phoenix Eternal, Hawkeye and Flight cloned from mainnet-beta into an agave 4.4.2 test validator (execution parity via \`--clone-feature-set\`), plus the production SOL-PERP market, the oracle surface and the collateral-transfer permission account. The fork lab lives in [\`infra/fork/\`](${GITHUB_REPO_URL}/blob/main/infra/fork/README.md) — provisioned genesis overrides, a controllable oracle pusher, and the gate runner that writes the evidence.`,
  bullets: [
    "Every screen in the demo carries the fork chip and its as-of slot.",
    "The pitch claims \"**proven on a mainnet fork, mainnet-ready**\" — never \"on mainnet\".",
    "The mainnet deploy is a **stated stretch** (G-2), not taken.",
  ],
};

export const QUICKSTART: ReadonlyArray<string> = [
  "git clone https://github.com/RECTOR-LABS/belay && cd belay",
  "npm install",
  "npm test              # program suite (LiteSVM, 66)",
  "npm run test:be       # backend suite (177)",
  "npm run test:fe       # frontend suite (Playwright, 146)",
];

export const LIMITATIONS: ReadonlyArray<string> = [
  "The rope stops new risk; open positions can keep losing past the limit. Auto-close (reduce-only, default off) narrows this; gaps and halts can land beyond the limit either way.",
  "A policy armed today refuses risk-increasing orders until the first UTC-midnight baseline promotion; de-risk paths work immediately.",
  "Phoenix-only in this slice. Jupiter has no delegation to bind; other venues are roadmap.",
  "The demo is a labelled mainnet fork, lab-run; mainnet deploy is a stretch trigger, not taken.",
  "The program is beta and unaudited. What Phoenix itself accepts under a stale oracle feed is unverified; belay's own refusals and exits through it are the verified surface.",
];

export const FAQ: ReadonlyArray<{ q: string; a: string }> = [
  {
    q: "Why a CPI and not an off-grid pre-check?",
    a: "Off-grid checks are advisory — the venue never sees them. A CPI refusal is on-chain, typed, evented, and ordered before the venue's own risk engine; it binds whoever signs through the guardian.",
  },
  {
    q: "Can the agent drain the account?",
    a: "No. The delegated seat only trades. Withdrawals fail with Phoenix's own authority check — collateral movement isn't part of the seat.",
  },
  {
    q: "What stops belay from being the rug?",
    a: "Custody never moves. The mandate binds the program, not the operator; the kill switch and permissionless reduce-only surface work without our keeper; the program is upgrade-authority-pinned and its id is displayed on every screen.",
  },
  {
    q: "Why is the demo a fork?",
    a: "Phoenix's production programs, cloned — real state, real CPI, no mainnet gamble on the demo's critical path, labelled everywhere. A localnet mock would prove less; an unlabelled fork would be an honesty violation.",
  },
];
