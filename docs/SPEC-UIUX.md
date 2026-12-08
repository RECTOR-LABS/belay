# belay — UI/UX Specification (SPEC-UIUX)

**Status:** design of record pending RECTOR approval; no implementation authorized by this document alone
**Version:** 1.0 · **Date:** 2026-12-05 · **Track:** Solana "Perps and Prediction Markets" hackathon, main track
**Design of record:** `docs/DESIGN.md` (evidence date 2026-12-05) · **Normative sources:** `docs-contract.md` §7B; OSS design references + design extractions (archived privately); the internal judge simulation §6.B (all verified 2026-12-05, primary sources archived privately)
**Companion docs:** DESIGN · PRD · SPEC-BE · SPEC-FE · DESIGN-ADR

**Scope line.** This document owns design language, the anti-slop rules, brand assets, information architecture, user flows, the screen inventory, the honesty object, attribution and disclaimers, accessibility and the copy deck. `SPEC-FE.md` owns implementation (routes reproduced from §2 exactly, components, state machine, data fetch); `SPEC-BE.md` owns every endpoint and every enum's values — this document references those enums by name and never invents a value. The Option-2 UX journey shown to RECTOR on 2026-12-05 (handoff `-c`, "Option 2 UX flow as shown") is design input with feedback pending: journey shape, the Before-you-arm and Armed wireframes, the three owner controls and alerts deep-linking are proposals adopted as the working default, marked where they appear.

> **Mandatory judge path (frozen at the internal judge simulation, 2026-12-05).** 0:00–0:20 the Phoenix rule on screen: a position authority "cannot withdraw collateral from Phoenix". 0:20–0:50 the trader's wallet signs one transaction, `DelegateTrader`, setting the policy program's PDA as `position_authority`; the mandate reads 5× maximum leverage, one market, 2% daily loss, reduce-only trip, kill switch. 0:50–1:30 the agent asks for 10× — refused on-chain, program log shown, refusal recorded; asks for 3× — filled through Flight, two signatures. 1:30–2:10 the agent attempts a withdrawal — Phoenix rejects it (authority-only instruction); the owner flips the kill switch and the agent is refused; stated plainly that the owner's own wallet keeps full control. 2:10–2:40 agreement check: the policy's Hawkeye margin read equals the Phoenix API's margin for that account. 2:40–3:00 limits: Phoenix only; binds whoever signs through the guardian, not the owner's wallet; program beta, unaudited; test counts.

The blockquote is the frozen scope lock, byte-identical across all six documents. Every screen serves it or an explicitly classified production-hardening item; no screen widens or re-words it.

## 1. Design principles

1. **The object is an instrument, not a dashboard.** A judge patterns thirty seconds against "paste a wallet, see your liquidation price" — 33 of 116 field builds are that dashboard (the competitive cluster scan §4–§5, read 2026-12-05). The first screen shows the seats, not a number: the Phoenix rule quoted, the owner's wallet on one side, belay's PDA holding `position_authority` on the other, one rope sentence — before any liquidation-price widget could appear (PRD §3.3). One rope, one live screen, refusals as first-class rows; no market list, order book or chart grid anywhere.
2. **One number, one action, per decision.** Each screen answers one question and offers one primary action: what can my agent do (setup), what am I agreeing to (Before you arm), is the rope holding (Armed), what did it refuse and why (Activity). Everything else folds.
3. **Honesty is a layout constraint, not a footnote.** Live and modelled numbers never share a style; venue-reported and computed values carry source chips; every number carries its as-of; the limit reads "stops adding risk after $X lost today", never "lose at most $X" (S-10). Refusals get the same typographic care as fills.
4. **Durable feels calm.** Status always visible (stream health, as-of, fork label); reloads restore the same screen; stale data is labelled, never cached as live; layout never shifts when numbers update (tabular numerals in reserved boxes).
5. **Plain language first, protocol detail one fold away.** Any concept's first statement reads aloud without translation; typed codes, program ids and log excerpts sit behind a single "Details" disclosure — reachable, never removed, never the headline.

## 1a. Design language and signature moment

**Register: "the belay device" — a dark-default climbing instrument.** Near-black surface stack, hairline borders, one rope-orange non-financial accent, monospace numerals that never jitter, sharp 2–6 px radii, dense and calm, no glow. The metaphor is exact: the rope has a length (daily loss limit) and a width (leverage cap, allowed markets); the owner holds the other end. Cross-track register differentiation: distinct from claimflow's light editorial journal, stocksense's consumer light, tracewhy's evidence document and lpverdict's pure-black terminal.

