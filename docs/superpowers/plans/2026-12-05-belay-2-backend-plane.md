# Belay Plan 2 — Backend Plane (API, Ledger, Daemon Keeper, Alerts)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement SPEC-BE end to end — the 16-endpoint API contract with Zod-parsed responses, the Neon event ledger with idempotent ingest, the always-on Daemon (subscriber, keeper, Pyth pusher), and honest-copy alert fan-out to Discord/Telegram — so `/api/health` is green and the frozen judge path is servable.

**Architecture:** Next.js 16 App Router on Vercel Functions (Fluid, `iad1`, `maxDuration 800` on streaming routes) for API; a Vercel Daemon for the always-on venue-socket subscriber + keeper + (fork-only) Pyth pusher; Neon as the only durable store (event ledger, policies, refusals, snapshots, cursors, deliveries); Upstash Redis for streams, dedupe locks, price snapshots; Vercel Queues for fan-out (QStash as the DLQ); Helius as the one deliberate external RPC. Server-side program calls via `@ellipsis-labs/rise 0.13.0`; the Anchor program from Plan 1 is consumed through its generated IDL + TS client.

**Tech Stack:** Next.js 16, TypeScript, Drizzle ORM (Neon — the Nuntius precedent, `09-lab-assets-inventory.md`), Zod, Upstash Redis client, Vercel Queues/QStash, `@ellipsis-labs/rise 0.13.0`, Helius SDK.

**Spec:** `docs/SPEC-BE.md` is the spec of record (§1 provider contracts + limits/costs, §3 pipeline, §4 data model + closed enums, §5 domain model, §6 typed outcomes, §7 venue adapter, §8 API contract + §8.1 taxonomy + §8.2 receipts, §9 durability rows, §10 failure modes, §13 security incl. the S-2 amendment and the G-7 finding placeholder); `docs/PROGRAM-SPEC.md` §3–§6 for instruction/signer surface; `docs/SPEC-UIUX.md` §11 for alert copy; `docs/DESIGN-ADR.md` ADR-10 (single-key single-provider). This plan pins files, names, schemas, tests.

**Precondition:** Plan 1 merged (IDL + generated client exist; `infra/fork` runs; gates evidence path known).

## Global Constraints

- Region `iad1` everywhere (Vercel Functions, Neon region `aws-us-east-1`, Upstash iad1 instance); `maxDuration = 800` on every streaming route.
- State ONLY in Neon + Redis — nothing durable in function memory or local disk (S-13/spec §9). Ledger identity `(signature, ix_index)` UNIQUE, `INSERT … ON CONFLICT (event_id) DO NOTHING`.
- At-least-once upstream (webhooks, queues, Daemon) ⇒ dedupe on insert; rendering/effects idempotent; every scheduled job leader-elected via Redis `SET NX EX`, ack after DB commit.
- Every API response validates against a shared Zod schema (SPEC-BE §1) and carries `asOf: {slot?, at?}`; fork data carries `network: "mainnet-fork"`. Domain outcomes are HTTP 200 with `outcome: refused|pending|unknown` (taxonomy §8.1) — only malformed input is 4xx.
- API-side caller auth for risk-increasing builds: typed **signed order-intent** — agent signs the canonical intent message with its allowlisted key; verify against the on-chain allowlist with a 60 s replay window (gate decision, SPEC-BE §8). Owner builds carry the wallet-session context.
- Honesty: no venue-side stale-oracle assertion anywhere; `/api/venue-finding` returns `null` until the Day-1 fork measurement writes it. Alert copy from SPEC-UIUX §11 verbatim ("stops adding risk after $X lost today" family).
- Secrets via per-repo `.env` symlinked to `~/Documents/secret/belay/.env` (gitignored); `.env.example` carries NAMES only. RPC keys server-side only; never in Daemon images.
- Repo rules: 2-space indent, no TODO/FIXME/HACK, no AI attribution, one commit per task, tests per task.

## Review Focus

1. **Duplicate webhook/queue delivery** must produce exactly one ledger row (dedupe key) and exactly one alert — pinned in Task 5's `duplicate_delivery_is_one_row`.
2. **Daemon kill -9 mid-`trip_close`** must leave no half-sent transaction and re-evaluate safely on restart — pinned in Task 9's `crash_mid_trip_close_is_safe`.
3. **SSE through deploy rollover** (old deployment closed at `maxDuration`) — client-visible as reconnect-with-cursor catching up via `/api/events` gap-fill — pinned in Task 8's `stream_resumes_after_forced_close`.
4. **A refusal arriving before the order's ledger event** (venue fast-path race) must still render coherently — cursor ordering by slot, not arrival — pinned in Task 6's `out_of_order_events_sort_by_slot`.
5. **Fork/mainnet data bleed** — a row written against the fork must never satisfy a mainnet query — pinned in Task 3's `network_field_unmixes_rows`.

