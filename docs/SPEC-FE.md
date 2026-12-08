# belay — Frontend Specification (SPEC-FE)

**Status:** frontend specification, written 2026-12-05 for the Solana "Perps and Prediction Markets" hackathon (Solana Foundation main track, submissions close 2026-12-08 21:00 UTC). **Not approved for implementation.** **Version:** 1.0. **Design of record:** `docs/DESIGN.md` (evidence date 2026-12-05). **Companion docs:** DESIGN · PRD · SPEC-BE · SPEC-UIUX · DESIGN-ADR. Normative for client behaviour; the API contract it consumes is SPEC-BE §8 and is consumed verbatim — the frontend never calls or invents an endpoint SPEC-BE does not define. Authority order on conflicts: PRD > DESIGN-ADR > DESIGN > SPEC-BE > SPEC-FE > SPEC-UIUX.

**Scope line.** This document owns implementation: architecture, routes (reproduced from SPEC-UIUX §2 exactly), the UI state machine, data-fetch contracts, component contracts, loading/empty/failure states, domain-object and evidence rendering, accessibility, performance budgets, test strategy, demo build invariants and the production CSP. Design language, tokens and the copy deck live in SPEC-UIUX and are referenced, never re-stated. Every closed enum is SPEC-BE §6's, referenced by name, never synonyms.

**Normative sources + legend:** contract `docs-contract.md` §2, §4, §6, §7B; OSS design references (Stack fit, Durable-feeling UI, Perps component extraction), an external reconnecting-socket architecture study (re-implemented, never copied: AGPL-3.0 plus termination clause), client fan-out templates, house docs convention §8.4 — all verified 2026-12-05, primary sources archived privately. Anything not verified live is `[UNVERIFIED]` and listed in the register.

> **Mandatory judge path (frozen at the internal judge simulation, 2026-12-05).** 0:00–0:20 the Phoenix rule on screen: a position authority "cannot withdraw collateral from Phoenix". 0:20–0:50 the trader's wallet signs one transaction, `DelegateTrader`, setting the policy program's PDA as `position_authority`; the mandate reads 5× maximum leverage, one market, 2% daily loss, reduce-only trip, kill switch. 0:50–1:30 the agent asks for 10× — refused on-chain, program log shown, refusal recorded; asks for 3× — filled through Flight, two signatures. 1:30–2:10 the agent attempts a withdrawal — Phoenix rejects it (authority-only instruction); the owner flips the kill switch and the agent is refused; stated plainly that the owner's own wallet keeps full control. 2:10–2:40 agreement check: the policy's Hawkeye margin read equals the Phoenix API's margin for that account. 2:40–3:00 limits: Phoenix only; binds whoever signs through the guardian, not the owner's wallet; program beta, unaudited; test counts.

The blockquote is the frozen scope lock, byte-identical across all six documents. Every build invariant in §12 serves it or an explicitly classified production-hardening item.

## 1. Architecture

**Framework and runtime.** Next.js 16 App Router, TypeScript strict, deployed on Vercel Functions with Fluid compute in `iad1`; every streaming route sets `maxDuration` 800 s (SPEC-BE §1). **Secrets never reach the bundle:** RPC keys, keeper keys and database URLs are server-only (server components, route handlers, `serverEnv` module imported nowhere client-side); the browser holds only the wallet's own keypair via the wallet adapter. The client is **render-only**: any computation of domain numbers (margin, leverage, loss-today, what-if) is a defect — the client renders values parsed from the API, which computes them from SPEC-BE §5. If a number needs re-deriving, the API grows the field; the client never re-implements the domain math.

**Schema parsing at the boundary.** Every response body is parsed with the shared Zod schemas from the shared package (SPEC-BE §1/§8) in one `parseResponse<T>(schema, fetch)` helper — the only place `fetch` is called. A schema violation is a typed `BoundaryError`, rendered per §7, never surfaced as raw JSON or a partial render. The client trusts parsed data only; unparsed transport payloads (SSE raw lines) are unwrapped and parsed before they enter state.

**UI stack (pinned).** shadcn/ui `new-york-v4` over Radix primitives on Tailwind CSS v4 with the OKLCH `@theme inline` token spine from SPEC-UIUX §1a/§10; application shell from shadcn-admin (MIT); icons Lucide only; charts lightweight-charts 5.3.0 (Apache-2.0) if a chart renders; Tremor Raw accents (`BarList`, `Callout`) where SPEC-UIUX allows. `pnpm dlx shadcn@latest docs <component>` before pinning any component API. Motion conventions: one easing `cubic-bezier(0.2, 0, 0, 1)`, 150/300 ms only, `prefers-reduced-motion` fallback on every animation (SPEC-UIUX §10).