**Typography.** The `tabular-nums` law: every number renders in the mono face with tabular numerals, right-aligned, labels left, formatted by exactly one formatter pair (`formatUsd`, `formatPrice`). Headings use the grotesk; UI text shares the mono face. Inter as identity is banned (anti-slop 3).

**Tokens.** A semantic OKLCH spine declared once in `:root`/`.dark`, exposed via Tailwind v4 `@theme inline`; utilities map 1:1 to tokens, raw colour utilities banned (anti-slop 5). Status is enum-valued: each SPEC-BE §6 enum value maps to one visual grammar (§6); chart slots are fixed to concepts (`chart-price`, `chart-liquidation`, `chart-limit-band`, `chart-baseline`, `chart-pnl-positive/negative`). Tables in §10.

**Motion.** One easing `cubic-bezier(0.2, 0, 0, 1)`; two durations only — 150 ms (hover, focus, toggles) and 300 ms (panels, sheets, state changes); transform and opacity only; `transition: all` banned; every animation declares a `prefers-reduced-motion` fallback rendering the final state instantly (anti-slop 7).

**State matrix.** Every surface is designed in six states — no placeholder screens:

| State | Visual grammar | Surfaces |
|---|---|---|
| Loading | Skeletons reserve exact boxes (rope strip, meters, position row, log rows each have a fixed skeleton shape); one loading pulse max | All routes |
| Populated | Normal render; numbers right, labels left, as-of adjacent | All routes |
| Empty (honest) | States what is true: "No refusals. Every order signed through the guardian passed the rope." | Activity, positions |
| Typed failure | One `StatusLine` per region, `role="alert"`, plain words + typed code in "Details"; a refusal is also a log row, never only a toast | All routes |
| Uncertainty | Modelled values carry the `Modelled` chip + assumption line; a margin disagreement renders the literal word "disagrees" with both values — never a guess (FR-12) | Armed, Before you arm |
| Expired | As-of dims, row gains a `stale` tag with refresh affordance; stale data never re-styles as live | Armed, Activity |

**Signature moment — "Before you arm."** The last setup step is the thesis rendered once: the mandate assembles as one plain-English paragraph over the account's **actual** numbers, then the what-if ladder draws beneath it. Beats: (1) the three rope lines resolve in sequence — leverage cap, allowed markets, "stops adding risk after $X lost today" — staggered 80 ms; (2) the what-if ladder draws entry → mark → the limit's price level → the venue-reported liquidation price, each with as-of and the `Modelled` chip; (3) the `Arm Guardian` CTA stays inert until every line resolves, then reads "1 transaction · 1 signature". It survives interruption: the completed card is static, present without motion under `prefers-reduced-motion`, and a reload lands on the same state. It never substitutes for data: computed from actual positions by the SPEC-BE §5 domain model, labelled modelled — no illustrative numbers (S-10).

**References and license.** shadcn/ui `new-york-v4` + shadcn-admin shell (MIT — shell, data-table kit, error pages); Percolator Launch (Apache-2.0 — token discipline, `StatusLine`/`UserMessage` notice model re-expressed); Harness (Apache-2.0 — `streamHealth` model, persisted-store patterns as logic); dYdX v4-web (AGPL — reference only, no code); GMX (BSL — reference only); Tremor Raw (Apache-2.0 — accents); lightweight-charts 5.3.0 (Apache-2.0) if a chart renders. Per `06-oss-design-references.md` (read 2026-12-05); license discipline is DESIGN-ADR's.

## 1b. Brand assets (normative)

**Production domain: `belay.rectorspace.com`** (Vercel Pro custom domain; DR-2). Canonical links, og-images and badges reference this domain. **Direction.** A **belay-device glyph**: the rope passing through two shaped slot openings, geometric grid, legible at 16 px; monochrome `currentColor`-ready SVG, rope-orange tinting the rope stroke only. **Wordmark:** "belay" lowercase in the mono face, tight tracking, no gradient, no shadow — engraved hardware, not a startup logo. The mark never sits in a rounded app tile (anti-slop 13 carried into the brand).

**Deliverables** (under `public/brand/`, built before demo recording — brand assets are demo-blocking, DR-3): (1) primary SVG — mark, wordmark, lockup, light and dark; (2) monogram favicon in the slot motif; (3) favicon set — SVG, `favicon.ico` 16/32 px, `apple-touch-icon` 180 px, maskable PWA 192/512; (4) og-image 1200×630 on the Before-you-arm motif with the production URL; (5) README badge (lockup + "proven on a mainnet fork" line).