---

### Task 1: App scaffold + provider wiring

**Files:**
- Create: `app/layout.tsx`, `app/page.tsx` (stub), `app/api/health/route.ts` (stub), `shared/schemas/` (empty), `db/` (empty), `drizzle.config.ts`, `.env.example` (names only), `vercel.json` (region, cron stubs)
- Test: `tests/be/01-scaffold.test.ts`

**Interfaces:**
- Produces: `env()` Zod-parsed config (fails fast on missing names, per SPEC-BE §1 list); `/api/health` returning `{ledgerLag, daemonHeartbeat, cursorLag, freshness}` shape (values stubbed `unknown` until Task 9).

- [ ] **Step 1: Failing test** — health route returns the §8 shape; `env()` throws naming the missing var when `DATABASE_URL` absent.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement scaffold + Drizzle config. **Step 4:** PASS. **Step 5:** Commit — `feat: backend scaffold with provider contracts (iad1, 800s)`.

### Task 2: Shared Zod schemas + closed enums

**Files:**
- Create: `shared/schemas/enums.ts`, `shared/schemas/api.ts` (one schema per §8 endpoint response), `shared/schemas/events.ts`
- Test: `tests/be/02-schemas.test.ts`

**Interfaces:**
- Produces: `Schemas.state/positions/rope/events/refusals/rescue/venueFinding/health/…` exactly matching SPEC-BE §8 bodies (including `agreement: agree|disagrees`, `ttl.assumptions`, `baseline.fresh`); enum unions verbatim from §4 (`delegate_state`, `trip_state`, `risk_class`, `outcome`, `refusal_reason` §6 list, `margin_health`, `freshness`, `delivery_state`).

- [ ] **Step 1: Failing tests** — each schema parses its §8 example object and rejects a wrong enum value (e.g. `trip_state: "paused"` fails).
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement from SPEC-BE §8 verbatim. **Step 4:** PASS. **Step 5:** Commit — `feat: zod schemas and closed enums (SPEC-BE §4, §8)`.

### Task 3: Neon schema + ledger repository

