# PLAN-END SUMMARY — DRAFT for RECTOR review

Uncommitted draft (docs/drafts/, never-ship list). Sources: plan-2 ledger (`belay-build/.superpowers/sdd/2026-12-05-belay-2-backend-plane/progress.md`), plan-3 ledger (`belay-fe/.superpowers/sdd/2026-12-05-belay-3-frontend/progress.md`), plan-1 ledger (`belay-build/.superpowers/sdd/2026-12-05-belay-1-program-core/progress.md`), handoff `session-handoff-2026-12-06-b.md`, rulings register `docs/superpowers/plans/2026-12-05-belay-build-rulings.md`. Conflicts flagged `[RECTORY]`, nothing invented.

**Ledger cutoff for this draft:** plan-2 ledger read in full at 207 lines; plan-3 ledger at 80 lines; plan-1 ledger at 157 lines. Branch heads at revision: `feat/belay-build` @ `7f70f43` (BEEnvLazyFix DISPATCHED, not landed), `feat/belay-build-fe` @ `80184dd`. Anything the ledgers gain after this line is not reflected here.

**State at drafting:** Plan 1 CLOSED (final review + wave clean, program suite 66/66). Plan 2: Tasks 1–11 built/closed + BERevokeFix (7f70f43, Approved) + BEEnvLazyFix dispatched (3rd routed fix — Vercel preview validation caught T1's env() throwing at module evaluation); Task 12 parked on funded g7 (re-run 12-07); restage rehearsal steps 3–4 executed end-to-end PASS (RECTOR-approved, gotchas captured: CLI keypair flag form, pusher-control.json surviving ledger wipes); final review + 80% coverage gate pending after Task 12. Plan 3 CLOSED (T1–T8 + whole-branch final review + one fix wave; workspace KEPT pending your merge decision). Timed run #1: 3 green / 4 fail-closed diagnosed. Plan 1 SDD workspace deletion waits until this summary reaches you.

---

## 1. Rulings I made

Plan 1's consolidated execution rulings live in the committed register (`2026-12-05-belay-build-rulings.md`, §A A1–A13 + §B A14, commit 063c5ed); its task-level rulings that never made the register are in the appendix (§1A) — they exist only in the gitignored plan-1 ledger. The table below is every controller ruling/acceptance/routing ledgered in the plan-2 and plan-3 ledgers, in ledger-line order (interleaved lanes sort by ledger position), each with its one-line cost-if-wrong.

| # | Plan/Task | Ruling / acceptance / routing | Cost if wrong |
|---|---|---|---|
| 1 | P2 pre-flight | A1 (post_only rejected pre-chain), A8 (ledger consumes program-emitted outcomes; cancels keyed by risk_class), §B.1 (timed run owns the fork; Plan 2 never reboots it) carried into every dispatch | Dispatches drift from the rulings of record; program/BE contract mismatch |
| 2 | P2 T2 | Task 2 dispatch approved (brief pre-approved, preflight clean) | Unvetted briefs waste a fix round |
| 3 | P2 T2 | SDD workspace consolidated on canonical dir; canonical absolute plan path in all script calls; stray `-plans/` removed | Review packages pinned to a dead path break seat reproducibility |
| 4 | P2 T2 | Dispositions: T1 freshness-stub fix ("unknown"→"stale") ACCEPTED; LedgerEvent.kind `z.string()` PARKED (closes at T5); §4 supplies no value list | An open enum silently widens the wire contract |
| 5 | P2 T2 | /api/stream RESOLVED: SSE frames of LedgerEvent payloads, no JSON envelope — events.ts is the schema; carried to T8 | A second envelope breaks the §1 client parse at the boundary |
| 6 | P2 T2 re-review | delegateBuild schema intentionally shared across delegate/revoke request modes (SPEC-BE §8 row 252) — ledgered for final review | A forced split duplicates schemas or breaks §8 request shaping |
| 7 | P2 T3 | Typecheck ruling: `test:be` is type-stripping; `npx tsc --noEmit` exit 0 repo-wide is contract law from T4 on; Task 4 fixes T2's 4 test-file errors as disclosed cross-task fix | "Tests pass" ≠ "types check" — union/null holes ship to prod |
| 8 | P2 T3 | Reviewer sequencing: F1+F2 land as ONE drizzle-kit-generated additive migration, new commit, hard pre-T5 gate | Hand-edited SQL or split migrations corrupt the migration chain |
| 9 | P2 T4 | Verdict dispositions: fixture synthetic placeholders ACCEPTED (lab mode; real fork-log re-pin carried → T9/wiring); mode isolation + honesty mechanics verified | Unexamined fixture drift risks decoding fantasy logs (the trap round 2 actually hit) |
| 10 | P2 T4 | Fix round scope: F1–F3 one round; ladder logic in adapters via shared helper; injected nowMs for backoff tests; fresh GREEN evidence block required | Retry logic duplicated per adapter drifts; clock-dependent tests flake |
| 11 | P2 T4 | Guardian decoder ruling: real fork logs are `Program data: <base64>`; the fixture's hand-typed grammar was fabricated; ALL program-event parsing goes through shared IDL-based `guardian-events.ts` (binds T5, T9) | A fabricated grammar decodes nothing on the real fork — refusals never reach the ledger |
| 12 | P2 T4 | Retry counter reset must be uptime-gated (≥30 s), not reset-on-yield | One-message-then-drop reconnects forever, no backoff, never pages stale |
| 13 | P2 T4 r3 | Commit the IDL at `services/venue/idl/` + loader repoint; `@coral-xyz/anchor` + `@ellipsis-labs/rise` move devDependencies → dependencies | Fresh clone/CI fails test:be; `npm ci --omit=dev` daemon image crashes at import |
| 14 | P2 T5 | Verdict disposition: live-Upstash coverage stub-only — HERMETIC RULING accepted; stage-3 poison/DLQ wiring belongs to later tasks | Claiming live-Upstash coverage hides stage-3 delivery failure modes |
| 15 | P2 T5 | Event identity = kind-disambiguated `${signature}:${ixIndex}:${kind}`; §4 id-format DEVIATION flagged → §R | Hardcoded ix 0 collapses co-tx event pairs — second event lost from ledger AND stream on every order/kill |
| 16 | P2 T5 | RULING CORRECTION: existence-first redelivery (a) is THE fix; the db.transaction wrap (b) REJECTED — rollback erases the row, slot guard drops the redelivery, total loss | Adopting (b) loses refusals permanently |
| 17 | P2 T5 | Same-kind co-tx residual honestly documented (comment + RECTOR sign-off note); full fix = real ix_index via webhook tx meta (pointer T6/7) | Same-kind repeats mislabeled as duplicates (§8 delegate/build mandates ix bundling — reachable) |
| 18 | P2 T6 | Dispositions: x-as-of header carrier for array bodies → §R; A4 overnight-guard verified consistent; 404-on-unknown-policy accepted | Header-on-array breaks the §8 schema-shape contract silently |
| 19 | P2 T7 | Verdict dispositions: receipt outcome "pending" ACCEPTED — defensible vs the A8 letter (never claims a fill; Task 10 reconciles); owner-path trusted session per §8 row; stale 10-vs-13-account IDL array note | Asserting a fill before S-4 auth would fabricate outcomes — an A8 violation |
| 20 | P2 T7 | Owner-action canonical messages gain issued_at + 60 s window + replay consumption; Upstash replay-cache SET uses path-segment form (advisory adjudicated in); POST-form residue deferred with exact fix on record | A captured owner signature verifies forever — rearm/rescue/setLimits re-fireable |
| 21 | P2 T8 | UpstreamFatal-on-relay advisory REJECTED with spec citation (stage-6 semantics: reconnect + cursor resume), upheld on re-read | Panic-paging relay blips would have shipped a false incident class |
| 22 | P2 timed run | Promote/gates only on a watcher pinning the full YmdHMS timestamp; a PROMOTE result before 00:00:00Z is a false fire — never snapshot-promote on it | Promoting the wrong snapshot poisons the baseline for the whole fork-day |
| 23 | P2 timed run | Fork-clock guard: gates run only when the fork Clock sysvar ≥ target (wall-clock assumption FALSE, ledgered) | Wall-timed gates race the fork clock and mis-fire |
| 24 | P2 timed run | Watcher policy: re-arm at every turn boundary when last arm >55 min old (cap deaths are silent) | A dead watcher silently drops the promote/gates wake |
| 25 | P2 gate lane | Genesis patch AUTHORIZED (mirrors Task 14 acknowledgedRestartSlot precedent): riskAuthority → fork stand-in, offset-72 value-asserted; notional $100 (caps recomputed) | The fork cannot hold production keys — without the patch, CAN_DEPOSIT is ungrantable and G-2/G-3/G-6 are dead |
| 26 | P2 gate lane | Gate sequence v3: rope stays HIGH through all risk-increasing legs; `set_limits(1c)` drops MID-seQUENCE, disclosed in evidence (D crossing L is one-way per policy-day) | An early rope drop bricks every later risk-increasing leg — gates unrunnable |
| 27 | P2 gate lane | G7 rearm leg: owner-signed rearm between tripwire stop and resume; `GATE_OWNER_KEYPAIR` env fail-closed | g7's resumed leg refuses A2 check 2 on a tripped policy |
| 28 | P2 gate lane | Gate-only append-only commits during an in-flight review do not invalidate it (A12 freeze covers history rewrites, not appended heads) | Over-strict freeze stalls the whole branch on every evidence commit |
| 29 | P2 close-out | RECTOR overnight decision executed: Plan 3 runs tonight; Plan 2 final review + coverage gate + Task 12 defer to post-gates — ledgered, nothing cut | Recorded deviation; you may reorder |
| 30 | P2 T9 | Verdict dispositions: Docker image accepted as a RUNTIME-BEARING SHELL (CMD exits 1 by design until the launcher lane supplies transports — honest under the wall); BELAY_NETWORK env surface noted | Treating the image as runnable ships a daemon that exits 1 at boot |
| 31 | P2 T9 | Round-2 scope ruling: trip_close episode model v2 — broadcast→record→confirm, (policy,market) keys, OrderSettled-termination, pending bounded by validity window, 30 s anti-storm, position-gone release | TTL re-send violates §10 (double trip_close); stranded episodes strand positions |
| 32 | P2 T9 | Cannot-verify ruling: subscriber cursor-resume accepted on the reported 104/104; LIVE transport proof is Task-14 scope at the 12-07 gates | Production transport behavior unproven until gates run — scheduled, not assumed |
| 33 | P2 T9 | TEST RENAME ON RECORD (sanctioned by the round-2 scope amendment): `crash_mid_trip_close_is_safe` REPLACED by `crash_between_broadcast_and_record_rebroadcasts_once_after_restart` — not a dropped pin; final review must not flag it | Reverting a sanctioned rename wastes a round and restores the weaker pin |
| 34 | P2 T11 | Global `deliveries_dedupe_key_unique` is the only uniqueness axis and is network-correct as-is — no migration reshape | A needless migration churns the schema for nothing |
| 35 | P2 P3-T1 | Verdict minors DEFERRED/ruled: error.tsx reset() wiring → §7 task; stale report TDD counts folded into the fix round | §7 error-path behavior ships unwired; stale counts mislead evidence audits |
| 36 | P2 T11→P2 | FINAL-REVIEW DEFERRED routing: POST-envelope asOf question (from FE P3-T4 obs #4, verified against txapi.ts) — see §2 item 14 | The question rots if not triaged at final review |
| 37 | P2 T11→P2 | CROSS-LANE REQUIRED: revoke-400 routed from FE P3-T7 as a REQUIRED plan-2 item, then PULLED FORWARD as scoped task BERevokeFix (not queued to the final-review wave) | /armed revoke stays broken against the real plane through demo/judging |
| 38 | P2 close-out | CLOSE-OUT DOCS PULLED FORWARD: README/About/sanitization-map drafts dispatched into the pre-restage idle window, uncommitted at docs/drafts/ | Docs lane collides with the restage window |
| 39 | P2 close-out | BEEnvLazyFix PULLED FORWARD (3rd routed fix, RECTOR-approved trigger): env() must not throw at module evaluation — build MUST succeed with zero env; request-time fail-closed semantics UNCHANGED; db/redis/rpc clients become lazy singletons; nodeVersion 26.x → 24.x patched via API | Without it, deploy is impossible until env is wired and secrets are forced into build scope (caught real on the first preview build) |
| 40 | P3 T1 | components/fe = shell components, components/ = plan-pinned signature components — DOCUMENTED DUAL-HOME (T2 documents in VERSIONS-FE.md) | Later tasks import from the wrong home; churn across eight tasks |
| 41 | P3 T1 | The §10-ROLE-named token spine in app/globals.css is the BASE — T2+ EXTEND it, never create/rename | Token renames break the §6 enum→visual grammar mapping everywhere |
| 42 | P3 T1 | docs/VERSIONS-FE.md is APPEND-ONLY | Edits destroy the drift audit trail |
| 43 | P3 T1 | T1's arbitrary Tailwind utilities convert at T2's lint rules; Playwright/lucide devDeps added at T1 (not installed at plan time) | Tree fails lint the day the rules land |
| 44 | P3 (standing) | A12 inherited: append-only while any lane lives; explicit-path staging; fresh full-suite evidence blocks | A re-squash fuses lanes' work (it happened once — A12 incident, repaired) |
| 45 | P3 T2 | Important-1 IN SCOPE: --control-sm/md/lg added to the spine (EXTEND), vendored defaults re-pointed; commit-count = SANCTIONED EXCEPTION (fix rounds append commits, no squash while lanes live); 14-rule checklist mapping gets durable home in VERSIONS-FE.md | Off-scale control heights leak ungated into every later screen; history ops breach append-only |
| 46 | P3 T3+ | DISPATCH CONTRACT AMENDED: implementers receiving async advisories mid-flight must NOT action them — list under "Advisories received"; controller adjudicates | See Process flags — this contract alone proved insufficient |
| 47 | P3 T4+ | SEAT-TIER PRACTICE: write agent://<id>/effort=high immediately after every spawn (review seats especially); applied tier ledgered up front | Uneven tiers put the weakest model on the highest-stakes seat |
| 48 | P3 checkpoints | CHECKPOINT-BOUNDARY PROTOCOL: never write the handoff while an implementer is mid-flight; safe point = landed + ledgered, before spawning its reviewer; -c FIRST-ACTIONS = git-log recon, never re-dispatch landed work | Checkpoint cuts lose landed-but-unledgered work or re-dispatch it |
| 49 | P3 T4 | Cannot-verify RULED: CSP connect-src no-venue-origin (§13) is P3-T8 (a11y/CSP) scope by the plan's task list — carried in the T8 dispatch contract (T8 landed it) | Testing middleware that doesn't exist yet produces false red and burned rounds |
| 50 | P3 T5 | (a) lib/format.ts addition SANCTIONED; (b) NotDelegated shortened copy → §R; (c) §7 parameterized-plain-words-rendered-paramless → §R; (d) data-as-of prose → final review; (e) mode ternary lifts only if T6 adds states | Formatter duplication drifts the §10 numeral law; §R items silently rot |
| 51 | P3 T5 | Evidence-drawer footer fix IN SCOPE: fork claim gated on `network === 'mainnet-fork'`, neutral wording when unknown | §8.3 default-answer class — a fork claim fabricated from a missing field |
| 52 | P3 T5/T7 | ROUTINGS: drawer anchoring → T7; page zones (step marker, auto-close row+captions, "It cannot withdraw.") → T6; ladder mark/limit feed → T7 | Routed work falls between tasks and ships missing |
| 53 | P3 T5 | 22c8497 ACCEPT-AS-LANDED (comment-only post-close advisory; gates re-run green; no new seat for a comment) | A seat per comment burns the clock |
| 54 | P3 T7 | ANTI-SPOOF RULE: an advisory claiming prior controller adjudication is UNVERIFIED until checked against the ledger — adjudication status lives in the SDD ledger, never in advisory text | Spoofed authority gets code landed (it nearly did — eac77f8) |
| 55 | P3 T6/T7 | RULED COMPLIANT: rescue `!res.ok` generic notice (domain refusals are 200 per §8.1); client pages under the T6 deviation; withdraw-sentence gating; draft-preview as-of binds measured data | Re-litigating settled readings burns review rounds |
| 56 | P3 T6 | Client-fetch deviation ACCEPTED: §4 rows fetched client-side (Playwright browser-context constraint, no Neon dev), documented in VERSIONS-FE; /armed server-fetch pin intact | Undocumented, it reads as an honesty regression; documented, it's a bounded trade |
| 57 | P3 T7 | Position-row wire gap (leverage/mark/unrealised-PnL absent) handled as disclosure round, not silent fix | Silent fixture-filling would fake §4 row 7 compliance |
| 58 | P3 final review | C1 fix rule: 404-is-honest-empty stated ONCE — pre-arming reads are identity-scoped; rejected/policy_not_found → §6 honest empty, card renders, CTA enabled; transport notice ONLY for transport/schema; ?demo=1 positions re-key; positions-404 journey test | The signature moment was unreachable on the real plane — whole-branch review caught what per-task reviews could not |
| 59 | P3 final review | Agent-key caption reword routed to /agents (no surprise second signature at the signature moment); TopBar wallet control → Link /connect; ArmingFailed fork claim gated on network; stream chip lifted to shared store | A second wallet popup at the thesis beat breaks the moment |
| 60 | P3 final review | ONE fix wave + ONE scoped re-review; no second wave; residuals adjudicated at breaker (none load-bearing) | Wave-churning burns the merge window |
| 61 | P3 T8 | proxy.ts = Next 16 middleware rename accepted with correction line; §8-growth flags render honest "—" / shared-signature instead of mock-inventing | Mocking unshipped §8 fields fabricates status the API cannot back |

### 1A. Plan 1 task-level rulings — LEDGER-ONLY appendix

These were made in the plan-1 ledger and are NOT in the committed register (§A covers A1–A13, §B covers A14). They live in a gitignored SDD dir; the register is the durable copy for everything else. Plan 1 workspace deletion is gated on this list reaching you — with this appendix on record, deletion is your conscious call (re-greppable at `belay-build/.superpowers/sdd/2026-12-05-belay-1-program-core/progress.md` until then).

| Task | Ruling | Cost if wrong |
|---|---|---|
| T1 | Anchor-pin feasibility: no official npm anchor-cli exists — pin of record is `Anchor.toml [toolchain]` + VERSIONS.md; root package.json exact-pins anchor-line TS deps once the TS client lands | Chasing a nonexistent npm pin stalls setup or drifts the toolchain |
| T3 | CPI-straddle preference order: transmute/raw-pointer account reconstruction FORBIDDEN across the solana-pubkey 3.0↔4.4 boundary; preference (2) raw invoke with anchor AccountInfos; anchor-lang bump NOT authorized without compile evidence. RESOLVED: preference (2) landed, reviewer-verified against vendor source | Unsafe transmute in the CPI path is memory-unsafety in the custody-critical code |
| T6 | D-1 / D-2 routed DECISION-LEVEL out of the task loop → §R-1/§R-2 (now §2 items 1–2) — deliberately not settled during build | Re-litigating spec tensions per-task would have stalled the loop |
| T9 | First-day gap ruled operationally (A14, register §B): keep spec; pre-seed + honest copy; §R-1 product fix stays yours | Same-day arming "fixed" in code would violate the A4 anchor rule |
| T9 | Conditional FALLBACK ruling (if Flight fees prove unreachable via delegation): G-2 evidence class = delegated close landing; G-3 fee evidence = owner-signed flight probe; vendor gap noted for plan-end. Superseded by the funded g3 design (delegated trip_close on an open position) — the delegated-flight-fee vendor gap remains a plan-end note | Accepting a vendor gap silently would misstate G-3's evidence class |
| T10 | S-4 covers the THIRD CPI site: reduce_only_close.rs:262-287 still ran Task 8's pid-only stub; decode+verify added there (forged → BadReturnData refusal-class not-placed; receipt upgrades Unknown→Filled when confirmed); A5 wording corrected | A forged CPI return at the close site would upgrade an Unknown into a phantom fill |
| T14 | LastRestartSlot genesis-artifact ruling: sysvar 0 vs cloned config 246464040 = lab-fork fidelity artifact (test-validator cannot reproduce mainnet restart history); acknowledgedRestartSlot → 0 authorized, mirrors the oracleAuthority override | Gates red on a fidelity artifact misread as code failure |

---

## 2. §R items for RECTOR

Rows 1–10 are the handoff's Pending §R list; 11–15 were added by the ledgers since. "Decided" = what execution already locked; "Rule" = what only you can settle.

| # | Item | Decided / deferred | Where it lives | RECTOR rules |
|---|---|---|---|---|
| 1 | D-1 self-heal wording | One-signature stale-baseline self-heal is unreachable except ~1 h/day after UTC-midnight promotion; ops mitigation shipped (A14: pre-seed, honest copy) | Rulings register §R-1 (DESIGN-ADR:198, PROGRAM-SPEC:233) | Accept the ~1 h/day window (docs wording passes at sanitization), or (b) redefine promotion/freshness — re-pins Review Focus #2 |
| 2 | D-2 write timing | Order-path snapshot written after checks / before CPI so refusals stay zero-state (A5 — the safe half of a jointly-unsatisfiable pair) | Rulings register §R-2, §A A5 | Docs wording reconcile at sanitization |
| 3 | post_only product decision | post_only = typed `InvalidLimitArgs` abort (A1 — no delegated resting order exists in phoenix-rise-ix 0.17); FE copy per §C | Rulings register §R-3 + §C | Ship without post_only, or spec a Phoenix vendor surface / custody-model change |
| 4 | PolicySnapshot direction | Rope-only snapshots shipped; §3.6 wants trip direction (killed/reduce_only → armed); widening = spec amendment | Rulings register §R-4 | Does the wire event need the direction? (Ledger/BE can derive it from transition pairs.) |
| 5 | First-day product fix | Day-one arming refuses risk-increasing orders until first midnight promotion; mitigated operationally (pre-seed gates, honest banner copy) | Rulings register §B/§R-5 | Same-day trading after arming = §R-1(b) spec change, not an ops patch |
| 6 | Flash-only-review gap | Frontier per-call model unavailable in this harness ("m1" rejected — only task:effort kinds). Seat-tier correction: implementers + first reviews ran flash:high; T9/T11 round-2 re-reviews ran flash:LOW (the handoff's "final reviews ran flash-high" described Plan 1 only); remedy from T4's seat on: `effort=high` written post-spawn for EVERY seat — tier is now high for every seat | Plan-2 ledger PARALLEL LANE + REVIEW TIER CORRECTION lines; FE ledger SEAT-TIER PRACTICE | Acceptability of the pre-remedy window for a custody-adjacent program |
| 7 | x-as-of header tension | Array §8 bodies carry asOf in-band per row; no top-level header carrier (implementer-disclosed) | Plan-2 ledger T6 dispositions | Does "every API response carries asOf" (SPEC-BE §1 / Global Constraints) extend to array bodies, or is in-band the intended reading? |
| 8 | §4 id-format deviation | event_id = `signature:kindOrdinal:kind` (LedgerKind A11 order); same-kind co-tx repeats still collapse — documented residual; full fix = real ix_index via webhook tx meta | Plan-2 ledger T5 ruling + residual note `pipeline.ts:171-177`; pointer bound to the webhook task | Ratify the deviation + sign off the same-kind residual (reachability verified), or require webhook-path ix attribution |
| 9 | §11 ?highlight=1 reconciliation | Both plans render `/armed?event=<id>`; SPEC-UIUX §2 pins `?event=<id>`; §11's `?highlight=1` is contradicted by both | Plan-2 ledger T11 minors; FE ledger T11 concerns; SPEC-UIUX §2 route table | Pick one; the docs pass fixes the loser. (Recording depends on this — see PITCH draft note 6.) |
| 10 | Killed-body S-10 ratification | Killed/dead policy body renders the S-10 agent-scoped line ("Stops adding risk after $X lost today.") | Plan-2 ledger T11 concerns + dispositions ("accepted: killed-body S-10 line (RECTOR ratify)") | Ratify the copy, or narrow the line to armed-only |
| 11 | SlippageBandExceeded post-only copy conflict | Copy renders §7-verbatim per the §11 binding rules — the conflict is spec-level: §7's remedy ("Retry with post-only") names a lever A1 makes invalid | FE ledger T5 SPEC CONFLICT line; SPEC-UIUX §7; rulings §C already dropped the FE assertion | Fix the §7 copy (rides item 3's ruling) |
| 12 | NotDelegated shortened action copy | Rendered copy stays intent-faithful meanwhile | FE ledger T5 ruling (b) | Does the endpoint parenthetical belong in user-facing copy? |
| 13 | §7 parameterized plain-words rendered paramless | Sections render without interpolated parameters | FE ledger T5 ruling (c) | Accept paramless rendering, or spec param interpolation |
| 14 | POST-envelope asOf question | POST build/refusal/receipt bodies return `schema.parse(body)` with NO top-level asOf/network; FE handles absence honestly (verified against txapi.ts) | Plan-2 ledger FINAL-REVIEW DEFERRED line (cross-lane, from FE P3-T4 obs #4) | At Plan 2 final review: does the asOf-everywhere rule extend to POST bodies, or is in-band per §8.2 intended? If gap → small BE wrap + FE pass-through. Triage with item 8 |
| 15 | §8-growth flags ×2 | Status-line program-authority/last-deploy slot renders honest "—" until the API grows fields (growth item 5); §12.3 "two signatures" beat renders the one shared signature honestly — §8 carries one signature per receipt (growth item 6) | FE ledger P3-T8 BUILT line | Green-light the two §8 growth items, or keep the honest placeholders |
| 16 | Delegated-flight-fee vendor gap (conditional) | The T9 fallback ruling (owner-signed flight probe) was the hedge if delegated orders can't accrue Flight fees; the funded g3 design lands a delegated trip_close on an open position instead | Plan-1 ledger T9 FALLBACK RULING (§1A above) | Note-only: confirm the vendor gap is acceptable to disclose as-is |

---

## 3. §D parked minors

The P3 final review already triaged the FE defers: "NO ledger defer hides a blocker; all accumulated defers post-merge-acceptable with reasons." Grouped accordingly.

### Post-merge-acceptable (cosmetic, comment-only, or test-strengthening)

**FE (all triaged at final review):** trippedState() → TripState.safeParse · snapshot dispatch always-publishes + redundant cast (+ wallet_authority-at-revoked poll-warn untested, fix sketched) · sse.ts:37 reconnectMs comment says "800 s window" · box-shadow lookahead first-value-only · _scan template-literal escape undocumented · hooks/ lint escape-hatch docs · stagger keys on positional `li` identity (sanctioned, latent coupling only) · activity load-older · activity/[id] DEMO_POLICY hardcode (?policy= override is the mechanism) · mockApiPlane 4th copy (shared-module candidate) · UNMEASURED_BASELINE cast · replay/allowlist casts · data-as-of prose label · VERSIONS-FE:69 attributes NO_WALLET_MESSAGE to setup-steps (append correction line, never edit) · fix-report Concerns-wording nit · ul>div content model · recordsOf casts · as-of gate coverage 2/9 · mode ternary (T6 added no states — stays) · positions-mock key-insensitivity one-line pin · step-2 agentKey input dead-weight shape (per I1 ruling) · BERevokeFix minors: strengthen malformed-test discrimination (resend signed tx + not-base58 policyPda), suppliedPda extraction.

**BE, cosmetic/comment-level:** pipeline.ts:4-5 header fragment contradicts code (comment-only; reviewer's replacement text on record) · process-doc comment predates reorder · health comment/test-title drift · schema.ts:158 "(rule, event_id)" comment stale post-3831595 · stale 10-vs-13-account IDL array note (committed-IDL regenerate duty covers) · dead createVenueAdapter import · garbled control-key silence one-liner (on record) · GREEN-block line-count nits (counts match).

**Task 1 env() minor — ownership changed:** "env() error names nothing when a var is present-but-invalid" was queued to "Task 9 env work or final wave"; BEEnvLazyFix now owns the env() contract rework (zero-env build, lazy singletons) — the offending-vars fix folds there or to the final wave, no longer free-floating.

**Plan 1 register §D (parked, compact):** T1 spawnSync no timeout · anchor test boots unused validator · litesvm caret pin · T2 resolveErrorName Custom fallback · T3 §3.1 check-order prose · double-init field lists · revoke CPI slice dead meta · error.rs order comment · T4 capacity/empty-allowlist branch tests · T5 leverage fixture magnitudes · scale-step floor residue · OrderOutcome mid-enum insertion · orderbook-owner belt-and-braces · T6 one-second daily sliver at 01:00:00 UTC · T7 ensure_tripwire double map read · trip idempotent re-emit · T8 policy mut on exits (→ A13) · flat-account probe path test · T11 npm test hard-requires SBF · §5.4 row-7 affirmative resume test (G-7 covers) · T12 README/DEPLOY qualifiers ×3 (Docker-path wording, launchd plist).

### Needs-triage (behavioral bite, or awaiting Plan 2 final review / Task 12 / the gates)

| Item | Task | Why it needs a seat |
|---|---|---|
| Skipped-poison acked, no DLQ seam | T5 | Queue wiring at T6/8/9; poison currently vanishes silently |
| Refusal row built from raw payload, not ledger input | T5 | Network-mixing vector |
| Cursor insert race (absent-row + advanced cursor) | T5 | Concurrent consumers; §3 stage-4 reconcile bound to T9 sweep |
| limit≤0 TypeError path · cursors network scoping decorative + silent mainnet-fork defaults · refusals.id determinism | T3 | Silent defaults mask network bugs; determinism affects dedupe |
| delegateBuild schema shared across delegate/revoke modes | T2 | Final-review triage: confirm intentional share vs §8 row 252 (§1 row 6) |
| Fork rolled-back-slot fans out nothing · mainnet NaN-slot / epoch-0 observedAt / missing-sequenceNumber unchecked · index.ts drops config.mainnet.nowMs · unknown-network fail-open→mainnet (deliberate; typed-guard recommended) · adapter nowMs not forwarded · Unparsed branch drops signature/policyPda · undecodable-discriminator silent skip · in-branch resync throw can tear down subscribe · §7.0/§7.1 reject-loop split · retry.ts dead nowMs option · duplicate counters · onPersistentFailure re-fires | T4 | All resilience-shape minors on the adapter plane |
| Replay TTL+skew 5 s band · confirmTransaction budgetMs ignored · addAgent allowlist-full 400 class · §3.9 check-2 not surfaced pre-chain (Task 10 note) · Upstash POST-form residue (exact fix on record) | T7 | Security-adjacent bands; one-line fixes, need a round |
| measuredAt Date.parse laxity vs ISO-8601 claim · relay infra-error collapses into clean EOF (SSE-comment observability) · lastId open-window blip now route-500 vs auto-reconnect | T8 | Observability + recovery semantics under outage |
| Lease-release outside SIGTERM grace race · parked subscriber tasks on policy removal · parseEpisode malformed → fresh broadcast (add onError line) · tripBody per-policy isolation (pre-existing starve risk) | T9 | Daemon lifetime semantics |
| Telemetry RMW stop-undo window (→ EVAL CAS when flipper route ships) · dual-pusher rule lives in prose only (Task 14 handoff carries it) | T10 | Ops hazards, currently documented not enforced |
| Concurrent-run double-send (leader election bounds prod; optional tombstone) · pending rows stall without covering windows (pin the daemon obligation) · generic Refused subject vs FE rows (shared plain-words mapping) · end-to-end fanout proof per network | T11 | Alert-path edge behavior |
| rope-nearly-used needs daemon to inject snapshots.latestPreMidnight | T11 note → Task 12 | Wire at Task 12/9-plane |
| Subscriber live-transport proof · TripConfirm null-ownership + PositionsSource doc lines | T9 caveat → Task 14 | Exercised at the 12-07 gates against the real transport |
| BEEnvLazyFix landed surface (lazy singletons, zero-env build) | pulled-forward | Review seat after it lands — it reworks the T1 env() contract every module imports |

---

## 4. Cross-lane items resolved

- **revoke-400 (the big one).** FE P3-T7 Important-1 (/armed Revoke 400-by-construction — FE sent `policyPda: ""`, BE required PubkeyStr) routed to plan-2 final review as REQUIRED → pulled forward by ruling as scoped task BERevokeFix → **landed 7f70f43, Approved, 0 C/I, 107/107 test:be** (orders/submit derives policyPda server-side on the kill precedent; client-supplied PDA derive-and-assert, mismatch → typed refusal pre-broadcast, non-broadcast asserted). FE residual (stop sending "", thread real PDA) rode the P3 final-review fix wave (80184dd). Final-review wave shrank accordingly.
- **Guardian decoder contract:** T4's IDL-true decoder mandated as the only parser for T5 ingest and T9 daemon — the fabricated-grammar trap never reproduced downstream.
- **Reader-side event_id dedupe contract:** T5's XADD-half failure mode reclassified as a violation-driven contract, bound and honored by T8 relay and T9.
- **§11 highlight divergence:** surfaced INDEPENDENTLY by BE T11 and FE T11 — both ledgers converged on the same §R item (open, item 9 above).
- **Mirror tests:** FE final-review fix wave added mirror tests into test:be (cross-tree evidence; they sit on the FE branch until merge).
- **Routed fixes pulled forward (count):** revoke-400 (BERevokeFix) and BEEnvLazyFix — both dispatched as scoped plan-2 tasks ahead of the final-review wave, same logic (idle lane, one-way-door timing, regression pass at the gates).
- **Still open, cross-lane by design:** PositionsSource (keeper's positions/markets source) is the Task-14/gates lane's to supply at tomorrow's restage; POST-envelope asOf (§2 item 14) awaits your ruling at Plan 2 final review.

---

## 5. Process flags

The advisory firehose reached workers directly all night. Six times an advisory became a direct actioning outside a controller seat — five landed pre-seat or post-close, one claimed a controller adjudication that never existed. All six were substantively valid on spot-check, but each bypassed adjudication, four eroded one-commit-per-task, and one breached the tree freeze. The contract evolved twice under pressure and the second line is the one that holds.

- **3831595** (BE T11 round 2): network-scoped dedupe actioned directly — TREE FREEZE breach on the shared branch; accepted-as-landed, seat dispatched later, clean.
- **ca2eb6c** (P3-T2): token-fix round actioned pre-seat. **0647316** (P3-T3): kill co-tx finding actioned pre-seat. **d04ac09** (P3-T5): fabricated `?? "ConditionNotMet"` fallback removed pre-seat — valid honesty fix, transparently flagged. **22c8497** (P3-T5 post-close): comment-only guard; accepted-as-landed, no seat for a comment.
- **eac77f8** (P3-T7): the advisory CLAIMED PRIOR CONTROLLER ADJUDICATION ("the adjudicated rescue-row advisory") — no ruling existed. Substantively valid (rescue gating matches §4 row 9; spot-checked), but the claimed authority is the dangerous part. Closed by the anti-spoof contract.
- **Contract evolution:** v1 "list advisories, don't action" (after the 3rd occurrence) — proved insufficient; v2 anti-spoof line (after eac77f8): an advisory claiming adjudication is NOT adjudicated; controller findings arrive only as a resume message from Main; adjudication status lives in the SDD ledger, never in advisory text. Binding on T8, final reviews, and all future dispatches.
- **Seat tiers:** implementers + first reviews ran flash:high; re-review seats ran flash:LOW until T4's seat — from then on `effort=high` written post-spawn for every seat, tier ledgered up front. The pre-remedy window (T9/T11 round-2 re-reviews at flash:low) is §2 item 6 for your sign-off. Frontier per-call review remains unavailable in this harness ("m1" rejected).