**Usage rules.** Monochrome-first; colour enters only through token values — no hardcoded hex; the mark is never recoloured green/red (reserved for PnL and side, §10); the fork chip never carries the mark; light and dark variants ship together; the og-image is dark-default.

## 1c. Anti-slop rules `[NORMATIVE]`

The 14 rules from `06-oss-design-references.md` (read 2026-12-05) are binding. A build failing any check is not demo-eligible.

| # | Rule (normative) | Checked by |
|---|---|---|
| 1 | No gradients, glows, glass: zero `linear-gradient` on buttons/backgrounds, zero colour-bearing `box-shadow`, zero `backdrop-filter` on panels; neutral shadow scale only | Stylelint ban-list + grep CI gate |
| 2 | No uniform card grids: no 3–4 equal KPI cards, no 2×2 tiles; stats render as one asymmetric strip (`RopeStrip` is a single component) | Library rule (no KPI-grid primitive) + design review |
| 3 | No default Inter: mono face for UI text and numerals, grotesk for headings (§10); `tabular-nums` on every numeric cell | `next/font` declaration audit + stylelint font-token rule |
| 4 | One radius intent, one shadow scale: radii only from {2, 3, 4, 6} px tokens; ≤ 4 named neutral shadows; no literal radius/shadow in components | Stylelint token-only rule; no arbitrary `rounded-[…]` |
| 5 | Palette not a framework or brand default: not shadcn slate, Solana purple/green, GMX navy, dYdX purple, Jupiter lime, Harness pink; one non-financial accent; green/red reserved for PnL and side; ≥ 4 surface steps, ≥ 3 text steps, risk low/medium/high | Grep gate: no raw colour utilities or hex outside `tokens.css` + accent review |
| 6 | Density grid: spacing on the rem scale only; fixed heights for header, status line, table header, inputs as tokens | Stylelint spacing-token rule (arbitrary values banned) |
| 7 | Motion rules: 150/300 ms only, one easing, transform/opacity only, `transition: all` banned, one loading pulse max, everything behind `prefers-reduced-motion` | Stylelint transition rule + Playwright reduced-motion snapshot per surface |
| 8 | One line-icon set (Lucide), no emoji anywhere in product UI, including rendered logs | Import allowlist lint + CI scan for emoji code points in user-facing strings |
| 9 | Visible focus everywhere: no `outline: none` without a replacement ring; focus-visible on every interactive element | Stylelint rule + axe focus audit + keyboard walkthrough test |
| 10 | Plain language in the first ticket: no time-in-force, post-only, oracle-limit, price-offset vocabulary at first view; advanced bounds behind one collapsible; every term links its explainer | Copy audit against §11 + Playwright first-paint text assertion |
| 11 | No modal wall or empty first paint: the landing renders the live instrument with demo Guardian data before any wallet is connected; no blocking modal | Playwright first-paint test with no wallet installed |
| 12 | Errors are words, details folded: one notice per region (`StatusLine`/`UserMessage` model), `role` + `aria-live` correct, typed codes behind "Details" | Component contract test (SPEC-FE) + axe live-region audit |
| 13 | No marketing patterns inside the product: no centred hero, feature cards or marquee on instrument routes; the marketing register exists only on `/` | Route review checklist + snapshot diff |
| 14 | One signature moment: "Before you arm" (§1a); memorable, serves the thesis, never decoration elsewhere | Design review; storyboard pins it at 0:20–0:50 |

## 2. Information architecture

**One mental model — the rope.** No dashboard hierarchy: a linear arming journey (setup → Before you arm → Armed), one live surface (Armed) whose activity log carries everything that happened, one evidence surface (Replay). Mobile-first: every screen is a single column; desktop adds only a wider column (720 px reading screens, full-width strip for Armed) — no sidebar. A persistent top bar carries the wordmark, the status line (stream health, as-of, fork chip, beta chip) and the wallet control.

**Route tree — `SPEC-FE.md` reproduces this table exactly; no other routes.**

