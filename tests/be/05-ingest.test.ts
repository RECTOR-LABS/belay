// tests/be/05-ingest.test.ts — Task 5 contract tests: the ingest pipeline
// (SPEC-BE §3 stages 2–3, §9 durability). Ledger dedupe on insert drives
// stream fan-out (duplicate delivery = exactly one ledger row AND one
// stream entry, Review Focus #1); refusal rows are slot-guarded (§7.3,
// A-4) with ids derived from the paired ledger event_id; cursors never
// regress (A-2, compare-and-set monotonic by slot). Hermetic: PGlite + real
// migrations + an in-memory Redis Streams seam — NO live Redis, NO
// credentials (controller ruling mirroring Task 3's DB ruling); the
// production client targets the real XADD/XREAD surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { count, eq } from "drizzle-orm";

import { createLedger, createCursors } from "../../db/repos/ledger.ts";
import { events, refusals } from "../../db/schema.ts";
import { createIngest, upstashStreamClient } from "../../services/ingest/pipeline.ts";
import { memStream } from "./helpers/mem-stream.ts";
import { createConsumer } from "../../services/ingest/consumer.ts";
import { guardianLedgerKind, refusalFromGuardianPayload } from "../../services/ingest/refusal-ingest.ts";
import { decodeGuardianEventLine, guardianEventPayload } from "../../services/venue/guardian-events.ts";
import type { VenueUpdate } from "../../services/venue/types.ts";
import { LedgerKind } from "../../shared/schemas/enums.ts";

const FORK = "mainnet-fork";
const POLICY = "Po1icy111111111111111111111111111111111111";
const REFUSAL_SIG = "F0rkRefusa1Sig1111111111111111111111111111111111111";

// Real encoded Guardian Refusal event from the recorded fork transcript
// (tests/be/04-adapter.test.ts decodes the same line) — mandatory reuse:
// parsing goes through the shared BorshCoder decoder, never a second one.
const REFUSAL_DATA_LINE =
  "Program data: n/fH9veUz7wBYgN4nwVFEoto85/UQi6wgkv10hcwwAKCVT8jZChgjILkOXoSAAAAAAAAAAAAAAA=";

function decodedRefusal() {
  const decoded = decodeGuardianEventLine(REFUSAL_DATA_LINE);
  assert.ok(decoded, "fixture line decodes as a Guardian event");
  return guardianEventPayload(decoded, REFUSAL_SIG, POLICY);
}

async function freshDb() {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "db/drizzle" });
  return db;
}

