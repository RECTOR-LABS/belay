// tests/be/08-stream.test.ts — Task 8 contract tests: the SSE relay
// (SPEC-BE §3 stage 6, §8 row 11) and the G-7 venue-finding singleton
// (§8 row 13, §13). Hermetic: PGlite + real migrations + the shared
// in-memory Redis Streams seam (tests/be/helpers/mem-stream.ts) — NO live
// Redis, NO fork/RPC/socket contact; the timed gate session owns the real
// measurement, so the GET is pinned null here. Resume semantics:
// `Last-Event-ID` is the Redis stream-ID cursor; frames are LedgerEvent
// payloads parsed against shared/schemas/events.ts (no JSON envelope);
// the forced-close rollover reconnects with the cursor and reconciles the
// missed window through /api/events's cursor contract (Review Focus #3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

import { createCursors, createLedger, type LedgerRepo } from "../../db/repos/ledger.ts";
import { createIngest, upstashStreamClient, type IngestResult, type StreamClient, type StreamEntry } from "../../services/ingest/pipeline.ts";
import { createRelay } from "../../services/relay.ts";
import { createVenueFindingApi } from "../../services/venue-finding.ts";
import { createReadModel } from "../../services/readmodel.ts";
import { decodeGuardianEventLine, guardianEventPayload } from "../../services/venue/guardian-events.ts";
import type { VenueUpdate } from "../../services/venue/types.ts";
import { EventsEnvelope, LedgerEvent } from "../../shared/schemas/events.ts";
import { Schemas } from "../../shared/schemas/api.ts";
import { memStream } from "./helpers/mem-stream.ts";

const FORK = "mainnet-fork";
const POLICY = "Po1icyRe1ay11111111111111111111111111111111";
const NOW = new Date("2026-12-06T03:00:00.000Z");
const TOKEN = "gate-secret";

// Monotonic across ALL ingestN calls in this file — the §7.3 slot guard
// drops any NEW row whose slot regresses the ingest cursor.
let slotTick = 0;

// Real encoded Guardian Refusal event (mandatory reuse: parsing goes
// through the shared BorshCoder decoder — tests/be/04/05 pin the same line).
const REFUSAL_DATA_LINE =
  "Program data: n/fH9veUz7wBYgN4nwVFEoto85/UQi6wgkv10hcwwAKCVT8jZChgjILkOXoSAAAAAAAAAAAAAAA=";

async function freshDb() {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "db/drizzle" });
  return db;
}

function guardianUpdate(payload: Record<string, unknown>, slot: number): VenueUpdate {
  return {
    channel: "guardian_event",
    network: FORK,
    freshness: "live",
    slot,
    at: NOW.toISOString(),
    payload,
  };
}

async function setup() {
  const db = await freshDb();
  const stream = memStream();
  const ingest = createIngest({
    db,
    ledger: createLedger(db),
    cursors: createCursors(db),
    stream,
  });
  return { db, stream, ingest };
}

/** Ingest `n` distinct Refusal events through the real pipeline (distinct signatures, ascending slots). */
async function ingestN(
  ingest: { process(update: VenueUpdate, policyPda: string): Promise<IngestResult> },
  n: number,
  salt = "",
) {
  const streamIds: string[] = [];
  const eventIds: string[] = [];
  const slots: number[] = [];
  for (let i = 1; i <= n; i++) {
    const decoded = decodeGuardianEventLine(REFUSAL_DATA_LINE);
    assert.ok(decoded, "fixture line decodes as a Guardian event");
    const signature = `Re1aySig${salt}${i}${"1".repeat(20)}${i}`;
    const slot = ++slotTick * 100;
    const res = await ingest.process(guardianUpdate(guardianEventPayload(decoded, signature, POLICY), slot), POLICY);
    assert.equal(res.outcome, "written");
    streamIds.push(res.streamId!);
    eventIds.push(res.eventId!);
    slots.push(slot);
  }
  return { streamIds, eventIds, slots };
}

function relayDeps(stream: StreamClient, ledger: LedgerRepo) {
  return {
    stream,
    ledger,
    now: () => NOW,
    network: FORK,
    retryMs: 5000,
    blockMs: 5000,
    pollMs: 5, // hermetic seam returns instantly — small idle sleep keeps the loop responsive
    softCloseMs: 60_000,
  };
}