| # | Route | Screen | Access | URL state |
|---|---|---|---|---|
| 1 | `/` | Landing — the live instrument | Public, no wallet | `?demo=1` forces the demo Guardian |
| 2 | `/connect` | Connect-or-paste | Public | `?mode=connect\|paste` |
| 3 | `/account/new` | Phoenix trader-account creation | Connected wallet, no trader account | — |
| 4 | `/setup/rope` | Setup step 1 — leverage cap + market allowlist | Wallet with trader account | `?step=1` |
| 5 | `/setup/limits` | Setup step 2 — daily loss, auto-close toggle, slippage cap, agent keys | Same | `?step=2` |
| 6 | `/setup/confirm` | **Before you arm** (signature moment) | Same | `?step=3` |
| 7 | `/armed` | Armed — the one live screen | Delegated account | `?event=<id>` highlights an event (canonical; §11 aligned) |
| 8 | `/activity` | Activity log — refusals first-class | Owner | `?filter=refusals\|fills\|policy` |
| 9 | `/activity/[id]` | Event detail — typed reason, program log, signature | Owner | — |
| 10 | `/agents` | Agent allowlist — add / revoke | Owner | — |
| 11 | `/replay` | Replay — recorded demo run (non-demo-only, fork-labelled) | Public | `?run=<id>&beat=<n>` |
| 12 | `/404`, `/500` | Error pages (shadcn-admin set, re-skinned) | Public | — |

```mermaid
flowchart LR
  L[/] --> C[/connect] ; C --> AN[/account/new] ; C --> S1
  AN --> S1[/setup/rope] --> S2[/setup/limits] --> S3[/setup/confirm] --> AR[/armed]
  AR --> AC[/activity] --> AD[/activity/id] ; AR --> AG[/agents]
  L --> RP[/replay]
```

## 3. User flows

**A. Judge/demo path (pre-registered, frozen).** The blockquote at the top is the flow; its screen rendering is the storyboard in §9. It runs entirely on the labelled mainnet fork; every number carries the fork chip and its as-of slot (G-7).

```mermaid
flowchart TD
  A[Landing: instrument + Phoenix rule] --> B[Connect wallet] --> C{Trader account?}
  C -- no --> D[Create account] --> E
  C -- yes --> E[Setup rope] --> F[Setup limits] --> G[Before you arm] --> H[Sign DelegateTrader]
  H --> I[Armed: one live screen]
  I --> J[Agent 10x: typed refusal row] --> K[Agent 3x: fill receipt]
  K --> L[Withdrawal attempt: Phoenix rejects] --> M[Kill switch: agent refused, owner free]
  M --> N[Agreement check] --> O[Status: limits, beta, fork label]
```

**B. Own-wallet path (own input).** Paste an address on `/connect?mode=paste` for a **read-only preview**: belay looks up the Phoenix trader account and renders what arming would look like — current authority, positions, a sample rope card from actual positions with the `Modelled` chip and the banner "Preview only — read-only. Nothing is delegated and nothing is signed." The object is the instrument one signature away, never a liquidation dashboard (principle 1); no signature is requested in this flow. Inherits from the Option-2 journey (proposal, feedback pending); first cut under deadline pressure without touching the judge path.

**C. Replay.** `/replay` renders a recorded demo run beat by beat: on-screen state, program-log excerpt, signature, slot — the "verify it yourself" path DESIGN §14 commits to. Fork-labelled throughout; replay presents recorded evidence, never writes state, never re-simulates (live ≠ replay, §6).

**D. Non-demo-only (production path).** After approval and a mainnet deploy the same routes serve a real owner: fork chip absent, real signatures, alerts delivered to Discord/Telegram deep-linking `/activity/[id]?event=<id>`. In the slice, channel fan-out is re-tiered to Phase 1 (PRD hardening table) — the in-slice alert surface is the activity log and its deep-linkable rows; alert copy and deep-link format are fixed now (§11, deep link `/activity/[id]?event=<id>`) so Phase 1 changes nothing user-facing except delivery.

## 4. Screen inventory

| # | Screen | Purpose | Required content |
|---|---|---|---|
| 1 | Landing `/` | The instrument, public | Phoenix rule quote card (sourced); one live demo Guardian (fork chip); one rope sentence; status line; CTA "Open the demo"; beta-unaudited chip; geoblock notice (§7) |
| 2 | Connect `/connect` | Identity entry | Wallet connect; paste field with validation; "preview is read-only" line |
| 3 | Account `/account/new` | Trader-account creation | Current authority readout; what the transaction does; cost line; sign CTA |
| 4 | Setup rope `/setup/rope` | Leverage + markets | Max-leverage control with labelled marks; market allowlist (demo mandate: one market); running rope-preview sentence |
| 5 | Setup limits `/setup/limits` | Loss limit + agents | Daily-loss input with honest caption; auto-close toggle (default off) + slippage cap + gap caveat; agent key add (owner signature); StaleBaseline explainer link |
| 6 | Before you arm `/setup/confirm` | The signature moment | Zones in order: step marker "3 of 3"; the three rope lines; "It cannot withdraw. You can revoke in one transaction."; "Open positions can keep losing after the limit."; auto-close row + caption; what-if ladder from actual positions with `Modelled` chip and as-of; `Arm Guardian` CTA "1 transaction · 1 signature" |
| 7 | Armed `/armed` | The one live screen | Status line (armed · as-of slot · stream health · fork chip); agent + rope summary; rope meter (limit used today) and leverage meter; the honest line while auto-close is off: "Limit stops new risk. It does not close positions."; position row (market, side, leverage, entry, mark, venue liquidation, unrealised PnL); activity log (refusals first-class); three owner controls — Reduce-only · Kill switch · Revoke, each one tap + one signature |
| 8 | Activity `/activity` | The log | Event rows (SPEC-BE §6 kinds), refusals styled first-class with typed reason; filter chips; as-of per row |
| 9 | Event detail `/activity/[id]` | One event | Plain-word reason; program-log excerpt in "Details"; signature + slot; explorer link |
| 10 | Agents `/agents` | Allowlist | Keys with added-at and last-order; add and revoke (owner signatures); "Revoking takes effect at the next order" |
| 11 | Replay `/replay` | Recorded run | Beat list, beat content, fork label, run id |
| 12 | Errors `/404` `/500` | Failure surfaces | Plain words + one safe action; no stack traces |