// In-memory Redis Streams seam: shared helper (tests/be/helpers/mem-stream.ts),
// same contract as the production client — append to a capped stream, entries
// addressable by an id (§9: Redis Stream IDs are the resume cursor, not a ledger).
function guardianUpdate(payload: Record<string, unknown>, overrides: Partial<VenueUpdate> = {}): VenueUpdate {
  return {
    channel: "guardian_event",
    network: "mainnet-fork",
    freshness: "live",
    slot: payload.slot as number,
    at: "2026-12-06T00:00:00.000Z",
    payload,
    ...overrides,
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

test("slot_guard_drops_reorged_writes", async () => {
  const { db, stream, ingest } = await setup();

  const first = await ingest.process(guardianUpdate(decodedRefusal()), POLICY);
  assert.equal(first.outcome, "written");
  assert.equal((await db.select({ n: count() }).from(events))[0].n, 1);
  assert.equal((await db.select({ n: count() }).from(refusals))[0].n, 1);
  assert.equal(stream.entries(`events:${POLICY}`).length, 1);

  // A reorged write: an UNSEEN event resurfacing at an OLDER slot (§7.3
  // slot monotonicity, A-4 stored slots never decrease per entity). Known
  // redeliveries are handled BEFORE this guard (existence-first, R2-F1) —
  // this guard is for NEW rows only.
  const reorged = guardianUpdate(
    { ...decodedRefusal(), signature: "F0rkReorgSig111111111111111111111111111111111111111", slot: 310000099 },
    { slot: 310000099 },
  );
  const second = await ingest.process(reorged, POLICY);
  assert.equal(second.outcome, "stale_slot", "older-slot write must be dropped");
  assert.equal((await db.select({ n: count() }).from(events))[0].n, 1, "no second ledger row");
  assert.equal((await db.select({ n: count() }).from(refusals))[0].n, 1, "no second refusal row");
  assert.equal(stream.entries(`events:${POLICY}`).length, 1, "no second stream entry");
});

test("duplicate_delivery_is_one_row", async () => {
  const { db, stream, ingest } = await setup();

  const first = await ingest.process(guardianUpdate(decodedRefusal()), POLICY);
  assert.equal(first.outcome, "written");

  // At-least-once delivery (§3 stage 2 / A-3): the SAME event redelivered —
  // queue retry or adapter replay — lands exactly once everywhere.
  const again = await ingest.process(guardianUpdate(decodedRefusal()), POLICY);
  assert.equal(again.outcome, "duplicate", "ledger insert returns false ⇒ duplicate");
  assert.equal((await db.select({ n: count() }).from(events))[0].n, 1, "ONE ledger row");
  assert.equal((await db.select({ n: count() }).from(refusals))[0].n, 1, "ONE refusal row");
  assert.equal(stream.entries(`events:${POLICY}`).length, 1, "ONE stream entry — no XADD on duplicate");

  // Same invariant through the queue consumer path (Task 6/8/9 entry).
  const consumer = createConsumer({ ingest, policyPda: POLICY });
  const r1 = await consumer.handle(guardianUpdate(decodedRefusal()));
  const r2 = await consumer.handle(guardianUpdate(decodedRefusal()));
  assert.equal(r1.outcome, "duplicate");
  assert.equal(r2.outcome, "duplicate");
  assert.equal((await db.select({ n: count() }).from(events))[0].n, 1);
  assert.equal(stream.entries(`events:${POLICY}`).length, 1);
});

test("refusal_event_becomes_refusal_row_and_stream_entry", async () => {
  const { db, stream, ingest } = await setup();

  const seen: unknown[] = [];
  ingest.onEvent((e) => seen.push(e));

  const result = await ingest.process(guardianUpdate(decodedRefusal()), POLICY);
  assert.equal(result.outcome, "written");

  // Ledger row: identity (signature, ix) with the program-emitted kind.
  const ledgerRows = await db.select().from(events);
  assert.equal(ledgerRows.length, 1);
  const eventId = ledgerRows[0].eventId;
  assert.equal(ledgerRows[0].signature, REFUSAL_SIG);
  assert.ok(LedgerKind.safeParse(ledgerRows[0].kind).success, "kind is from the closed union");
  assert.equal(ledgerRows[0].kind, "Refusal");
  assert.equal(ledgerRows[0].network, FORK);

  // First-class refusal row (FR-14): id derives from the paired ledger
  // event_id (deterministic — the at-least-once dedupe key).
  const rows = await db.select().from(refusals).where(eq(refusals.policyPda, POLICY));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, `refusal:${eventId}`);
  assert.equal(rows[0].signature, REFUSAL_SIG);
  assert.equal(rows[0].reason, "StaleBaseline");
  assert.equal(rows[0].agentKey, "7bc2QmXEt4QmmKhaQhGXFzfCKdvbPu5r3bUqW9P6DCxH");
  assert.equal(rows[0].slot, 310000100);
  assert.equal(rows[0].network, FORK);

  // Stream entry on events:{policy} for the SSE relay (§3 stage 6).
  const entries = stream.entries(`events:${POLICY}`);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].fields.event_id, eventId);
  assert.equal(entries[0].fields.kind, "Refusal");
  assert.equal(entries[0].fields.network, FORK);
  assert.equal(entries[0].fields.slot, "310000100");

  // onEvent fires once, after the DB commit.
  assert.equal(seen.length, 1);

  // refusalFromGuardianPayload is the shared builder — deterministic id.
  const rebuilt = refusalFromGuardianPayload(decodedRefusal(), eventId);
  assert.ok(rebuilt);
  assert.equal(rebuilt.id, `refusal:${eventId}`);
});

test("cursor_never_regresses", async () => {
  const { db, ingest } = await setup();
  const cursorsRepo = createCursors(db);

  await ingest.process(guardianUpdate(decodedRefusal()), POLICY);
  const after = await cursorsRepo.get(`ingest:${POLICY}`, "events");
  assert.equal(after?.lastSlot, 310000100);

  // A delayed/regressed write attempt can never move the cursor back
  // (A-2: compare-and-set, monotonic by slot).
  await ingest.advanceCursor(`ingest:${POLICY}`, "events", 310000050, 0);
  assert.equal((await cursorsRepo.get(`ingest:${POLICY}`, "events"))?.lastSlot, 310000100);

  await ingest.advanceCursor(`ingest:${POLICY}`, "events", 310000200, 0);
  assert.equal((await cursorsRepo.get(`ingest:${POLICY}`, "events"))?.lastSlot, 310000200);
});