/** Read `count` SSE frames, then abort (the client hangs up / the relay is torn down). */
async function readFrames(
  res: Response,
  count: number,
  ac: AbortController,
): Promise<{ id: string; data: unknown }[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const seen = new Set<string>();
  const frames: { id: string; data: unknown }[] = [];
  while (frames.length < count) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (const m of buf.matchAll(/id: (\S+)\ndata: (.+?)\n\n/g)) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        frames.push({ id: m[1], data: JSON.parse(m[2]) });
      }
    }
  }
  ac.abort(); // forced close — the relay loop must unwind and close the body
  const tail = await reader.read(); // resolves {done: true} once the relay closes
  assert.equal(tail.done, true, "relay closes the body after the client hangs up");
  return frames;
}

test("stream_replays_from_last_event_id", async () => {
  const { db, stream, ingest } = await setup();
  const ledger = createLedger(db);
  const { streamIds, eventIds, slots } = await ingestN(ingest, 3);
  const relay = createRelay(relayDeps(stream, ledger));

  // Malformed input is class (i) — 400, never a broken stream.
  const noPolicy = await relay.stream("", null, {});
  assert.equal(noPolicy.status, 400);
  const badCursor = await relay.stream(POLICY, "not-a-stream-id", {});
  assert.equal(badCursor.status, 400);

  // Resume: everything strictly AFTER the Last-Event-ID cursor, slot-ascending.
  const ac = new AbortController();
  const res = await relay.stream(POLICY, streamIds[0], { signal: ac.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);

  const frames = await readFrames(res, 2, ac);
  assert.deepEqual(frames.map((f) => f.id), [streamIds[1], streamIds[2]]);
  for (let i = 0; i < 2; i++) {
    // The frame IS the LedgerEvent wire payload — parsed against the shared
    // schema, no JSON envelope.
    const ev = LedgerEvent.parse(frames[i].data);
    assert.equal(ev.eventId, eventIds[i + 1]);
    assert.equal(ev.slot, slots[i + 1]);
    assert.equal(ev.kind, "Refusal");
    assert.ok(ev.receivedAt.endsWith("Z"));
    assert.ok(ev.digestSha256.length === 64);
  }

  // Explicit "0" cursor replays the whole retained stream (§9 Replay).
  const ac0 = new AbortController();
  const all = await readFrames(await relay.stream(POLICY, "0", { signal: ac0.signal }), 3, ac0);
  assert.deepEqual(all.map((f) => f.id), streamIds);
  assert.deepEqual(
    all.map((f) => LedgerEvent.parse(f.data).eventId),
    eventIds,
  );
});

test("stream_resumes_after_forced_close", async () => {
  const { db, stream, ingest } = await setup();
  const relay = createRelay(relayDeps(stream, createLedger(db)));

  // Before the rollover: two events flow to the connected client.
  const first = await ingestN(ingest, 2);
  const ac1 = new AbortController();
  const live = await relay.stream(POLICY, "0", { signal: ac1.signal });
  const got = await readFrames(live, 2, ac1);
  assert.deepEqual(got.map((f) => f.id), first.streamIds);

  // Deployment rollover: the relay is torn down mid-stream (readFrames
  // aborted it). The world keeps moving — two events land while it is down.
  const missed = await ingestN(ingest, 2, "whi1eDown");

  // Gap-fill leg (Review Focus #3): the missed window flows through
  // /api/events's cursor contract — the ledger cursor from the last
  // SSE-delivered event pages exactly the missed events, typed.
  const rm = createReadModel({
    db,
    now: () => NOW,
    equity: async () => ({ equityUsdCents: 0, slot: 400, at: NOW.toISOString(), freshness: "live" }),
    positions: async () => [],
  });
  const gapRes = await rm.events(POLICY, `${first.slots[1]}:${first.eventIds[1]}`, 50);
  assert.equal(gapRes.status, 200);
  const gap = EventsEnvelope.parse(await gapRes.json());
  assert.deepEqual(gap.events.map((e) => e.eventId), missed.eventIds);
  // Exactly the missed window, nothing else: the page is history's tail, so
  // nextCursor is null (FE pages until null — no more history to fill).
  assert.equal(gap.nextCursor, null);

  // Reconnect leg: the client resubscribes with Last-Event-ID — the stream
  // resumes gap-free, delivering exactly the missed window (no replay, no skip).
  const ac2 = new AbortController();
  const resumed = await readFrames(await relay.stream(POLICY, first.streamIds[1], { signal: ac2.signal }), 2, ac2);
  assert.deepEqual(resumed.map((f) => f.id), missed.streamIds);
  assert.deepEqual(
    resumed.map((f) => LedgerEvent.parse(f.data).eventId),
    missed.eventIds,
  );
});

test("venue_finding_null_until_measured", async () => {
  const db = await freshDb();
  let api = createVenueFindingApi({ db, now: () => NOW, ingestToken: TOKEN });

  // Honesty rule (§13): null until measured — never a placeholder value.
  const before = await api.get();
  assert.equal(before.status, 200);
  assert.equal(Schemas.venueFinding.parse(await before.json()), null);
  assert.match(before.headers.get("x-as-of") ?? "", /mainnet-fork/);

  const measurement = {
    oracleAgeSlots: 12,
    venueAcceptedRiskIncrease: false,
    venueAcceptedReduceOnly: true,
    signature: "G7ForkMeasurementSig111111111111111111111111",
    slot: 310000900,
    measuredAt: "2026-12-06T02:45:00.000Z",
  };

  // §13 protection: unconfigured secret fails closed; the POST is server-only.
  const unconfigured = await createVenueFindingApi({ db, now: () => NOW }).ingest(measurement, TOKEN);
  assert.equal(unconfigured.status, 503);
  // An EMPTY configured token is unconfigured (I1): `VENUE_FINDING_INGEST_TOKEN=`
  // in the environment yields "" — the guard must fail closed, never match an
  // empty header open.
  const emptyToken = await createVenueFindingApi({ db, now: () => NOW, ingestToken: "" }).ingest(measurement, "");
  assert.equal(emptyToken.status, 503);
  assert.equal((await api.ingest(measurement, null)).status, 401);
  assert.equal((await api.ingest(measurement, "wrong")).status, 401);
  // Malformed measurement with a valid token is class (i) — 400.
  assert.equal((await api.ingest({ oracleAgeSlots: "many" }, TOKEN)).status, 400);
  assert.equal((await api.ingest({ ...measurement, measuredAt: "not-a-date" }, TOKEN)).status, 400);

  // The measurement stores durably (Neon in production — this test PGlite).
  const posted = await api.ingest(measurement, TOKEN);
  assert.equal(posted.status, 200);
  const ack = Schemas.venueFindingIngest.parse(await posted.json());
  assert.equal(ack.stored, true);
  assert.deepEqual(ack.finding, Schemas.venueFinding.parse(measurement));
  assert.equal(ack.network, FORK);

  const after = await api.get();
  assert.equal(after.status, 200);
  assert.deepEqual(Schemas.venueFinding.parse(await after.json()), Schemas.venueFinding.parse(measurement));

  // Durable (§9): a NEW service instance over the same DB sees it — nothing
  // in function memory (Global Constraints).
  const freshApi = createVenueFindingApi({ db, now: () => NOW, ingestToken: TOKEN });
  const reread = Schemas.venueFinding.parse(await (await freshApi.get()).json());
  assert.ok(reread !== null);
  assert.equal(reread.oracleAgeSlots, 12);

  // Re-measured evidence updates the singleton record (latest wins; measuredAt carries age).
  const updated = {
    ...measurement,
    oracleAgeSlots: 40,
    venueAcceptedRiskIncrease: "unknown" as const,
    measuredAt: "2026-12-06T02:59:00.000Z",
  };
  assert.equal((await api.ingest(updated, TOKEN)).status, 200);
  const latest = Schemas.venueFinding.parse(await (await api.get()).json());
  assert.ok(latest !== null);
  assert.equal(latest.oracleAgeSlots, 40);
  assert.equal(latest.venueAcceptedRiskIncrease, "unknown");
});

/** Deadline race: guards against a pre-fix HANG (the F1 bug delivers no frame, ever).
 * A real timer is the only honest guard here — the failure mode under test is the
 * ABSENCE of an event, so there is no deterministic signal to await (and without a
 * deadline a RED run would stall the suite instead of failing it). */
async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`${what}: timed out after ${ms}ms`)), ms);
  try {
    return await Promise.race([p, promise]);
  } finally {
    clearTimeout(timer);
  }
}