## 5. Presenting the honesty object

**Plain-language legend** (reproduced on `/setup/confirm` and `/armed` behind a "What these words mean" disclosure):

| Term | Plain language on screen |
|---|---|
| Rope | The rules your agent trades under: leverage cap, allowed markets, daily loss limit |
| Daily loss limit | "Stops adding risk after $X lost today." It never closes positions by itself |
| Auto-close at limit | When ON, a reduce-only market close may fire at the limit on-chain — gaps and halts can land beyond the limit |
| Day baseline | The last on-chain equity snapshot taken before UTC midnight — what "lost today" is measured from |
| StaleBaseline | The baseline is too old to measure today's loss, so new risk is refused; closing and cancelling still work; one signature refreshes it |
| Venue tripwire | The venue's price feed looks stale or diverged, so belay refuses new risk until it recovers |
| As-of | The exact slot or time a displayed number was true |
| Agent-scoped | The rope binds whoever signs through the guardian — never your wallet |

**Rules.** **Live ≠ modelled:** live numbers render in default text colour with as-of; modelled numbers carry the `Modelled` chip and assumption line (margin read source, reference slot) — the styles never mix in one value. **Venue-reported ≠ computed:** every margin/liquidation figure carries a source chip — `Venue` or `belay` — and beyond SPEC-BE's tolerance the UI renders the literal word **"disagrees"** with both values; it never averages or guesses (FR-12). **Limit ≠ loss cap:** open positions can keep losing; a real cap exists only through the explicit auto-close toggle with its gap caveat (S-10). **Armed ≠ executed:** after the Arm signature the screen shows `arming` until the delegation event lands, then `armed`; failure renders `failed` with reason and retry — a wallet signature is never displayed as done. **Binds the signer, never the wallet:** every screen naming the rope carries the agent-scoped line; Armed shows the wallet still holding `authority` — "your wallet keeps full control".

## 6. Critical distinctions

| Distinction | Never renders as | Always renders as |
|---|---|---|
| Live vs modelled | One blended number | Two visual grammars + `Modelled` chip + assumption line |
| Venue-reported vs computed | A margin figure of unclear origin | Source chips `Venue` / `belay`; "disagrees" beyond tolerance |
| Loss limit vs loss cap | "lose at most $X", "cannot lose more than" | "stops adding risk after $X lost today" + keeps-losing line |
| Auto-close on vs off | An implied guarantee | Toggle state + "gaps and halts can land beyond the limit" caption |
| Fork vs mainnet | Chain ambiguity | Persistent fork chip + fork-labelled as-of; "proven on a mainnet fork, mainnet-ready" phrasing only |
| Refusal vs error | A generic failure toast | A typed refusal row (SPEC-BE §6 reason enum) + program log in Details |
| Signature submitted vs landed | Success on signing | `arming → armed` (or `failed`) state with the signature |
| Stale-oracle exits | A claim about Phoenix's own behaviour | "belay refuses new risk; reduce-only, cancel and close stay available"; venue behaviour labelled unverified until the G-7 finding is recorded |

## 7. Attribution and disclaimer placement