**Token strategy (binding).** Utilities map 1:1 to the semantic tokens declared once in `:root`/`.dark`; raw colour utilities and hex outside `tokens.css` are banned; radii from {2, 3, 4, 6} px tokens only; one formatter pair `formatUsd`/`formatPrice`; `tabular-nums` on every numeric cell, numbers right-aligned, labels left.

**Anti-slop floor (binding).** SPEC-UIUX §1c's 14 rules are enforced in CI (stylelint ban-lists, grep gates, Playwright snapshots, copy audit) as SPEC-UIUX specifies; a build failing any rule is not demo-eligible.

**Keyboard shortcuts and toasts.** Global keys: `g a` → `/armed`, `g c` → `/activity`, `g r` → `/agents`, `?` → shortcut sheet; nothing essential is shortcut-only. Transient toasts exist only for signature-submitted acknowledgements; refusals and failures are persistent rows and `StatusLine` notices, never toasts alone (SPEC-UIUX §1a state matrix, anti-slop 12).

**State principle.** Client state is a **reducer, not a cache**: one store per policy (`usePolicyStore`) holding `{parsed: StateSnapshot, events: Event[], stream: StreamHealth, selections}` — server truth mirrored through the SSE stream and refetches; the client holds no durable state across reloads (state only server-side, contract §6); reload restores the same route from the URL and refetches. Derived values (filters, highlighted event) come from URL state, not store state.

**Server/client component split.** Every route is a server component by default: it fetches initial data server-side (no client waterfall), parses at the boundary, and hands parsed props to leaf client components that own interactivity (meters, controls, log rows, the SSE hook). The SSE subscription lives in one client provider mounted on `/armed` and `/activity` only; no other route opens a stream.

## 2. Routes

Reproduced from SPEC-UIUX §2 exactly. **No other routes.**

| # | Route | Screen | Access | URL state |
|---|---|---|---|---|
| 1 | `/` | Landing — the live instrument | Public, no wallet | `?demo=1` forces the demo Guardian |
| 2 | `/connect` | Connect-or-paste | Public | `?mode=connect\|paste` |
| 3 | `/account/new` | Phoenix trader-account creation | Connected wallet, no trader account | — |
| 4 | `/setup/rope` | Setup step 1 — leverage cap + market allowlist | Wallet with trader account | `?step=1` |
| 5 | `/setup/limits` | Setup step 2 — daily loss, auto-close toggle, slippage cap, agent keys | Same | `?step=2` |
| 6 | `/setup/confirm` | **Before you arm** (signature moment) | Same | `?step=3` |
| 7 | `/armed` | Armed — the one live screen | Delegated account | `?event=<id>` highlights an event |
| 8 | `/activity` | Activity log — refusals first-class | Owner | `?filter=refusals\|fills\|policy` |
| 9 | `/activity/[id]` | Event detail — typed reason, program log, signature | Owner | — |
| 10 | `/agents` | Agent allowlist — add / revoke | Owner | — |
| 11 | `/replay` | Replay — recorded demo run (non-demo-only, fork-labelled) | Public | `?run=<id>&beat=<n>` |
| 12 | `/404`, `/500` | Error pages (shadcn-admin set, re-skinned) | Public | — |

Route guards are server-side (redirects, not client walls): `/setup/*` redirects to `/connect` without a wallet session; `/armed` redirects to `/setup/rope` when `delegate_state = wallet_authority`. Guards read the parsed `GET /api/state` response, never client-held flags.

## 3. State management / UI state machine

The UI is driven by **taxonomy state** (SPEC-BE §4/§6 enums) received over the wire, **never by timers**: no `setTimeout`-derived UI state, no client-side clock guesses "armed" or "stale" — `trip_state`, `delegate_state`, `freshness` and `outcome` arrive from the API and the stream, and the client renders them. Wall-clock rendering (as-of humanisation, "n minutes old") is presentation of a server-provided timestamp, not state derivation.

```
discovering → wallet_authority | arming   (parse GET /api/state; owner signs DelegateTrader)
arming       → armed | failed          (delegation event lands / receipt refused·unknown resolves failed)
armed        → reduce_only | killed    (trip_state = reduce_only via tripwire; killed via kill receipt)
reduce_only  → armed                   (tripwire clears on-chain — event received)
killed       → armed                   (owner re-arms — Owner-signed POST /api/policy action rearm)
armed        → revoked                 (owner revokes; delegate_state = wallet_authority)
```