test("upstash_xadd_targets_flat_command_body", async () => {
  // Production seam contract (controller ruling: NO credentials here — the
  // client is stubbed at fetch): the REST single-command form is a FLAT
  // array `["XADD", key, "MAXLEN", "~", N, "*", ...fields]`; the 2-D form
  // is /pipeline and would error on XADD.
  const calls: { url: string; body: string; auth: string | undefined }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      body: String(init?.body),
      auth: (init?.headers as Record<string, string>)?.Authorization,
    });
    return new Response(JSON.stringify({ result: "1710-0" }), { status: 200 });
  }) as typeof fetch;
  try {
    const client = upstashStreamClient("https://example.upstash.io", "tok");
    const id = await client.xadd("events:p1", { event_id: "e1", kind: "Refusal" }, { maxlen: 1000 });
    assert.equal(id, "1710-0");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.upstash.io");
  assert.equal(calls[0].auth, "Bearer tok");
  const cmd = JSON.parse(calls[0].body);
  assert.ok(Array.isArray(cmd) && !Array.isArray(cmd[0]), "flat command array, not the /pipeline 2-D form");
  assert.deepEqual(cmd.slice(0, 6), ["XADD", "events:p1", "MAXLEN", "~", "1000", "*"]);
  assert.deepEqual(cmd.slice(6), ["event_id", "e1", "kind", "Refusal"]);
});

test("co_tx_events_keep_distinct_ledger_ids", async () => {
  // C1: one tx emitting MULTIPLE program events (order(): SnapshotWritten
  // + OrderSettled; kill(): PolicyTransition + Tripped) must land TWO
  // ledger rows + TWO stream entries — never a mislabeled duplicate.
  const { db, stream, ingest } = await setup();
  const SIG = "F0rkOrderSig111111111111111111111111111111111111111";
  const u = (event: string, slot: number) =>
    guardianUpdate({ event, signature: SIG, slot }, { slot });

  const a = await ingest.process(u("SnapshotWritten", 310000200), POLICY);
  const b = await ingest.process(u("OrderSettled", 310000200), POLICY);
  assert.equal(a.outcome, "written");
  assert.equal(b.outcome, "written", "second co-tx event must NOT be a duplicate");
  assert.notEqual(a.eventId, b.eventId);
  assert.equal((await db.select({ n: count() }).from(events))[0].n, 2);
  assert.equal(stream.entries(`events:${POLICY}`).length, 2);

  // kill() pair on one signature: PolicyTransition + Tripped.
  const c = await ingest.process(u("PolicyTransition", 310000201), POLICY);
  const d = await ingest.process(u("Tripped", 310000201), POLICY);
  assert.equal(c.outcome, "written");
  assert.equal(d.outcome, "written");
  assert.notEqual(c.eventId, d.eventId);
  assert.equal((await db.select({ n: count() }).from(events))[0].n, 4);
  assert.equal(stream.entries(`events:${POLICY}`).length, 4);
});

test("redelivery_completes_the_refusal_write", async () => {
  // I1: duplicate ledger insert must still complete the remaining stages —
  // a delivery that lost the refusal write after the ledger commit (crash
  // between stages) is redelivered and the idempotent refusal write no-ops
  // in. Simulated by pre-inserting ONLY the ledger row, then processing.
  const { db, ingest } = await setup();
  const ledger = createLedger(db);
  await ledger.insert({
    eventId: `${REFUSAL_SIG}:2:Refusal`, // ixIndex = LedgerKind ordinal
    signature: REFUSAL_SIG,
    ixIndex: 2,
    policyPda: POLICY,
    slot: 310000100,
    kind: "Refusal",
    payload: { reason: "StaleBaseline" },
    digestSha256: "bb".repeat(32),
    network: FORK,
  });

  const result = await ingest.process(guardianUpdate(decodedRefusal()), POLICY);
  assert.equal(result.outcome, "duplicate");
  const rows = await db.select().from(refusals).where(eq(refusals.policyPda, POLICY));
  assert.equal(rows.length, 1, "redelivery completes the refusal row");
  assert.equal(rows[0].id, `refusal:${REFUSAL_SIG}:2:Refusal`);
});

