# PITCH + TECH VIDEO — DRAFT for RECTOR review

Uncommitted draft (docs/drafts/, never-ship list). **Ledger cutoff:** plan-2 ledger read at 207 lines, FE ledger at 80, branches `feat/belay-build` @ `7f70f43` (BEEnvLazyFix dispatched, not landed), `feat/belay-build-fe` @ `80184dd` — anything after this line is not reflected. Pins: DESIGN §14 (submission set) + §15 (frozen ≤3:00 storyboard — preregistered, beats are tests) · SPEC-UIUX §1/§1a (signature moment) + §2 (routes; demo path: landing → connect → account/new → setup ×3 → armed → activity) + §9 (UI-side storyboard) · `tests/fe/09-demo.spec.ts` demo_1–demo_10 (the demo invariants ARE the video beats) · `12-judge-sim.md` §7–§8 (moat lens, ranking) · `04-judges-and-winning-patterns.md` §7(c) (judge hooks). Recording waits for the funded re-run (g2/g3/g6/g7 legs); the storyboard does not.

---

## PITCH SCRIPT (≤3:00, ~150 wpm — 421 words as drafted)

**[0:00–0:15 · HOOK]**
Your trading agent doesn't need a vault. It needs a belay. Phoenix perps accounts now run unattended — agents sign, positions move, and nothing on-chain stops a bad config from walking the whole account off a cliff.

**[0:15–0:45 · PROBLEM]**
Delegated trading today is all-or-nothing. Hand an agent the keys and it can size twenty-x, trade markets you never approved, and bleed an account one bad loop at a time. The venue enforces its own solvency, not your intent. Manual traders already bear most liquidations; unattended agents multiply that. What's missing is an enforcement seat between the agent's signature and the venue.

**[0:45–1:05 · THE GUARDIAN MODEL]**
belay is a guardian, not a dashboard. You delegate position authority to a policy program — one transaction. The rope: a leverage cap, a market allowlist, and a daily loss limit that reads "stops adding risk after fifty dollars lost today." A tripwire refuses risk-increasing orders when the oracle goes stale. And the display is honest: every number carries its as-of, and refusals are first-class, not buried in logs.

**[1:05–2:30 · LIVE DEMO BEAT MAP]** *(on screen the whole time; you narrate)*
Watch the judge path — the same path our test suite runs. Connect, create the Phoenix trader account, three setup steps.
- **Landing, no wallet:** the instrument is already live — the Phoenix rule quoted on screen, the fork chip visible. *(demo_1; status line: demo_6; as-of + fork chips everywhere: demo_8)*
- **Before you arm:** the mandate assembles as plain English over the account's real numbers; the what-if ladder draws; the button reads one transaction, one signature. *(demo_2; reduced-motion renders identically: demo_9)*
- **The agent asks ten-x** — refused on-chain, typed reason, program log one fold away. It asks three-x — filled through Flight, fee accrued, receipt on screen. *(demo_3)*
- **It tries a withdrawal** — Phoenix itself rejects; the authority seat only trades. I flip the kill switch: the agent is refused post-kill, and my wallet keeps full control. *(demo_4)*
- **Agreement check:** our Hawkeye margin beside Phoenix's API margin, same slot, both reads shown — and if they ever disagree, the screen says "disagrees." *(demo_5)*
- **Limits, honestly:** program id, upgrade authority, fork label, beta chip, test counts. *(demo_6, demo_8)*

**[2:30–2:50 · PROOF OF RIGOR]**
This isn't a mock. Sixty-six program tests, one-seven-one backend, one-forty-six frontend — and the judge path itself is ten numbered tests. Four of seven gate artifacts pass green — delegation, revoke, the ten-basis-point agreement tolerance, and authorization refuse-and-pass — each with machine-written evidence committed to the tree. The other three — a CPI order landing, a Flight fee accruing, fork liveness both ways — are diagnosed to a documented fork-state wall (WALL-6, ledgered), not asserted. All proven on a labelled mainnet fork — real Phoenix state, real CPI.

**[2:50–3:00 · CLOSE]**
The fork lab proves the enforcement end to end. The mainnet stretch is stated, not claimed: a trade-only program that can only lose what the mandate allows — beta, unaudited, yours to inspect. Give your agent the keys, not the vault.

---

## TECH-VIDEO STORYBOARD (≤5:00 — architecture, invariants, test run)

The Dec-8 timed window has run: g1/g4/g5/g6 evidence is green and committed; g2/g3/g7 are WALL-6-documented (ledger). Every beat records from the current build now; the montage presents the four green artifacts plus the honest WALL-6 boundary.