**Files:**
- Create: `db/schema.ts` (drizzle: `policies`, `events`, `refusals`, `snapshots`, `order_records`, `cursors`, `deliveries` per SPEC-BE §4, all with `network` + `slot` + `created_at`), `db/repos/ledger.ts`, `drizzle/` migrations
- Test: `tests/be/03-ledger.test.ts` (against a disposable Neon branch or local Postgres — implementer's call, recorded)

**Interfaces:**
- Produces: `ledger.insert(event)` (idempotent by `event_id`), `ledger.page(policy, cursor, limit)`, `ledger.bySlotRange(policy, from, to)` (slot-ordered); `cursors.get/set(stream, entity)`.

- [ ] **Step 1: Failing tests** — `insert_is_idempotent` (same `event_id` twice → one row); `network_field_unmixes_rows` (Review Focus #5: fork row invisible to mainnet query); `page_is_slot_ordered`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: neon schema and idempotent ledger repository (SPEC-BE §4)`.

### Task 4: Venue adapter — dual-mode behind one interface

**Files:**
- Create: `services/venue/types.ts` (the interface both modes implement), `services/venue/phoenix-api-adapter.ts` (mainnet: Phoenix WS `traderState`/`marketStatsV2` + REST resync per SPEC-BE §7), `services/venue/fork-rpc-adapter.ts` (fork: Solana WS logs/account subscription on `FORK_RPC_URL` decoding Phoenix + Guardian program events; margin/positions via Hawkeye view reads over RPC through the Rise SDK — there is no Phoenix WS/REST on the fork), `services/venue/index.ts` (selected by `network`), `services/venue/fixtures/ws-transcripts.json` (recorded messages, both modes)
- Test: `tests/be/04-adapter.test.ts` (replayed transcripts per mode, no live calls)

**Interfaces:**
- Produces: `VenueAdapter` = `subscribe(policy)` → async-iterable typed updates with `slot` + `sequenceNumber`; `resync(policy)`; `marginView(policy)`; freshness classification `live|delayed|stale` + `VenueReadStale` per §6 — identical surface for both modes (Tasks 5/6/9 consume the interface, never the mode).

- [ ] **Step 1: Failing tests** — `handshake_and_slots_checked` (missing `slot` parks freshness=stale + triggers resync); `sequence_gap_triggers_resync`; `ttl_cache_respected`; `stale_read_flagged_not_fabricated`; `fork_adapter_decodes_guardian_refusal_events` (from logs fixture); `fork_adapter_margin_via_hawkeye_read`; `mode_selected_by_network`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: dual-mode venue adapter (phoenix-api + fork-rpc) with orientation and ttl controls (SPEC-BE §7)`.

### Task 5: Ingest pipeline → ledger → Redis Stream

**Files:**
- Create: `services/ingest/pipeline.ts`, `services/ingest/consumer.ts` (queue consumer), `services/ingest/refusal-ingest.ts` (parses program `Refusal`/`Tripped`/`SnapshotWritten`/`OrderSettled` events from tx + logs)
- Test: `tests/be/05-ingest.test.ts`

**Interfaces:**
- Consumes: Task 4 adapter, Task 3 ledger. Produces: `ingest.onEvent(cb)`; Redis Stream `events:{policy}` entries; refusal rows written from program events (slot-guarded, §7.3); `duplicate_delivery_is_one_row` invariant.

- [ ] **Step 1: Failing tests** — `slot_guard_drops_reorged_writes`; `duplicate_delivery_is_one_row` (Review Focus #1); `refusal_event_becomes_refusal_row_and_stream_entry`; `cursor_never_regresses`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: idempotent ingest pipeline with refusal first-class rows`.

### Task 6: Read-model APIs — state, positions, rope, events, refusals

**Files:**
- Create: `app/api/state/route.ts`, `app/api/positions/route.ts`, `app/api/rope/route.ts`, `app/api/events/route.ts`, `app/api/refusals/route.ts`
- Test: `tests/be/06-readmodel.test.ts`

**Interfaces:**
- Consumes: Tasks 2/3/4/5. Produces: five GET endpoints per §8 verbatim (margin-health via §5.2 thresholds; ttl via §5.3 per-second formula; agreement both legs per §5.1 rule rendering `disagrees`).

- [ ] **Step 1: Failing tests** — one per endpoint asserting the §8 example body (fixture-fed) + `out_of_order_events_sort_by_slot` (Review Focus #4) + `agreement_disagrees_renders_both_values`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: read-model endpoints (SPEC-BE §8 GETs)`.

### Task 7: Transaction APIs — account, delegate, orders, policy, rescue, kill

**Files:**
- Create: `app/api/account/route.ts` (GET by authority), `app/api/account/build/route.ts` (POST — SPEC-FE §4 row 16), `app/api/delegate/build/route.ts`, `app/api/orders/build/route.ts`, `app/api/orders/submit/route.ts`, `app/api/policy/route.ts`, `app/api/rescue/route.ts`, `app/api/kill/route.ts`, `services/order-intent.ts` (canonical intent message + verify + replay window), `services/tx-submit.ts` (Helius submit + §8.2 receipt)
- Test: `tests/be/07-txapi.test.ts` (intent signing with a test keypair; submission mocked at the RPC edge)

**Interfaces:**
- Consumes: Plan 1 IDL client; Task 2 schemas. Produces: build endpoints returning `{transactionBase64, preflightChecks[], signers[]}`; typed in-body refusals (`AlreadyDelegated`, `TraderAccountExists`, `NotDelegated`, refusal-class §6); receipt `{signature, slot, landedSlot, postState}`; rescue = `close` only (top-up renders as direct owner→Phoenix hint — SPEC-BE §8).

- [ ] **Step 1: Failing tests** — `order_intent_signature_verified_against_allowlist` (valid → builds; unknown key → `UnauthorizedAgent`); `intent_replay_window_enforced` (same intent twice inside 60 s → second refused); `delegate_build_creates_policy_and_delegate_tx` (unsigned tx decodes with the two instructions); `kill_owner_only_in_body`; `rescue_topup_is_never_an_endpoint` (404/422 class per §8.1(i)).
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: transaction APIs with signed order-intent auth (S-1 shadow)`.

### Task 8: SSE stream + venue-finding

**Files:**
- Create: `app/api/stream/route.ts` (Redis Stream → SSE relay, `Last-Event-ID` resume, `retry:` hint), `app/api/venue-finding/route.ts` (GET null-until-recorded + POST ingest from gate evidence — server-only)
- Test: `tests/be/08-stream.test.ts`

**Interfaces:**
- Produces: SSE per §8 row 11/13 semantics; venue-finding shape `{oracleAgeSlots, venueAcceptedRiskIncrease, venueAcceptedReduceOnly, signature, slot, measuredAt} | null`.

- [ ] **Step 1: Failing tests** — `stream_replays_from_last_event_id`; `stream_resumes_after_forced_close` (Review Focus #3: close the relay mid-stream, reconnect, gap-filled from `/api/events` cursor); `venue_finding_null_until_measured`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: sse relay with cursor resume and venue-finding endpoint (G-7 finding)`.

### Task 9: Daemon — subscriber, keeper, leader election, crash safety

**Files:**
- Create: `daemon/index.ts` (entry: subscriber + keeper + pusher jobs), `daemon/subscriber.ts`, `daemon/keeper.ts` (hourly `snapshot_equity` per active policy; `trip_close` evaluation ≤ 5 s; reconcile cron per §9), `daemon/leader.ts` (Redis `SET NX EX`), `Dockerfile` (Daemon image; env at runtime)
- Test: `tests/be/09-keeper.test.ts` (simulated clock; crash injection)

**Interfaces:**
- Consumes: Tasks 4–7. Produces: keeper semantics per §9 rows (SIGTERM 30 s grace; idempotent jobs; ack after DB commit; `crash_mid_trip_close_is_safe`).

- [ ] **Step 1: Failing tests** — `hourly_snapshot_written_with_keeper_writer`; `trip_close_evaluated_within_5s_when_armed`; `leader_election_single_worker` (two instances → one runs); `crash_mid_trip_close_is_safe` (Review Focus #2); `subscriber_resumes_from_cursor_after_restart`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: daemon keeper and subscriber with leader election (SPEC-BE §9)`.

### Task 10: Pyth pusher Daemon job (fork-only)

**Files:**
- Create: `daemon/pyth-pusher.ts` (port of Plan 1 `infra/fork/pyth-pusher` to the Daemon runtime; control state in Redis `pusher:{state, last_slot}`)
- Test: `tests/be/10-pusher.test.ts`

**Interfaces:**
- Consumes: Task 9 runtime. Produces: stop/resume control the API/UI reads for the truthful G-7 exercise display (SPEC-BE §9 Fork-RPC paragraph).

- [ ] **Step 1: Failing tests** — `publishes_on_fork_rpc_only` (refuses when `network != mainnet-fork`); `stop_control_freezes_and_status_reports`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: fork pyth pusher with redis control state`.

### Task 11: Alerts — honest-copy fan-out with delivery receipts

**Files:**
- Create: `services/alerts/fanout.ts` (Discord + Telegram sinks; deep-link to `/activity/[id]?event=<id>`), `services/alerts/rules.ts` (refusal, rope-nearly-used, trip, killed, margin-threshold per PRD Phase 0), `db/repos/delivery.ts`
- Test: `tests/be/11-alerts.test.ts` (mock sinks)

**Interfaces:**
- Produces: delivery rows `{channel, message_id, dedupe_key: (rule, event_id), sent_at, acked_at, state}` per §4; copy from SPEC-UIUX §11 verbatim (assert the S-10 strings in tests); sink 429 backoff, message stays `pending` until acked (§9).

- [ ] **Step 1: Failing tests** — `refusal_alert_copy_matches_specuiux_verbatim`; `dedupe_key_prevents_double_alert` (same event twice → one message); `deep_link_targets_event`; `sink_429_stays_pending_then_retries`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: honest-copy alert fan-out with delivery receipts (Nuntius invariants)`.

### Task 12: Gate evidence → API + reconcile cron + health truth

**Files:**
- Modify: `app/api/health/route.ts` (real values: ledger lag, daemon heartbeat, cursor lag, freshness), `app/api/venue-finding/route.ts` (load `infra/fork/gates/evidence/g7.json` when network = fork-day1), `vercel.json` crons (reconcile per §9)
- Test: `tests/be/12-health.test.ts`

**Interfaces:**
- Produces: `/api/health` truthful (heartbeat from Daemon's Redis pulse); venue-finding served from the recorded G-7 finding; cron diffing cursors vs chain (§9 row).

- [ ] **Step 1: Failing tests** — `health_reports_real_lag_after_ingest` (fixture ingest → lag < bound); `venue_finding_serves_recorded_finding`; `reconcile_cron_catches_missed_cursor`.
- [ ] **Step 2: Run** — FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5:** Commit — `feat: truthful health, venue-finding service, reconcile cron`.

## Self-Review

1. **Spec coverage:** SPEC-BE §3 pipeline → T4–T5; §8 all 16 endpoints → T6–T8 (+T12 venue-finding POST); §9 rows → T9; §10 failure modes asserted inside T4–T9 tests; §13 S-1 shadow → T7; Solflare Notifications stays OUT (PRD U-1/decision 6 — Telegram/Discord only). Signer keys never in Daemon images (§1 Secrets) — T9 Dockerfile review line.
2. **Step scan:** one writable thing per step; bodies only where a signature doesn't determine them (intent canonicalization in T7).
3. **Type consistency:** schema names = §4 enums; endpoint paths = §8; receipt fields = §8.2.
4. **Review Focus:** all five pinned (T5, T9, T8, T6, T3).
5. **Proportion:** signatures + test names; bodies only for intent canonicalization and SSE relay loop.