test("events_during_idle_window_are_not_dropped", async () => {
  const { db, stream, ingest } = await setup();
  await ingestN(ingest, 1); // E1: stream id "1-0" — the seam-resolved live anchor
  const ledger = createLedger(db);

  // Simulate the idle window: after the FIRST (empty) poll returns, the world
  // moves — an event lands before the second poll. With a one-time `$`
  // resolution the live connection delivers it; re-resolving `$` per poll
  // re-anchors past it and drops it forever (F1).
  let polls = 0;
  let idleEventId: string | null = null;
  const gapSeam: StreamClient = {
    xadd: (s, f, o) => stream.xadd(s, f, o),
    xread: async (reqs, opts) => {
      polls++;
      const out = await stream.xread(reqs, opts);
      if (polls === 1) {
        const written = await ingestN(ingest, 1, "idleWindow");
        idleEventId = written.eventIds[0];
      }
      return out;
    },
    lastId: (s) => stream.lastId(s),
  };
  const relay = createRelay(relayDeps(gapSeam, ledger));

  const ac = new AbortController();
  const res = await relay.stream(POLICY, null, { signal: ac.signal }); // first connect: no Last-Event-ID
  const frames = await withTimeout(readFrames(res, 1, ac), 2000, "idle-window delivery");
  assert.equal(frames.length, 1);
  assert.equal(
    LedgerEvent.parse(frames[0].data).eventId,
    idleEventId,
    "the event written during the idle window must land on the live connection",
  );
});