```mermaid
stateDiagram-v2
  [*] --> discovering : parse GET /api/state
  discovering --> wallet_authority : delegate_state = wallet_authority
  discovering --> arming : owner signs DelegateTrader
  wallet_authority --> arming : owner signs DelegateTrader
  arming --> armed : delegation event lands (delegate_state = policy_pda)
  arming --> failed : receipt outcome = refused or unknown resolves failed
  armed --> reduce_only : trip_state = reduce_only (venue tripwire)
  reduce_only --> armed : tripwire clears on-chain (event received)
  armed --> killed : trip_state = killed (kill switch receipt)
  killed --> armed : owner re-arms (Owner-signed POST /api/policy action rearm)
  armed --> revoked : owner revokes (delegate_state = wallet_authority)
  failed --> arming : owner retries the signature
  revoked --> [*]
```

**Transport note on the delegation transitions [resolved — F-5].** Arm, revoke and re-arm have endpoints in SPEC-BE §8: `POST /api/delegate/build` (modes `delegate`/`revoke`) returns the unsigned `DelegateTrader` transaction the owner's wallet signs, and `POST /api/orders/submit` lands it; re-arm is the `rearm` action on `POST /api/policy` (Owner-signed). `BeforeYouArm.onArm` and the revoke/re-arm controls are **signature-request renderers over these endpoints** — the client never builds or submits a transaction itself, and the CSP carries no venue origin. Resolved by the orchestrator before approval (F-5): forced by the frozen judge path, which has the trader's wallet signing one `DelegateTrader` transaction; the client-side-build alternative was rejected to keep the render-only principle and the minimal CSP.

| State | Type | Notes |
|---|---|---|
| `discovering` | transient | Parsed state snapshot pending or `outcome: pending` receipt outstanding; skeleton per §6 |
| `wallet_authority` | `delegate_state` | Setup journey serves the screens; `/armed` redirects |
| `arming` | local, receipt-driven | Signature submitted, not landed; SPEC-UIUX §11 arming copy; entered on submit receipt, exited only by an event or a receipt — never by a timer |
| `armed` | `trip_state` | The one live screen; stream connected, cursor attached |
| `reduce_only` | `trip_state` | Tripwire banner (SPEC-UIUX §11 copy); refusals typed `VenueTripwire`; exits stay available |
| `killed` | `trip_state` | Agent refused entirely; owner unaffected; re-arm is an Owner-signed transition |
| `failed` | local, receipt-driven | Arming receipt `refused`/`unknown` after resolution; one safe next action per §7 |
| `revoked` | `delegate_state` | Wallet is authority again; confirmation shows the revoke receipt |

**Stream health** rides alongside: `stream: {status: connected | resuming | degraded, cursor}` — `resuming` while the missing-message detector replays from the cursor, `degraded` when `GET /api/health` reports `ledgerLag` beyond budget. Stream status never changes taxonomy state; it only styles the status line.

## 4. Data-fetch contracts [NORMATIVE]

One row per SPEC-BE §8 endpoint, consumed verbatim. Universal client obligations: parse with the endpoint's Zod schema before render; render as-of adjacent to every number; treat domain outcomes as 200 (a refusal is product data, never an HTTP error); retry **transport-only** — network errors and 5xx retry with exponential backoff (≤ 3 attempts), schema violations and 4xx do not retry, they render per §7; at-least-once upstream ⇒ rendering is idempotent (duplicate events dedupe by `event_id` before entering state). State lives server-side; the client polls or streams, never caches beyond the fetch in flight.