test("setIfGreater_advances_conditionally_and_inserts_absent", async () => {
  // I2: SQL-conditional advance — one UPDATE … WHERE last_slot < :slot, so
  // interleaved concurrent consumers cannot regress the cursor (A-2); the
  // absent row inserts.
  const { db } = await setup();
  const cursorsRepo = createCursors(db);
  assert.equal(await cursorsRepo.setIfGreater("s", "e", 300, 1), true, "absent row inserts");
  assert.equal((await cursorsRepo.get("s", "e"))?.lastSlot, 300);
  assert.equal(await cursorsRepo.setIfGreater("s", "e", 200, 1), false, "older advance no-ops");
  assert.equal((await cursorsRepo.get("s", "e"))?.lastSlot, 300);
  assert.equal(await cursorsRepo.setIfGreater("s", "e", 400, 1), true, "newer advance lands");
  assert.equal((await cursorsRepo.get("s", "e"))?.lastSlot, 400);
});

test("orphaned_refusal_completes_after_cursor_advanced", async () => {
  // R2-F1 exact scenario: first delivery commits the ledger row but loses
  // the refusal write (no ack) → a higher-slot event advances the cursor →
  // redelivery of the original. Existence-first: the KNOWN event skips the
  // slot guard and completes idempotently — refusal row lands, no
  // duplicate ledger row. (The refusal-write failure is simulated by
  // pre-inserting the ledger row alone, then advancing the cursor via a
  // higher-slot event, then redelivering.)
  const { db, ingest } = await setup();
  const ledger = createLedger(db);
  await ledger.insert({
    eventId: `${REFUSAL_SIG}:2:Refusal`, // ixIndex = LedgerKind ordinal
    signature: REFUSAL_SIG,
    ixIndex: 2,
    policyPda: POLICY,
    slot: 310000100,
    kind: "Refusal",
    payload: { reason: "StaleBaseline" },
    digestSha256: "cc".repeat(32),
    network: FORK,
  });

  // Higher-slot event advances the cursor past the refusal's slot.
  const later = await ingest.process(
    guardianUpdate({ event: "Tripped", signature: "F0rkTrippedSig111111111111111111111111111111111111", slot: 310000200 }, { slot: 310000200 }),
    POLICY,
  );
  assert.equal(later.outcome, "written");

  // Redelivery of the orphaned refusal: NOT stale_slot — it completes.
  const result = await ingest.process(guardianUpdate(decodedRefusal()), POLICY);
  assert.notEqual(result.outcome, "stale_slot", "known redelivery must skip the slot guard");
  assert.equal(result.outcome, "duplicate");
  const rows = await db.select().from(refusals).where(eq(refusals.policyPda, POLICY));
  assert.equal(rows.length, 1, "redelivery completes the orphaned refusal row");
  assert.equal(rows[0].id, `refusal:${REFUSAL_SIG}:2:Refusal`);
  // No duplicate ledger row; the reorg guard still applies to NEW rows.
  assert.equal((await db.select({ n: count() }).from(events))[0].n, 2);
});

// --- coverage campaign (2026-12-06): pipeline guards + upstash client arms ---
// Observable pipeline behavior: skip classes never touch state, the network
// default binds mainnet-fork, and the production Upstash REST client's
// command construction + error ladder (hermetic via a stubbed fetch).

test("pipeline_skip_classes — unknown kind, non-number slot, and empty signature never touch state", async () => {
  const db = await freshDb();
  const ingest = createIngest({ db, ledger: createLedger(db), stream: memStream() });
  const valid = decodedRefusal();

  // An event name outside the closed LedgerKind union → skipped (§7.3).
  const unknownKind = await ingest.process(guardianUpdate({ ...valid, event: "WhateverEvent" }, { slot: 100 }), POLICY);
  assert.equal(unknownKind.outcome, "skipped");

  // A non-number slot → skipped before any cursor/ledger work (the queue
  // frame is type-erased, so the guard faces whatever the wire carried).
  const badSlotUpdate = guardianUpdate(valid, { slot: 100 }) as unknown as { slot: unknown };
  badSlotUpdate.slot = "not-a-slot";
  const badSlot = await ingest.process(badSlotUpdate as VenueUpdate, POLICY);
  assert.equal(badSlot.outcome, "skipped");

  // An empty signature → skipped (Layer-1 identity needs the signature).
  const noSig = await ingest.process(guardianUpdate({ ...valid, signature: "" }, { slot: 100 }), POLICY);
  assert.equal(noSig.outcome, "skipped");

  const rows = await db.select({ n: count() }).from(events);
  assert.equal(rows[0].n, 0, "skipped classes leave the ledger untouched");
});