test("cancel_stops_the_relay_loop", async () => {
  const { db, stream } = await setup();
  const ledger = createLedger(db);
  let polls = 0;
  // Poll 2 parks at this gate until the test releases it, so cancel lands while
  // the loop is provably mid-cycle; sequencing is event-driven, not wall-clock.
  const parked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const countingSeam: StreamClient = {
    xadd: (s, f, o) => stream.xadd(s, f, o),
    xread: async (reqs, opts) => {
      polls++;
      if (polls === 2) {
        parked.resolve();
        await gate.promise;
      }
      return stream.xread(reqs, opts);
    },
    lastId: (s) => stream.lastId(s),
  };
  const relay = createRelay({ ...relayDeps(countingSeam, ledger), pollMs: 5 });

  // No AbortSignal: the ONLY teardown path is the stream cancel (F2).
  const res = await relay.stream(POLICY, null, {});
  const reader = res.body!.getReader();
  await reader.read(); // preamble delivered — the loop is polling
  await parked.promise; // poll 2 is in-flight and parked: the loop is provably alive
  const before = polls;
  await reader.cancel();
  gate.resolve(); // let the parked poll finish; a loop that misses `open` re-polls forever

  // Negative proof needs ONE real settle: the loop-under-test paces itself with
  // pollMs real timers, and fake timers cannot intercept the relay module's own
  // setTimeout — if the loop survived cancel it re-polls every ~pollMs and `polls`
  // grows past `before`; if fixed it freezes (rare real-timer use, per the rule's
  // integration exception).
  const settle = Promise.withResolvers<void>();
  const t = setTimeout(settle.resolve, 60);
  await settle.promise;
  clearTimeout(t);

  assert.equal(polls, before, "xread call count stops advancing after cancel — the loop exited");
});