| # | Call | When | Client obligations | Retry (transport-only) | Expiry / refetch | Failure UX |
|---|---|---|---|---|---|---|
| 1 | `GET /api/state?policy=` | Every route's server fetch; after any policy event | Parse `policy, rope, tripState, freshness, ownerStatusLine`; drive the §3 machine from `tripState`/`delegate_state` | 5xx ×3 backoff | None — always refetched on navigation; stream events patch it | `StatusLine` "Status unavailable" + retry button; `/armed` renders degraded banner, not blank |
| 2 | `GET /api/positions?policy=` | `/armed`, `/setup/confirm` (what-if source data server-side), `/` demo | Render rows verbatim; `agreement: disagrees` renders the literal word + both values (never blended); `marginHealth` maps to risk tokens; `ttl` shows assumptions + `Modelled` chip | 5xx ×3 | `freshness = stale` ⇒ refetch on focus and every 30 s server-side; client never times freshness itself | Position row shows "—, no data" cells with as-of preserved; never a fabricated number |
| 3 | `GET /api/rope?policy=` | `/armed`, `/setup/confirm` | Render `lostTodayUsd`/`dailyLossLimitUsd` with the S-10 copy; `baseline.fresh = false` shows the StaleBaseline banner + refresh CTA | 5xx ×3 | Refetch on stream `policy_transition` event; on focus | Rope meter shows last good values marked stale with as-of |
| 4 | `GET /api/events?policy=&cursor=` | Initial `/armed`+`/activity` load; gap-fill when the detector sees a missed SSE id | Append parsed events; dedupe on `event_id`; page by `nextCursor` | 5xx ×3 | None — cursor is the truth; history pages backwards | Log shows "Cannot load history — retry"; live rows still stream |
| 5 | `GET /api/refusals?policy=` | `/activity` filter `refusals`, `/agents` last-order column | Render `reason` by enum name + `details` behind Details; never paraphrase | 5xx ×3 | Refetch on any `Refusal` stream event | Filter shows empty-honest state, never a fake zero |
| 6 | `POST /api/orders/build` | Demo agent console and owner order form | Send signer context; render `preflightChecks[]` before asking for a signature; refusal-class in-body outcomes render as typed refusal rows | 5xx ×3 (idempotent: no side effects until submit) | None | Typed refusal row; a build failure never produces a sign prompt |
| 7 | `POST /api/orders/submit` | After the wallet signs | Send `signedTxBase64`; render §8.2 receipt; `outcome: pending` keeps `arming`-style row until a stream event resolves; `unknown` renders the literal word + signature link | Transport-only; submit is single-flight, double-submit blocked | Receipt resolves via `GET /api/events` stream, never a client poll loop | `StatusLine` + row in `outcome: unknown` state with the signature for self-verification |
| 8 | `POST /api/policy` | `/setup/limits`, `/agents` add/revoke, toggles, `/armed` re-arm | Owner-signed; render receipt with `previous…/new…` diff; `OwnerOnly` renders "Only the owner's wallet can do this" | 5xx ×3 | Rope/state refetch on receipt | Typed error row; no optimistic state change |
| 9 | `POST /api/rescue` | Owner close action (a top-up renders as a direct owner→Phoenix transaction hint — no endpoint; SPEC-BE §8) | Owner-signed; render rescue receipt `{signature, slot, landedSlot, postState}`; "requested ≠ landed" until `landedSlot` arrives | 5xx ×3 | `postState` verified by the next state fetch | Row "Rescue requested — waiting to land"; never claimed landed |
| 10 | `POST /api/kill` | `/armed` kill switch | Owner-signed; on receipt set local `killed` only when receipt says `trip_state = killed` | 5xx ×3 | Confirmed by the `policy_transition` event | Failure renders typed error; switch state unchanged |
| 11 | `GET /api/stream?policy=` (SSE) | One connection on `/armed`/`/activity` | Send `Last-Event-ID` on reconnect; reconnect **before** 800 s (client schedules reconnect at 700 s); run the missing-message detector: a gap between consecutive ids forces `GET /api/events` from the last cursor (patterns re-implemented from `07-arch/v4-web.md`, never copied) | Exponential backoff 1 s→30 s, reset after 5 s live | Every event updates `cursor`; a page reload carries no `Last-Event-ID` — the snapshot refetch is the truth and the stream resumes from now | `degraded` status line; last good rows stay with as-of; banner "Live updates paused — reconnecting" |
| 12 | `GET /api/health` | Status-line poll (30 s, server-side); `/armed` degraded check | Parse `ledgerLag, daemonHeartbeat, cursorLag, freshness`; style stream health | 5xx ×2 | Always fresh | Status line shows "Health unknown" chip |
| 13 | `GET /api/venue-finding` | `/activity` tripwire footnote area | `null` renders SPEC-UIUX §6 wording: venue behaviour unverified until measured; a recorded finding renders as an evidence row (§8) | 5xx ×3 | Refetch when the tripwire fires or clears | Footnote shows the null-state wording; never asserts venue behaviour |
| 14 | `POST /api/delegate/build` | `/account/new` → `/setup/confirm` arming; the revoke control | Send `mode: delegate` with the assembled rope from `/setup/*` (or `mode: revoke`); render `preflightChecks[]` before asking for a signature; wallet signs, then `POST /api/orders/submit` lands it; `AlreadyDelegated`/`NotDelegated` render typed refusal rows | 5xx ×3 (idempotent — no side effects until submit) | None | Typed refusal row; a build failure never produces a sign prompt |
| 15 | `GET /api/account?authority=` | `/connect` paste-preview; server-side agreement leg | Parse trader state by pasted authority; `NoTraderAccount` renders the honest empty ("No Phoenix trader account for this wallet"); never guesses an account | 5xx ×3 | Refetch on connect | Paste-preview shows the typed not-found wording; no fabricated rows |
| 16 | `POST /api/account/build` | `/account/new` | Owner-signed; render `preflightChecks[]` before the signature; wallet signs, then `POST /api/orders/submit`; `TraderAccountExists` renders a typed row with the next step (go to `/connect` paste or use the existing account) | 5xx ×3 (idempotent — no side effects until submit) | None | Typed refusal row; a build failure never produces a sign prompt |