test("pipeline_network_defaults — an update without a network field binds mainnet-fork", async () => {
  const db = await freshDb();
  const ingest = createIngest({ db, ledger: createLedger(db), stream: memStream() });
  const update = guardianUpdate(decodedRefusal(), { slot: 100 });
  delete (update as { network?: string }).network; // production queue frames may omit it
  const res = await ingest.process(update, POLICY);
  assert.equal(res.outcome, "written", "the default network keeps the row forking-scoped");
  const row = await db.select().from(events).where(eq(events.eventId, res.eventId!));
  assert.equal(row[0].network, "mainnet-fork");
});

test("upstash_client_error_ladder — HTTP failure, error body, and stream parsing arms", async () => {
  const realFetch = globalThis.fetch;
  const client = upstashStreamClient("https://cache.example", "tok");
  try {
    // XADD: non-OK REST response throws with the command name.
    globalThis.fetch = (async () => new Response("boom", { status: 503 })) as typeof fetch;
    await assert.rejects(client.xadd("s", { k: "v" }), /Upstash XADD failed: 503/);

    // XADD: REST 200 with an error body (no result id) throws too.
    globalThis.fetch = (async () => Response.json({ error: "wrong arity" })) as typeof fetch;
    await assert.rejects(client.xadd("s", { k: "v" }), /Upstash XADD error: wrong arity/);

    // XREAD: non-OK response.
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    await assert.rejects(client.xread([{ key: "s", id: "0" }]), /Upstash XREAD failed: 500/);

    // XREAD: error body.
    globalThis.fetch = (async () => Response.json({ error: "no such stream" })) as typeof fetch;
    await assert.rejects(client.xread([{ key: "s", id: "0" }]), /Upstash XREAD error: no such stream/);

    // XREAD: null result (nothing new) → empty entries.
    globalThis.fetch = (async () => Response.json({ result: null })) as typeof fetch;
    assert.deepEqual(await client.xread([{ key: "s", id: "0" }]), []);

    // XREAD: entries for a DIFFERENT key than requested → no entries leak.
    globalThis.fetch = (async () =>
      Response.json({ result: [["other-stream", [["1-1", ["k", "v"]]]]] })) as typeof fetch;
    assert.deepEqual(await client.xread([{ key: "s", id: "0" }]), [], "entries from other streams never leak");

    // XREAD: a matching stream parses flat [field, value, …] pairs back.
    globalThis.fetch = (async () =>
      Response.json({ result: [["s", [["2-1", ["eventId", "e1", "kind", "Refusal"]]]]] })) as typeof fetch;
    const entries = await client.xread([{ key: "s", id: "0" }]);
    assert.deepEqual(entries, [{ id: "2-1", fields: { eventId: "e1", kind: "Refusal" } }]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("upstash_client_requires_env — constructing without URL/token throws, naming the vars", () => {
  assert.throws(() => upstashStreamClient(undefined, undefined), /Missing UPSTASH_REDIS_REST_URL\/TOKEN/);
});

test("refusal_payload_arms — non-Refusal and shape-broken payloads never fabricate refusal rows", () => {
  const full = {
    event: "Refusal",
    reason: "StaleBaseline",
    agentKey: "Agent1111111111111111111111111111111111111",
    slot: 100,
    signature: "sig",
    policyPda: POLICY,
    details: { market: "SOL-PERP" },
  };
  const row = refusalFromGuardianPayload(full, "sig:2:Refusal");
  assert.equal(row!.id, "refusal:sig:2:Refusal");
  const details = row!.detailsJson;
  if (typeof details !== "object" || details === null || !("market" in details)) {
    assert.fail("refusal details must ride along as an object");
  }
  assert.equal((details as Record<string, unknown>).market, "SOL-PERP", "details ride along");

  // Absent details → null (never undefined on the row).
  assert.equal(refusalFromGuardianPayload({ ...full, details: undefined }, "x")!.detailsJson, null);

  // Non-Refusal events → no refusal row.
  assert.equal(refusalFromGuardianPayload({ event: "Tripped", tripState: "killed" }, "x"), null);

  // Broken shape (any non-string/non-number field) → null, never a partial row.
  for (const broken of [
    { ...full, agentKey: 42 },
    { ...full, reason: null },
    { ...full, slot: "100" },
    { ...full, signature: 42 },
    { ...full, policyPda: null },
  ]) {
    assert.equal(refusalFromGuardianPayload(broken as Record<string, unknown>, "x"), null);
  }

  // Unknown event names stay outside the closed LedgerKind union.
  assert.equal(guardianLedgerKind("BrandNewEvent"), null);
  assert.equal(guardianLedgerKind("Refusal"), "Refusal");
});