test("upstash_xread_targets_flat_command_body", async () => {
  const captured: { url: string; body: string; auth: string | undefined }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    captured.push({
      url: String(url),
      body: String(init?.body),
      auth: (init?.headers as Record<string, string>)?.Authorization,
    });
    return new Response(JSON.stringify({ result: [["events:p1", [["5-0", ["event_id", "e5"]]]]] }), {
      status: 200,
    });
  }) as typeof fetch;
  try {
    const client = upstashStreamClient("https://example.upstash.io", "tok");
    const entries: StreamEntry[] = await client.xread([{ key: "events:p1", id: "4-0" }], { blockMs: 15000 });
    const cmd = JSON.parse(captured[0].body);
    assert.ok(Array.isArray(cmd) && !Array.isArray(cmd[0]), "flat command array, not the /pipeline 2-D form");
    assert.deepEqual(cmd, ["XREAD", "BLOCK", "15000", "STREAMS", "events:p1", "4-0"]);
    assert.deepEqual(entries, [{ id: "5-0", fields: { event_id: "e5" } }]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- coverage campaign (2026-12-06): guardian-event mapping branches ----------
// guardianEventPayload is a PURE mapper: every branch below feeds it a
// hand-built decoded event and pins the consumer-visible payload (typed
// fan-out shape, Unparsed passthrough, null-ability of each field). The
// anchor classes the IDL decode path emits are covered by the fixtures
// above; these pin the mapping's own arms.

test("decode_guardian_event_line — non-data lines and undecodable payloads are null, never throws", () => {
  assert.equal(decodeGuardianEventLine("Program log: hello"), null, "a plain log line is not an event");
  assert.equal(decodeGuardianEventLine("Program data: !!!not-base64!!!"), null, "undecodable payload surfaces null (§7.3)");
  assert.equal(decodeGuardianEventLine("Program data: AAAA"), null, "base64 without a known event discriminator is null");
  const decoded = decodeGuardianEventLine(REFUSAL_DATA_LINE);
  assert.ok(decoded);
  assert.equal(decoded!.name, "Refusal");
});

test("guardian_refusal_mapping_arms — enum shapes, unknown variant, missing slot, details nullability", () => {
  const base = { agent_key: "AgentKey11111111111111111111111111111111111111", slot: 100, details: { market: "SOL-PERP" } };

  // Plain-string reason (some coder versions) maps like the object form.
  const plain = guardianEventPayload({ name: "Refusal", data: { ...base, reason: "StaleBaseline" } }, "sig", POLICY);
  assert.equal(plain.event, "Refusal");
  assert.equal(plain.reason, "StaleBaseline");
  assert.equal(plain.agentKey, base.agent_key, "string agent keys pass through");
  assert.equal(plain.slot, 100);
  assert.equal(plain.details, base.details ?? null);
  assert.equal(plain.policyPda, POLICY);
  assert.equal(plain.signature, "sig");

  // Unknown variant string → Unparsed with the RAW event (never coerced).
  const unknown = guardianEventPayload({ name: "Refusal", data: { ...base, reason: "BrandNewVariant" } }, "sig", POLICY);
  assert.equal(unknown.event, "Unparsed");
  assert.equal(unknown.reason, null);
  const raw = unknown.raw;
  if (typeof raw !== "object" || raw === null || !("data" in raw)) {
    assert.fail("Unparsed carries the raw event for §7.3 re-decode");
  }
  assert.deepEqual(raw.data, { ...base, reason: "BrandNewVariant" }, "the raw event rides along for re-decode");

  // Multi-key object reason (not an Anchor enum shape) → Unparsed.
  const multi = guardianEventPayload({ name: "Refusal", data: { ...base, reason: { A: 1, B: 2 } } }, "sig", POLICY);
  assert.equal(multi.event, "Unparsed");

  // Missing reason entirely → Unparsed.
  const noReason = guardianEventPayload({ name: "Refusal", data: { agent_key: base.agent_key, slot: "100" } }, "sig", POLICY);
  assert.equal(noReason.event, "Unparsed");

  // Known variant but a non-numeric slot → Unparsed.
  const badSlot = guardianEventPayload({ name: "Refusal", data: { ...base, reason: "StaleBaseline", slot: "not-a-number" } }, "sig", POLICY);
  assert.equal(badSlot.event, "Unparsed");

  // Absent details → null details (never undefined on the wire shape).
  const noDetails = guardianEventPayload({ name: "Refusal", data: { ...base, reason: "StaleBaseline", details: undefined } }, "sig", POLICY);
  assert.equal(noDetails.event, "Refusal");
  assert.equal(noDetails.details, null);

  // BN-ish numeric slot (object with valueOf) decodes to a number.
  const bnSlot = guardianEventPayload({ name: "Refusal", data: { ...base, reason: "StaleBaseline", slot: { valueOf: () => 42 } } }, "sig", POLICY);
  assert.equal(bnSlot.event, "Refusal");
  assert.equal(bnSlot.slot, 42, "BN-like slot payloads decode through valueOf");
});

test("guardian_tripped_mapping_arms — both trip kinds, snapshot parsing, unknown kind, missing snapshot", () => {
  const snap = {
    oracle_slot: { valueOf: () => 1000 },
    oracle_age_slots: { value: 3n, valueOf: function () { return Number(this.value); } },
    divergence_bp: { valueOf: () => 120 },
    by: "Kill",
    slot: { valueOf: () => 2000 },
  };
  // ReduceOnly → venue tripwire state, full condition snapshot parsed.
  const reduceOnly = guardianEventPayload({ name: "Tripped", data: { kind: "ReduceOnly", condition_snapshot: snap } }, "sig", POLICY);
  assert.equal(reduceOnly.event, "Tripped");
  assert.equal(reduceOnly.tripState, "reduce_only");
  assert.deepEqual(reduceOnly.conditionSnapshot, { oracleSlot: 1000, oracleAgeSlots: 3, divergenceBp: 120, by: "Kill", slot: 2000 });

  // Killed → killed state.
  const killed = guardianEventPayload({ name: "Tripped", data: { kind: "Killed", condition_snapshot: snap } }, "sig", POLICY);
  assert.equal(killed.tripState, "killed");

  // Unknown kind variant → Unparsed (never a guessed trip state).
  const unknownKind = guardianEventPayload({ name: "Tripped", data: { kind: "Freeze", condition_snapshot: snap } }, "sig", POLICY);
  assert.equal(unknownKind.event, "Unparsed");
  assert.equal(unknownKind.reason, null);

  // Plain-string kind maps too; missing kind → Unparsed.
  const stringKind = guardianEventPayload({ name: "Tripped", data: { kind: "Killed", condition_snapshot: snap } }, "sig", POLICY);
  assert.equal(stringKind.tripState, "killed");
  const noKind = guardianEventPayload({ name: "Tripped", data: { condition_snapshot: snap } }, "sig", POLICY);
  assert.equal(noKind.event, "Unparsed");

  // Non-object snapshot → conditionSnapshot null (no fabricated zeros).
  const noSnap = guardianEventPayload({ name: "Tripped", data: { kind: "Killed", condition_snapshot: "corrupt" } }, "sig", POLICY);
  assert.equal(noSnap.event, "Tripped");
  assert.equal(noSnap.conditionSnapshot, null);
  const absentSnap = guardianEventPayload({ name: "Tripped", data: { kind: "Killed" } }, "sig", POLICY);
  assert.equal(absentSnap.conditionSnapshot, null);
});

test("guardian_passthrough_and_key_normalization — other events carry raw data; PublicKey-shaped keys unwrap", () => {
  // OrderSettled / PolicyTransition / SnapshotWritten pass through named.
  const settled = guardianEventPayload({ name: "OrderSettled", data: { market: "SOL-PERP", notional_usd_cents: "100000" } }, "sig", POLICY);
  assert.deepEqual(settled, { event: "OrderSettled", data: { market: "SOL-PERP", notional_usd_cents: "100000" }, policyPda: POLICY, signature: "sig" });

  // PublicKey-shaped key objects (what Anchor actually decodes) unwrap to base58.
  const pkLike = { toBase58: () => "PkUnwrapped1111111111111111111111111111111111" };
  const withPk = guardianEventPayload({ name: "Refusal", data: { reason: "StaleBaseline", agent_key: pkLike, slot: 5 } }, "sig", POLICY);
  assert.equal(withPk.event, "Refusal");
  assert.equal(withPk.agentKey, "PkUnwrapped1111111111111111111111111111111111");

  // A key object whose toBase58 is not callable → null agentKey (typed shape keeps).
  const brokenPk = { toBase58: 42 };
  const broken = guardianEventPayload({ name: "Refusal", data: { reason: "StaleBaseline", agent_key: brokenPk, slot: 5 } }, "sig", POLICY);
  assert.equal(broken.agentKey, null);

  // Non-string non-object key (number) → null.
  const numeric = guardianEventPayload({ name: "Refusal", data: { reason: "StaleBaseline", agent_key: 42, slot: 5 } }, "sig", POLICY);
  assert.equal(numeric.agentKey, null);

  // A NaN numeric slot → Unparsed (asNumber refuses non-finite).
  const nanSlot = guardianEventPayload({ name: "Refusal", data: { reason: "StaleBaseline", agent_key: "a", slot: Number.NaN } }, "sig", POLICY);
  assert.equal(nanSlot.event, "Unparsed");
});