## 5. Component contracts

**`BeforeYouArm` — the signature component** (SPEC-UIUX §1a; route `/setup/confirm`). Props: `{rope: RopeSnapshot, positions: Position[], state: "resolving" | "assembled", onArm: () => void, arming: ArmingState}` (the `DelegateTrader` transaction behind `onArm` comes from `POST /api/delegate/build` mode `delegate` — §3 transport note). States: `resolving` (the three rope lines resolve in 80 ms stagger; what-if ladder draws entry → mark → limit price level → venue liquidation, each with as-of + `Modelled` chip; CTA inert), `assembled` (all lines resolved; CTA reads "1 transaction · 1 signature"), `arming` (signature submitted; SPEC-UIUX §11 arming copy; spinner-free — a status line, not an animation), `failed` (receipt refused/unknown; §7 screen inline). Under `prefers-reduced-motion` the assembled card renders statically and fully formed. A reload mid-flow lands on the same step from `?step=3` with data refetched — the completed card never depends on having watched the animation.

**`RopeMeter`** — props `{lostTodayUsd, dailyLossLimitUsd, asOf, baseline: {fresh, ageMinutes}}`. Renders value as text ("$38 of $50 used today") plus a single accent band; `baseline.fresh = false` swaps to the StaleBaseline banner with the one-signature refresh CTA; never invents a percentage score. **`LeverageMeter`** — props `{maxLeverage, markets}`; text-first like every meter.

**`RefusalRow`** — props `{refusal: {reason, details, slot, agentKey, at}}`. Renders SPEC-UIUX §11 refusal copy: plain words + typed `reason` enum + "Details" disclosure carrying `details` (program log excerpt) and the signature; icon by `risk_class`, text always present; `role="listitem"` in the log list, focusable, links to `/activity/[id]`. A refusal is never toast-only.

**`EvidenceDrawer`** — props `{event: Event, signature, slot, landedSlot?, checks?: Check[]}`. Radix Sheet anchored to the triggering row; sections in order: plain-word summary, receipt fields (§8.2 fixed set, optionals null rendered "—"), `checks[]` table (check / passed / detail), program-log excerpt in mono, explorer link — mainnet data only; on `network: "mainnet-fork"` the drawer renders the raw signature + slot with no external link and the line "fork transaction — verify via the replay manifest". Replays render read-only from the recorded run (`/replay` reuses it with `mode: "recorded"`).

**`AsOfChip`** — props `{slot?: int, at?: ISO-8601, freshness, network}`. Renders micro-type "slot 1234 · 12:03:11 UTC"; `freshness: delayed/stale/disagrees` dims the chip and adds the enum word; `network: "mainnet-fork"` appends the fork label. Present adjacent to every number; absence is a build failure (§12).

**`ForkChip`** — props `{network}`. Amber chip "Fork · mainnet-fork data" in the top bar and beside every as-of when fork routing is on; never carries the brand mark (SPEC-UIUX §1b). **`StatusLine`** — props `{ownerStatusLine, stream, health?, programStatus}`; `role="status"`, `aria-live="polite"`; carries program id, upgrade authority, last-deploy slot (S-7), stream health, fork chip, beta chip.

## 6. Loading and empty states

Skeletons reserve exact boxes — every skeleton mirrors its populated sibling's dimensions so layout never shifts (SPEC-UIUX §1a); one loading pulse max; no spinner walls.

| Surface | Loading | Empty (honest) | Error / edge |
|---|---|---|---|
| `/` landing | Skeleton for rule card + demo rope strip | Never empty — demo Guardian renders pre-wallet (anti-slop 11) | Demo data failure → static explainer card, CTA intact |
| `/armed` | Rope strip, meters, position row, log rows each in fixed shapes | Pre-arming redirect; post-arm, log shows "No events yet — the rope is watching" | Region `StatusLine` per §7; last good numbers stay, marked stale |
| `/activity` | Log rows ×6 skeleton | "No refusals. Every order signed through the guardian passed the rope." (per filter, honest words) | "Cannot load history — retry"; live stream may still fill |
| `/activity/[id]` | Detail skeleton (summary, receipt, checks boxes) | `404` route for unknown id | Drawer data failure keeps the row summary, Details shows the typed error |
| `/agents` | Row skeletons | "No agents yet. Your wallet is the only signer." | Typed error + retry; list never half-renders |
| `/setup/*` | Step skeleton | n/a (form screens) | Field-level errors inline; submit stays disabled with reason |
| `/replay` | Beat list skeleton | Run registry empty → "No recorded runs yet" | Beat load failure → beat list stays navigable |
| Positions row cells | "—" placeholder in reserved box | No positions: "No open positions" | Cell-level "no data" with as-of preserved |