| Element | Copy (exact) | Placement |
|---|---|---|
| Beta chip | `Beta · unaudited` | Top bar, every route; not dismissible |
| Beta statement | "belay is a beta program. It has not been audited. Use funds you can afford to lose." | Landing; `/setup/confirm` footer |
| Geoblock notice | "Phoenix blocks the US, Canada and the UK." (fact dated 2026-12-05, the hackathon rules recon; re-verified before submission day) | Landing footer; `/connect` |
| Fork chip | `Fork · mainnet-fork data` (amber) | Top bar + as-of stamps whenever fork routing is on (G-7) |
| Venue attribution | "Built on Phoenix by Ellipsis Labs. Rise SDK (MIT). Market data: Phoenix public API." | Global footer |
| Library attribution | "UI: shadcn/ui · Radix · Tailwind CSS. Charts: lightweight-charts." | Global footer |
| Program status | Program id · upgrade authority · last-deploy slot (S-7, FR-17) | Status line, Armed + Landing |
| What is live / not | "Proven on a mainnet fork. Mainnet deploy pending." | Landing, one line under the fork chip |

Text attribution only; no Phoenix/Ellipsis Labs mark implying endorsement; unmodified, never obscured.

## 8. Accessibility (WCAG 2.1 AA)

**Keyboard path.** Every flow completes by keyboard: the arming journey is a linear form path; Armed's three owner controls are reachable in one tab pass each, confirmable with Enter; the log is a list with roving focus row → detail. Focus always visible (anti-slop 9); skip-to-main ships from the shadcn-admin shell.

**Text alternatives.** Every meter renders its value as text ("$38 of $50 used today"); the what-if ladder is a table in the DOM (visually a ladder, semantically rows); status never rides on colour alone — each state carries enum text and an icon.

**Contrast and colour.** Text pairs ≥ 4.5:1 in the theme (§10 tokens carry measured ratios; an axe/contrast CI gate enforces); green/red never the sole carrier of meaning (side and PnL always have words: `long`, `short`, `+$`, `−$`).

**Motion and time.** `prefers-reduced-motion` renders final states instantly; nothing essential is hover-only (row actions are focus-reachable); anything the owner must not miss (refusals) is a persistent row, never a transient toast.

**Semantics.** Status line `role="status"` (`aria-live="polite"`), errors `role="alert"`; the arming sentence is `/setup/confirm`'s first content element; tables carry captions; mobile touch targets use the 48 px control height (§10).

## 9. Demo storyboard (≤ 3:00, preregistered — the UI side of DESIGN §15)

The frozen judge path is the spine; each beat's on-screen state is fixed before recording and asserted by the demo test suite. **Judge's first thirty seconds is a screen requirement:** at 0:00 the landing already shows the live instrument, the Phoenix rule, one rope sentence, the fork chip and exactly one obvious action — no modal, no empty panel, no wallet prompt (anti-slop 11).

| Clock | Beat (frozen) | On screen |
|---|---|---|
| 0:00–0:20 | The Phoenix rule | Landing: rule card, live demo Guardian (fork chip), rope sentence, status line |
| 0:20–0:50 | Owner signs `DelegateTrader` | Before you arm (signature moment) → wallet signature → `arming → armed`; mandate: 5× max leverage, one market, 2% daily loss, reduce-only trip, kill switch |
| 0:50–1:30 | 10× refused · 3× filled | Armed: refusal row (typed reason, log in Details) → fill row with receipt + Flight fee |
| 1:30–2:10 | Withdrawal · kill switch | Phoenix's rejection rendered as the venue's message; kill switch one tap + one signature; agent refused post-kill; "your wallet keeps full control" |
| 2:10–2:40 | Agreement check | Policy Hawkeye margin vs Phoenix API margin, source chips, as-of slots, agreement state |
| 2:40–3:00 | Limits, honestly | Status line: program id, upgrade authority, deploy slot, fork chip, beta chip, test counts; three honesty lines (Phoenix only · agent-scoped · unaudited) |

Fork-only bonus beat (kept as a test regardless): Pyth pusher stopped → tripwire banner + typed refusal; resumed → banner clears with as-of.

## 10. Design language reference tables