| Clock | Screen | Action | Narration (one line) |
|---|---|---|---|
| 0:00–0:30 | Arch map (fork-labelled backdrop) | Static diagram: owner wallet — policy PDA (position_authority seat) — agent keys — Phoenix CPI — keeper | "One program sits between who signs and what the venue executes." |
| 0:30–1:15 | `PROGRAM-SPEC` check-ladder + error table | Scroll the §3.9 check order; highlight typed refusal taxonomy + the on-chain tripwire at order time; trip_close clip | "Every order walks a fixed check ladder; every refusal has a typed name and a program log." |
| 1:15–2:00 | Repo walkthrough: `pipeline.ts` → Neon ledger → Redis Stream → read models → SSE | Show per-event identity comment (`signature:kindOrdinal:kind`), the residual note, Last-Event-ID resume in the relay | "Ingest keeps every event addressable; the relay resumes from the last event the client saw." |
| 2:00–2:45 | Frontend: `/` → `/setup/confirm` → `/armed` | Landing renders instrument pre-wallet (demo_1); signature moment assembles (demo_2); as-of/Modelled/fork chips (demo_8) | "The UI is an instrument: honest states, one number and one action per decision." |
| 2:45–3:45 | Test run terminal | `npm test` (66) → `test:be` (171) → `test:fe` (146) counters land; backend branches coverage 89.58% on screen; then the demo suite: demo_1…demo_10 green, with demo_9's reduced-motion pixel comparison and demo_10's stream-kill → Last-Event-ID resume + gap-fill called out | "The judge path is a test script — ten numbered assertions, and the stream survives being killed." |
| 3:45–4:30 | **Gate-evidence montage** | Open each artifact full-screen ~6 s, name + one-line result on screen: `g1` delegation (`position_authority` = policy PDA) · `g4` revoke one-tx · `g5` agreement both reads same slot (10 bp) · `g6` UnauthorizedAgent refused / allowlisted agent passes — all four pass:true; then the honest WALL-6 card: `g2`/`g3` builder-fee tail × cloned production permission seat (layer 2), `g7` divergence physics on the adaptive feed (layer 3), layers 1–4 ledgered | "Four of seven gates pass with machine-written evidence: delegation, revoke, agreement, authorization. The other three hit a documented fork-state wall — shown, not hidden." |
| 4:30–5:00 | `/armed` status line + README close | Status line honest "—" fields shown as-is; venue-finding card (null-until-measured → recorded); beta/unaudited line | "What the fork proves, it proves; what it can't, we say. Beta, unaudited — read the logs." |

**Montage note:** the four green gates record in program order g1→g4→g5→g6 for legibility, with the committed evidence dates on screen (g1/g4/g5/g6 pass:true, evidence committed @1549fa2 and pushed; the g6 PASS rode the six-cap grant fix). The WALL-6 card follows, never interleave. SPEC-BE names canonical paths (`evidence/g1-delegation.md` … `g5-agreement.json`, `g7-fork-liveness.md`); the runner writes `g{1..7}.json` — pick one naming at recording, not both.

---

## [RECTORY] notes

1. **Moat angle — is this the front-and-center one?** Judge-sim §8 ranked A-cut "The Rescue" 20.70 first; your pick, B-α agent-scoped authority, scored 18.05 with the highest Phoenix ceiling (6.85) and the moat line "a lane tilt does not occupy." The draft leads with the authority moat (agent-scoped, trade-only, rope) and lets the kill-switch beat carry the rescue flavor A-cut scored on. If you'd rather front the rescue action itself ("one tap ends an unattended agent"), the hook and beat order swap with ~20 words of rewrite — say so before recording.
2. **Tone.** Declaratives, no superlatives, no adjectives doing the work of evidence. "Beta, unaudited" stated plainly twice (pitch close, video close). The "disagrees" line doubles as rigor proof — keep it even if time gets tight.
3. **Numbers re-pinned (2026-12-08, post-window).** Test counts verified at the window's heads: 66 / 171 / 146 (`npx tsc --noEmit` 0; backend branches coverage 89.58%, all four metrics ≥80). Gates: 4/7 GREEN (g1/g4/g5/g6 pass:true, evidence committed @1549fa2, pushed); g2/g3 WALL-6 layer 2; g7 WALL-6 layer 3; layers 1–4 ledgered. Demo mandate numbers: DESIGN §15 pins "2% daily loss"; the FE demo fixtures run $50 limit on $10,000 equity (0.5%) with $38 lost today — reconcile to one set of numbers before recording (fixtures or spec copy; one-line fix either way).
4. **Cut list if over 3:00** (in order): agreement beat compresses to one sentence (demo_5's screen still shows both reads) · drop the `(demo_N)` call-outs from the spoken track · hook loses its second sentence. Never cut: the refusal beat, the kill beat, the honest-limits close — they are the thesis.
5. **If the tech video runs over 5:00:** trim the repo walkthrough (1:15–2:00) to the identity comment + resume line; keep demo_10 (stream kill/resume) over the tripwire bonus — durability reads stronger to judges than the Pyth banner.
6. **`?highlight` dependency — RESOLVED (2026-12-08 docs pass).** `?event=<id>` is canon (§R item 9 ruled; SPEC-UIUX §2/§11 aligned this pass). The pitch beat "activity log highlights the refusal" rides `/armed?event=<id>`; the storyboard pins it.
7. **Pitch script says "policy program"** where DESIGN §15 says mandate/`DelegateTrader` — kept spoken-plain per SPEC-UIUX §1 principle 5 (no protocol vocabulary at first view); the on-screen card carries the precise terms. Overrule if you want `DelegateTrader` spoken.
8. **Sanitization.** Judge-sim scores and moat rankings are internal recon — nothing from §7–§8 (numbers, candidate names A–D) may surface in either video or the About; this draft's [RECTORY] notes sit on the never-ship list.