## 7. Failure states as first-class screens

Every failure renders per SPEC-BE §6 taxonomy class with three fixed elements: **what failed** (plain words), **measured value vs threshold**, **one safe next action** — words with details folded, typed code behind "Details" (anti-slop 12). A `StatusLine` (`role="alert"`) per region; refusal-class failures are additionally log rows.

| Taxonomy class (SPEC-BE §6) | Screen rendering | One safe next action |
|---|---|---|
| `UnauthorizedAgent` | "This key is not on the allowlist." Measured: signer key vs allowlist. | Owner: add the key on `/agents`; agent: contact the owner |
| `NotDelegated` | "The account is not delegated to the guardian." Measured: `position_authority` vs policy PDA. | Sign `DelegateTrader` again (1 signature; `POST /api/delegate/build` mode `delegate`) |
| `StaleBaseline` | SPEC-UIUX §11 banner copy with `{n} minutes` measured. | "Refresh the baseline (1 signature)" |
| `DailyLossLimit` | "Today's loss reached the limit: {$D} of {$X}. New risk stops here." + keeps-losing line. | Reduce-only close, or enable auto-close with its caveat |
| `MarketNotAllowed` | "{market} is not on the allowlist." Measured: market vs list. | Owner: edit the allowlist on `/setup/rope` |
| `ExposureCapExceeded` / `LeverageCapExceeded` | "10× exceeds the 5× cap" pattern; measured notional/leverage vs cap. | Reduce the order size |
| `SlippageBandExceeded` | "Price moved beyond your {bp} band." Measured: expected vs band. | Request a wider cap (owner change). Superseded per ruling §R-3: `post_only` is not supported — unsupported order kinds are refused pre-chain with a typed error before any signature costs gas. |
| `VenueTripwire` | SPEC-UIUX §11 tripwire banner + footnote (G-7 wording); exits stay available. | Wait for recovery; use reduce-only/cancel/close |
| `ConditionNotMet` | "Nothing to do — the on-chain condition is not true." | No action; informational |
| `BadReturnData` | "The venue's response could not be verified. The order is treated as not placed." | Check positions; retry once |
| `OwnerOnly` | "Only the owner's wallet can do this." | Connect the owner's wallet |
| `UpstreamFatal` / boundary errors | "belay cannot reach its data. Showing the last good numbers." as-of preserved. | Retry button |
| `outcome: unknown` | The literal word "unknown", the signature, slot; never guessed as filled or failed. | "Verify on explorer" |

`/404` and `/500` use the shadcn-admin set re-skinned: plain words + one safe action, no stack traces.

## 8. Domain-object and evidence rendering

**Outcome** renders as text + icon, never colour alone: `filled` "Filled" + check icon; `refused` "Refused" + shield icon + typed reason; `pending` "Waiting to land" + clock icon; `unknown` "Unknown" + question icon + signature link (SPEC-BE §6 — never guessed). PnL and side carry words (`+$`, `−$`, `long`, `short`) with the reserved green/red (SPEC-UIUX §10).

**Agreement** renders per `agreement`: `agree` shows the single venue chip row; `disagrees` renders the literal word "disagrees" with both values and SPEC-UIUX §11's agreement copy — both numbers, as-of slots, never a blend (FR-12). `margin_health` maps to the risk tokens (`healthy`/`watch`/`danger`/`at_risk`) with the enum word beside the value; `ttl` always carries its assumptions line and `Modelled` chip.

**Venue finding** (G-7): `GET /api/venue-finding = null` renders the footnote "What Phoenix itself accepts under a stale feed is not verified. Your exits through belay are."; a recorded finding renders as an evidence row in the tripwire context — measured result, slot, fork label — presented as a finding, never as a guarantee.

**Evidence drawer** is the single deep-evidence surface (§5): receipt, preflight checks, program log, signature + explorer link. Live numbers, modelled numbers and replayed evidence never share a visual grammar (live ≠ modelled ≠ replayed, SPEC-UIUX §6).