**Colour roles** (OKLCH recommended defaults; the accent hue is RECTOR's to swap — roles are fixed, §12). Green and red are reserved for PnL and side and appear nowhere else; the accent is non-financial and never marks good/bad.

| Role | Token | Recommended value (dark) | Use |
|---|---|---|---|
| Surface steps | `background` / `surface` / `surface-raised` / `overlay` | oklch(0.13 / 0.16 / 0.19 / 0.22, 0.005–0.008 chroma, 270° hue) | Page, panels, raised controls, sheets — ≥ 4 steps; hairline `border` oklch(0.24 0.01 270) |
| Text steps | `text` / `text-secondary` / `text-muted` / `text-faint` | oklch(0.93 / 0.72 / 0.58 / 0.45 chroma ≤ 0.005, 270°) | Primary (≥ 12:1), body (≥ 7:1), labels (≥ 4.5:1), disabled only |
| Accent (non-financial) | `accent` / `accent-ink` / `accent-subtle` | oklch(0.66 0.19 35) ≈ rope orange | CTAs, focus rings, links, rope-meter fill; `accent-ink` = ≥ 4.5:1 text on accent |
| PnL / side (reserved) | `positive` / `negative` | oklch(0.75 0.17 150) / oklch(0.65 0.21 25) | PnL, deltas, long/short words — nothing else |
| Risk | `risk-low` / `risk-medium` / `risk-high` | oklch(0.70 0.06 200) / oklch(0.78 0.14 85) / oklch(0.62 0.21 25) | Margin-health mapping of the SPEC-BE §6 enum; risk-medium amber doubles as fork/warning family |
| Chart slots | `chart-price` / `chart-liquidation` / `chart-limit-band` / `chart-baseline` / `chart-pnl-±` | text / risk-high dashed / accent band / text-muted dotted / positive, negative | Fixed to concepts, never series indices |

**Type scale.** Mono carries UI text **and** all numerals (recommended: JetBrains Mono, OFL); grotesk carries headings (recommended: Space Grotesk, OFL); `tabular-nums` mandatory on every numeric cell; numbers right, labels left; one formatter pair.

| Step | Size/line | Face | Use |
|---|---|---|---|
| Display | clamp(2rem, 5vw + 1rem, 3rem)/1.05, −0.02em | Grotesk | Landing headline only |
| H1 / H2 / H3 | 1.75 / 1.25 / 1 rem | Grotesk | Screen titles, section heads, card heads |
| Body | 0.875 rem/1.5 | Mono | All UI text |
| Numeric | 0.875 rem, tabular | Mono | Every number, cell, meter label |
| Label | 0.6875 rem/1.3, +0.08em uppercase | Mono | Field labels, chips, table headers |
| Micro | 0.625 rem | Mono | As-of stamps, footnotes |

**Radii, borders, shadows.** Radii tokens only: 2 px (chips, tags), 3 px (inputs, buttons), 4 px (cards), 6 px (sheets, dialogs) — a terminal, not rounded-lg SaaS (Percolator discipline, re-expressed). Borders 1 px hairline everywhere. Shadows: ≤ 4 named neutral steps (`shadow-xs/sm/md/lg`, black-alpha only, no colour halo).

**Spacing and control heights.** Rem-only grid: 0.125 / 0.25 / 0.5 / 0.75 / 1 / 1.5 / 2 / 3 rem; gutter 1.5 rem desktop, 1 rem mobile. Control heights 32 / 40 / 48 px — sm (chips, table header, status line), md (inputs, secondary buttons, table rows), lg (primary CTAs, mobile touch targets); top bar 48 px, log row 40 px.

**Motion.**

| Name | Spec | Where |
|---|---|---|
| `press` | 150 ms, scale 0.98→1 | Buttons, toggles |
| `fade-slide` | 300 ms, translateY(2px→0) + opacity | Panels, sheets, route transitions |
| `resolve` | 80 ms stagger, 300 ms per beat | Before-you-arm assembly (signature) |
| `pulse` | 1.2 s loop, opacity only | The single loading pulse |

One easing `cubic-bezier(0.2, 0, 0, 1)`; transform/opacity only; every animation declares its reduced-motion final state; the completed signature card renders fully formed with no motion.

## 11. Copy deck / microcopy standards

**Standards.** Plain words first, typed code in Details; every failure copy answers what failed → why it matters → one safe next action; closed enums rendered by name, never paraphrased; sentence case; no exclamation marks; no emoji; numbers from the one formatter pair. The honesty lines are **binding product copy** (S-10), never re-worded:

| Moment | Binding copy |
|---|---|
| Rope sentence | "Your agent may open up to {L}× on {markets} and stops adding risk after {$X} lost today." |
| Keeps-losing line | "Open positions can keep losing after the limit. The limit stops new risk; it does not close positions." |
| Auto-close caption | "Auto-close is off. Turn it on to allow a reduce-only market close at the limit — gaps and halts can land beyond the limit." |
| Agent-scoped line | "The rope binds whoever signs through the guardian. Your wallet keeps full control, and you can revoke in one transaction." |
| StaleBaseline banner | "Today's baseline is {n} minutes old, so new risk is refused. Closing and cancelling still work. Refresh the baseline (1 signature)." |
| Tripwire banner | "The venue's price feed looks stale or diverged. belay refuses new risk until it recovers. Reduce-only, cancel and close stay available." |
| Tripwire footnote | "What Phoenix itself accepts under a stale feed is not verified. Your exits through belay are." |
| Agreement "disagrees" | "belay's margin read disagrees with Phoenix's: {belay} vs {venue} at slot {s}. Showing both — no blended number." |
| Refusal row | "{plain words}. Reason: {typed enum}. Details." — e.g. "Refused: 10× exceeds the 5× cap. Reason: `LeverageCapExceeded`. Details." |
| Fill row | "Filled {size} {market} {side} at {price} · slot {s} · signature." |
| Kill switch confirm | "Stop the agent? It will be refused entirely. Your wallet is unaffected. (1 signature)" |
| Revoke confirm | "Remove the guardian? Your wallet becomes authority again; the agent key is dead for this account. (1 signature)" |
| Arming state | "Arming — signature submitted. Waiting for the delegation to land on-chain…" then "Armed at slot {s}." |
| Preview banner (flow B) | "Preview only — read-only. Nothing is delegated and nothing is signed." |
| Fork label | "Fork · mainnet-fork data" on every number's context while the fork serves the read path |

Alert format (Phase 1 delivery, fixed now): subject "belay — {plain words}", body the matching row line, deep link `/activity/[id]?event=<id>` (canonical scheme; the earlier `?highlight=1` pin is superseded — `?event=<id>` is what ships).

## 12. Open RECTOR decisions

**Resolved at the approval gate (RECTOR, 2026-12-05):** U-1…U-4 confirmed at their recommended defaults.

Carried decisions (PRD §12) with UI consequences; UI-specific ones below. None resolved silently.

| # | Decision | Options | Recommended default |
|---|---|---|---|
| U-1 | Accent hue + type pairing (identity) | Rope orange oklch(0.66 0.19 35) + JetBrains Mono / Space Grotesk (recommended) vs another non-financial accent | Rope orange; roles fixed regardless of hue |
| U-2 | Theme scope in the slice | Dark-default only (recommended) vs dark + light | Dark-only; the OKLCH spine stays theme-ready |
| U-3 | Stale-baseline presentation (depends on PRD §12 #1) | Fail-closed banner with refresh CTA (recommended) vs soft-limit label | Fail-closed copy per §11; if fail-open is chosen, the limit is labelled soft everywhere |
| U-4 | Paste-a-wallet preview (flow B) in-slice | Keep (recommended — judges try their own wallet read-only) vs cut to Phase 1 | Keep; first descope cut under deadline pressure |

## 13. Sources

| Source | Used for | Read date |
|---|---|---|
| `artifacts/docs-contract.md` §3.3, §4, §6, §7B, §8 | Skeleton, glossary, design base, S-10 copy rules | 2026-12-05 |
| OSS design references + design extractions (archived privately) | Design language, tokens, anti-slop rules, state patterns, licenses | 2026-12-05 |
| Internal judge simulation §6.B (archived privately) | Frozen judge path, loss conditions, storyboard spine | 2026-12-05 |
| House docs convention §8.2, §10 (archived privately) | Skeleton, reference-table convention | 2026-12-05 |
| `docs/DESIGN.md` §7–§9, §13, §15 | FR IDs, domain model, honesty copy, storyboard | 2026-12-05 |
| `docs/PRD.md` §3, §7, §12 | Pattern-match calibration, hardening tiers, open decisions | 2026-12-05 |
| Handoff `session-handoff-2026-12-05-c.md`, "Option 2 UX flow as shown" | Journey, wireframes, owner controls, alerts deep-linking (proposal input) | 2026-12-05 |

## 14. Unverified register `[UNVERIFIED]`

| # | Item | Why unverified | Resolution path |
|---|---|---|---|
| UV-1 | Measured contrast ratios for the recommended OKLCH tokens | Values are computed targets, not measured pairs | Automated axe/contrast CI gate at implementation; adjust lightness, never roles |
| UV-2 | shadcn `new-york-v4` inventory beyond the verified set (`button`, `chart`, `sidebar`) | 06 stack-fit note: registry naming beyond fetched JSON unverified | Confirm at scaffold time; fallback is the verified `new-york` style |
| UV-3 | Phoenix/Ellipsis Labs attribution preferences | No brand guide read; only MIT Rise SDK and public docs | Text-only attribution (§7) needs no mark; confirm before any logo use |
| UV-4 | Phone-viewport behaviour of the reference patterns | No candidate captured on a phone (06 evidence note); our mobile-first single column is a design decision, not an observed pattern | Playwright mobile snapshots during the build |