## 9. Accessibility (WCAG 2.1 AA)

Implements SPEC-UIUX §8: every flow keyboard-complete (arming journey is a linear form path; the three owner controls each reachable in one tab pass, Enter confirms; log is a list with roving focus row → detail); skip-to-main from the shell; focus visible everywhere (anti-slop 9). Meters render their value as text; the what-if ladder is a DOM table; status never rides on colour alone. Text contrast ≥ 4.5:1 enforced by an axe/contrast CI gate (UV-1 resolves at implementation). Live regions: status line `role="status"` polite, failures `role="alert"`; refusals are persistent rows, never transient toasts. `prefers-reduced-motion` renders final states instantly; nothing essential is hover-only; touch targets 48 px on mobile.

## 10. Performance

Budgets from contract §6 and SPEC-BE §9: SSE clients reconnect/resume from the cursor before the 800 s cap (client-side reconnect scheduled at 700 s; resume by `Last-Event-ID`); at-least-once upstream ⇒ render idempotent (dedupe on `event_id`); every displayed number carries its as-of; state only server-side, the client holds no durable state. First-paint invariants: the landing renders the live instrument with demo data before any wallet connection (anti-slop 11); `/armed` first paint shows the status line, rope summary and skeleton-reserved boxes within the server-rendered HTML — no client-fetch waterfall (server components fetch + parse, then hydrate); numbers render in reserved boxes with `tabular-nums` so updates never shift layout. Read APIs carry `s-maxage 5` + SWR server-side (SPEC-BE §7.2); the client adds no caching layer beyond React's fetch memo per render pass. Route transitions use the 300 ms `fade-slide` only; no layout-affecting animation.

## 11. Test strategy

**Contract fixtures per state.** For every SPEC-BE §8 endpoint: fixture JSON per §8.1 taxonomy class (i)(ii)(iii) plus per closed-enum value (`trip_state` ×3, `freshness` ×4, `outcome` ×4, `margin_health` ×4, `delegate_state` ×2, a `refusal_reason` row per §6 entry, `venue-finding` null + recorded) — each fixture asserted to parse with its Zod schema and to render the §8-prescribed UI (Vitest + Testing Library). Malformed-payload fixtures assert `BoundaryError` renders the §7 screen, never a partial render.

**State-machine tests.** The §3 machine as a pure reducer: transition table driven by synthetic parsed events — arming → armed on the delegation event; armed → reduce_only → armed on tripwire events; kill/revoke paths; assert no timer input exists (the reducer takes no clock); assert `arming` cannot exit except by event or receipt.

**Invariant tests.** A-5 as a render test: any component rendering a number without an adjacent as-of fails; refusal-never-toast-only; disagreement never blends; the S-10 copy strings asserted verbatim against SPEC-UIUX §11 (copy drift fails CI).

**axe + keyboard walkthrough.** Playwright: axe scan per route in all six SPEC-UIUX states; a scripted keyboard walkthrough of the arming journey and the Armed three-control pass (tab order, focus visible, Enter confirms), and of the log roving focus.

**Demo hard-code tests (§12).** Below.

## 12. Demo build invariants

Tests, not conventions. Every judge-path beat (storyboard, SPEC-UIUX §9) asserts a state; the demo script is a test script:

1. Landing at 0:00 renders the Phoenix rule card, one demo Guardian, one rope sentence, fork chip and exactly one obvious CTA — with no wallet installed (Playwright, no-provider context).
2. Before-you-arm renders the three rope lines, what-if ladder with `Modelled` chips and as-of, and the CTA text "1 transaction · 1 signature" before any signature.
3. The 10× refusal renders a `RefusalRow` with typed reason (`LeverageCapExceeded` class per SPEC-BE §6) and the program log behind Details; the 3× fill renders a receipt row with two signatures.
4. The withdrawal attempt renders Phoenix's rejection as the venue's message; the kill switch renders a `killed` receipt; post-kill the agent order renders `UnauthorizedAgent`; the copy "your wallet keeps full control" asserted verbatim.
5. Agreement beat renders both margin reads with source chips and as-of; `disagrees` renders both values when the fixture says so.
6. Status line renders program id, upgrade authority, last-deploy slot, fork chip, beta chip.
7. Fork bonus beat: pusher-stopped fixture renders the tripwire banner + typed `VenueTripwire` refusal; resumed fixture clears the banner with as-of.
8. Every number on every demo screen carries an `AsOfChip` (A-5 render gate) and the fork chip while fork routing is on.
9. Reduced-motion snapshot of the assembled Before-you-arm card is pixel-identical to the animated end state.
10. SSE kill-and-resume: kill the stream mid-demo, reconnect resumes from `Last-Event-ID` with no lost row (missing-message detector gap-fill asserted).

## 13. Production Content Security Policy

Applied via `next.config` headers on `belay.rectorspace.com`; report-only during build, enforced before submission.

```
default-src 'self';
script-src 'self' 'unsafe-inline' 'strict-dynamic' 'nonce-<generated>';
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:;
font-src 'self';
connect-src 'self' <rpc-endpoint-from-config>;
frame-ancestors 'none';
base-uri 'self';
form-action 'self';
object-src 'none';
upgrade-insecure-requests;
report-uri /api/csp-report
```

| Directive | Rationale |
|---|---|
| `default-src 'self'` | Everything is first-party; anything else must be justified below |
| `script-src 'strict-dynamic' + nonce` | Next.js hydration needs inline bootstrap; nonce+strict-dynamic blocks injected scripts while allowing the framework's loads |
| `style-src 'unsafe-inline'` | Tailwind v4 and Radix inject inline styles; no style CDN is used |
| `connect-src` pinned endpoints | The client talks only to our API and, for wallet-adapter transaction submission (F-3), the configured RPC endpoint — one origin derived from `SOLANA_RPC_ENDPOINT` at build time; no open egress. Phoenix's REST/WS are never called from the browser: SPEC-BE §7.0 places the venue socket on the Daemon, and all venue reads arrive via `/api/*` |
| `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'` | No embedding, plugins or base hijack on an instrument that signs transactions |
| `report-uri` | Violations surface in CI-era monitoring before submission |

Test assertions: a Playwright check asserts the CSP header present and enforced on all routes; a console-error watch asserts zero CSP violations across the demo path; the wallet adapter's endpoints are enumerated in `connect-src` at build time from config, never wildcarded.

## Open RECTOR decisions

**Resolved at the approval gate (RECTOR, 2026-12-05):** F-1…F-4 confirmed at their recommended defaults; the F-5 resolution is upheld.

| # | Decision | Options | Recommended default |
|---|---|---|---|
| F-1 | Agent demo console surface for the 10×/3× beats | A hidden demo panel on `/armed` (recommended — keeps the route list frozen) vs a separate route (violates "no other routes") | Hidden demo panel gated by `?demo=1`, driving `POST /api/orders/build`/`submit` |
| F-2 | Client SSE reconnect at a fixed 700 s vs server-driven `retry:` hint | Fixed client schedule (recommended — deterministic vs the 800 s cap) vs honour the SSE `retry` field | Fixed 700 s; server `retry:` adopted later only if RECTOR wants server control |
| F-3 | Wallet adapter choice | Solana wallet-adapter standard vs `@solana/kit` wallet signer directly (recommended — fewer deps, kit-standard) | `@solana/kit` signer pattern per `07-arch/templates.md` kit/nextjs (MIT), read 2026-12-05 |
| F-4 | Paste-preview (flow B) persistence of the pasted address | Session-only in memory (recommended) vs URL param | Memory only; nothing durable client-side |

**Resolved before approval (orchestrator, 2026-12-05 — forced by the frozen judge path, not a RECTOR-only question):** F-5 — SPEC-BE §8 now defines `POST /api/delegate/build` (modes `delegate`/`revoke`) and the `rearm` action on `POST /api/policy`; the client stays render-only (option a), the CSP carries no venue origin, and arming, revoke and re-arm signature prompts ship against the build endpoints.

## Unverified register `[UNVERIFIED]`

| # | Item | Why unverified | Resolution path |
|---|---|---|---|
| FV-1 | Next.js 16 + React version interplay with `strict-dynamic` nonce handling in the App Router's built-in CSP support | Not exercised at scaffold time; contract §6 pins Next.js 16, SPEC-BE §1 | Verify at scaffold; fallback is a middleware-generated nonce |
| FV-2 | Wallet-adapter compat with `@solana/kit` signer pattern on the target wallets (G-1 wallet set) | `07-arch/templates.md` documents the kit pattern, not the adapter matrix | G-1 signing test at Day 1 settles it |
| FV-3 | Measured contrast of the recommended OKLCH tokens in dark-only theme | Computed targets, not measured (carried from SPEC-UIUX UV-1) | axe/contrast CI gate; adjust lightness, never roles |
| FV-4 | SSE relay behaviour through Vercel Fluid under deploy rollover (old-deployment connection lifetime) | SPEC-BE §9 states the discipline; client-side behaviour under forced close not measured live | §4 row 11's reconnect ladder is designed for it; verify with a deploy-mid-stream test |
