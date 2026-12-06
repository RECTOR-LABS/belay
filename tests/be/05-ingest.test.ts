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
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { count, eq } from "drizzle-orm";
import { BN, BorshCoder } from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";

import { createLedger, createCursors } from "../../db/repos/ledger.ts";
import { events, orderRecords, policies, refusals, snapshots } from "../../db/schema.ts";
import { createIngest, upstashStreamClient } from "../../services/ingest/pipeline.ts";
import { memStream } from "./helpers/mem-stream.ts";
import { createConsumer } from "../../services/ingest/consumer.ts";
import { guardianLedgerKind, refusalFromGuardianPayload } from "../../services/ingest/refusal-ingest.ts";
import { decodeGuardianEventLine, guardianEventPayload } from "../../services/venue/guardian-events.ts";
import { createReadModel } from "../../services/readmodel.ts";
import { VenueReadStale } from "../../services/venue/types.ts";
import { guardianIdl } from "../../services/tx-build.ts";
import { SOL_PERP_MARKET } from "../../shared/registry.ts";
import { Schemas } from "../../shared/schemas/api.ts";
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

// --- final-review I-2 fix wave: the §4 materialization plane ------------------
// Before this plane the domain tables had NO writer: every read-model GET 404
//'d for a product-created policy, order_records was dead schema, and order-
// path SnapshotWritten events never reached `snapshots`. These tests drive
// the REAL wire shapes — Anchor-encoded event bytes through the shared IDL
// decoder — so the materializer is proven against BN numerics, PublicKey
// fields and enum variants, never a hand-typed shadow of the payload.

function encodeGuardianEvent(name: string, data: Record<string, unknown>): string {
  const disc = createHash("sha256").update(`event:${name}`).digest().subarray(0, 8);
  const body = Buffer.from(new BorshCoder(guardianIdl() as never).types.encode(name, data as never));
  return Buffer.concat([disc, body]).toString("base64");
}

function eventPayload(name: string, data: Record<string, unknown>, signature: string): Record<string, unknown> {
  const line = `Program data: ${encodeGuardianEvent(name, data)}`;
  const decoded = decodeGuardianEventLine(line);
  assert.ok(decoded, `${name} encodes and decodes through the shared IDL decoder`);
  return guardianEventPayload(decoded, signature, POLICY);
}

// Deterministic real pubkeys for event bytes (base58-valid: borsh encoding
// requires PublicKey inputs; the fake POLICY string is not a curve point).
const EVENT_OWNER = Keypair.fromSeed(createHash("sha256").update("belay-t5-event-owner").digest()).publicKey;
const EVENT_AGENT = Keypair.fromSeed(createHash("sha256").update("belay-t5-event-agent").digest()).publicKey;
const CREATE_TRANSITION_DATA = {
  action: { CreatePolicyAndDelegate: {} },
  previous: null,
  new: {
    max_leverage: 5,
    max_slippage_bp: 500,
    daily_loss_limit_usd_cents: new BN(50_000), // $500.00 (§4 units: cents)
    markets_allowlist: [new PublicKey(SOL_PERP_MARKET)],
  },
  owner: EVENT_OWNER,
};

test("policy_transition_materializes_policies_and_the_read_model_serves_it", async () => {
  // The reviewer's exact 404, now green: a policy created through the
  // product's own delegate flow exists only as a PolicyTransition event
  // until the materialization plane writes the `policies` row — the §8 read
  // plane (GET /api/state, /api/rope) must serve it afterwards.
  const { db, ingest } = await setup();
  const SIG = "F0rkCreateSig1111111111111111111111111111111111111";
  const payload = eventPayload("PolicyTransition", CREATE_TRANSITION_DATA, SIG);
  const res = await ingest.process(guardianUpdate(payload, { slot: 310_000_100 }), POLICY);
  assert.equal(res.outcome, "written");

  const rm = createReadModel({
    db,
    now: () => new Date("2026-12-06T12:00:00.000Z"),
    equity: async () => ({ equityUsdCents: 181_000, slot: 310_000_120, at: "2026-12-06T12:00:00.000Z", freshness: "live" }),
    positions: async () => {
      throw new VenueReadStale("venue position feed unwired");
    },
  });
  const state = await rm.state(POLICY);
  assert.equal(state.status, 200, "product-created policy is readable (was the reviewer's 404)");
  const stateBody = Schemas.state.parse(await state.json());
  assert.equal(stateBody.policy.delegate_state, "policy_pda");
  assert.equal(stateBody.tripState, "armed");
  assert.equal(stateBody.rope.maxLeverage, 5);
  assert.equal(stateBody.rope.maxSlippageBp, 500);
  assert.equal(stateBody.rope.dailyLossLimitUsd, 500);
  assert.deepEqual(stateBody.rope.markets, [SOL_PERP_MARKET]);
  assert.equal(stateBody.ownerStatusLine, "Stops adding risk after $500 lost today.");
  const rope = await rm.rope(POLICY);
  assert.equal(rope.status, 200, "GET /api/rope serves the materialized rope");

  // A later transition (Kill) updates the row's trip_state via the same
  // upsert — the daemon's keeper policies() now tracks the policy too.
  const killData = { ...CREATE_TRANSITION_DATA, action: { Kill: {} }, previous: CREATE_TRANSITION_DATA.new };
  await ingest.process(
    guardianUpdate(
      guardianEventPayload(decodeGuardianEventLine(`Program data: ${encodeGuardianEvent("PolicyTransition", killData)}`)!, `${SIG}K`, POLICY),
      { slot: 310_000_101 },
    ),
    POLICY,
  );
  const rows = await db.select().from(policies);
  assert.equal(rows.length, 1, "transitions upsert one row per policy");
  assert.equal(rows[0].tripState, "killed");
  assert.equal(rows[0].ownerWallet, EVENT_OWNER.toBase58());
});

test("tripped_event_updates_trip_state_without_fabricating_rows", async () => {
  const { db, ingest } = await setup();
  const SIG = "F0rkCreateSig1111111111111111111111111111111111111";
  await ingest.process(guardianUpdate(eventPayload("PolicyTransition", CREATE_TRANSITION_DATA, SIG), { slot: 310_000_100 }), POLICY);
  // The kill tx's second event (kill: PolicyTransition + Tripped): Tripped
  // carries no owner, so it updates trip_state and NEVER inserts a row.
  await ingest.process(guardianUpdate({ event: "Tripped", tripState: "killed", conditionSnapshot: null, policyPda: POLICY, signature: `${SIG}T` }, { slot: 310_000_101 }), POLICY);
  const rows = await db.select().from(policies);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tripState, "killed");

  // A trip for a policy with no row materializes nothing (never fabricated).
  await ingest.process(guardianUpdate({ event: "Tripped", tripState: "reduce_only", conditionSnapshot: null, policyPda: "Ghost1111111111111111111111111111111111111", signature: "GhostSig11111111111111111111111111111111111111" }, { slot: 310_000_102 }), "Ghost1111111111111111111111111111111111111");
  assert.equal((await db.select().from(policies)).length, 1, "no owner in Tripped → no fabricated policy row");
});

test("snapshot_written_lands_a_snapshots_row", async () => {
  // S-11: the order path's inline snapshot write (writer=order_path) reaches
  // the `snapshots` table — before I-2 only keeper hourly rows existed.
  const { db, ingest } = await setup();
  const SIG = "F0rkSnapSig11111111111111111111111111111111111111";
  const payload = eventPayload(
    "SnapshotWritten",
    { equity_usd_cents: new BN(185_000), taken_at: new BN(1_765_000_000), slot: new BN(310_000_200), writer: { OrderPath: {} } },
    SIG,
  );
  const res = await ingest.process(guardianUpdate(payload, { slot: 310_000_200 }), POLICY);
  assert.equal(res.outcome, "written");
  const rows = await db.select().from(snapshots);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].policyPda, POLICY);
  assert.equal(rows[0].equityUsdCents, 185_000);
  assert.equal(rows[0].writer, "order_path");
  assert.equal(rows[0].signature, SIG);
  assert.equal(rows[0].slot, 310_000_200);
  assert.equal(rows[0].takenAt.toISOString(), "2025-12-06T05:46:40.000Z"); // taken_at: seconds UTC

  // At-least-once redelivery: idempotent on the §4 dedupe key
  // (network, policy, slot, writer) — still exactly one row.
  const again = await ingest.process(guardianUpdate(payload, { slot: 310_000_200 }), POLICY);
  assert.equal(again.outcome, "duplicate");
  assert.equal((await db.select().from(snapshots)).length, 1);
});

test("order_settled_lands_an_order_record", async () => {
  // §4 order lifecycle identity: OrderSettled writes the receipt the §8.2
  // fixed field set mirrors — order_records stores what the receipt says
  // (A8: side/notional verbatim; consumers key by risk_class).
  const { db, ingest } = await setup();
  const SIG = "F0rkOrderSig111111111111111111111111111111111111111";
  const payload = eventPayload(
    "OrderSettled",
    {
      policy_pda: EVENT_OWNER, // real bytes; the row keys by subscription context
      agent_key: EVENT_AGENT,
      market: new PublicKey(SOL_PERP_MARKET),
      side: { Long: {} },
      notional_usd_cents: new BN(100_000),
      risk_class: { RiskIncreasing: {} },
      outcome: { Filled: {} },
      refusal_reason: null,
      slot: new BN(310_000_205),
      landed_slot: new BN(310_000_206),
    },
    SIG,
  );
  const res = await ingest.process(guardianUpdate(payload, { slot: 310_000_205 }), POLICY);
  assert.equal(res.outcome, "written");
  const rows = await db.select().from(orderRecords);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].signature, SIG);
  assert.equal(rows[0].policyPda, POLICY);
  assert.equal(rows[0].agentKey, EVENT_AGENT.toBase58());
  assert.equal(rows[0].market, SOL_PERP_MARKET);
  assert.equal(rows[0].side, "Long");
  assert.equal(rows[0].notionalUsdCents, 100_000);
  assert.equal(rows[0].riskClass, "risk_increasing");
  assert.equal(rows[0].outcome, "filled");
  assert.equal(rows[0].landedSlot, 310_000_206);

  // Duplicate delivery: one row (§4 PK = signature), never a second.
  const again = await ingest.process(guardianUpdate(payload, { slot: 310_000_205 }), POLICY);
  assert.equal(again.outcome, "duplicate");
  assert.equal((await db.select().from(orderRecords)).length, 1);

  // Cancel sentinel (A8): risk_class Cancel, side Long, notional 0 —
  // stored verbatim, never derived.
  const cancel = eventPayload(
    "OrderSettled",
    {
      policy_pda: EVENT_OWNER,
      agent_key: EVENT_AGENT,
      market: new PublicKey(SOL_PERP_MARKET),
      side: { Long: {} },
      notional_usd_cents: new BN(0),
      risk_class: { Cancel: {} },
      outcome: { Filled: {} },
      refusal_reason: null,
      slot: new BN(310_000_207),
      landed_slot: new BN(310_000_208),
    },
    `${SIG}C`,
  );
  await ingest.process(guardianUpdate(cancel, { slot: 310_000_207 }), POLICY);
  const cancelRows = await db.select().from(orderRecords);
  assert.equal(cancelRows.length, 2);
  assert.equal(cancelRows[1].riskClass, "cancel");
  assert.equal(cancelRows[1].side, "Long", "A8 sentinel side");
  assert.equal(cancelRows[1].notionalUsdCents, 0);
});

test("stale_transitions_never_regress_the_policies_row — slot-conditional upsert", async () => {
  // Advisory-fix regression coverage: the reconcile sweep replays every
  // swept event NEWEST-FIRST (rpcSignatureSweep order) with the slot guard
  // bypassed, and at-least-once redelivery re-runs known events — so an
  // older PolicyTransition arriving after a newer one must never clobber
  // the mutable row the keeper and GET /api/state read (create@100 replayed
  // after kill@200 would otherwise re-arm a killed policy and reset the
  // slot to 100). The upsert is slot-conditional (setWhere updated_slot <=
  // :slot) and action-conditional (trip_state moves only on Kill/Rearm,
  // delegate_state only on Create/RevokeDelegation).
  const { db, ingest } = await setup();
  const CREATE_SIG = "F0rkCreateSig1111111111111111111111111111111111111";
  const KILL_SIG = "F0rkKillSig111111111111111111111111111111111111111";
  const createPayload = eventPayload("PolicyTransition", CREATE_TRANSITION_DATA, CREATE_SIG); // rope max_leverage 5
  const killData = {
    ...CREATE_TRANSITION_DATA,
    action: { Kill: {} },
    new: { ...CREATE_TRANSITION_DATA.new, max_leverage: 7 }, // distinct rope so resets are visible
  };
  const killPayload = eventPayload("PolicyTransition", killData, KILL_SIG);

  // Chronological: create@100 → kill@200.
  await ingest.process(guardianUpdate(createPayload, { slot: 310_000_100 }), POLICY);
  await ingest.process(guardianUpdate(killPayload, { slot: 310_000_200 }), POLICY);
  const afterKill = (await db.select().from(policies))[0];
  assert.equal(afterKill.tripState, "killed");
  assert.equal(afterKill.updatedSlot, 310_000_200);
  assert.equal(afterKill.maxLeverage, 7);

  // Known-path redelivery of the OLDER create (reconcile re-drive order):
  // the whole conflict-update must no-op — trip_state, rope and slot stay.
  const redelivered = await ingest.process(guardianUpdate(createPayload, { slot: 310_000_100 }), POLICY);
  assert.equal(redelivered.outcome, "duplicate");
  const afterStaleCreate = (await db.select().from(policies))[0];
  assert.equal(afterStaleCreate.tripState, "killed", "stale create replay never re-arms");
  assert.equal(afterStaleCreate.updatedSlot, 310_000_200, "stale replay never regresses updated_slot");
  assert.equal(afterStaleCreate.maxLeverage, 7, "stale replay never resets the rope");

  // Newest-first FIRST sweep over an absent row (the reconcile shape):
  // kill@200 inserts, create@100 conflicts and no-ops.
  await db.delete(policies);
  await ingest.process(guardianUpdate(killPayload, { slot: 310_000_200 }), POLICY);
  await ingest.process(guardianUpdate(createPayload, { slot: 310_000_100 }), POLICY);
  const newestFirst = (await db.select().from(policies))[0];
  assert.equal(newestFirst.tripState, "killed");
  assert.equal(newestFirst.updatedSlot, 310_000_200);

  // SetLimits@300 AFTER kill: rope updates, but trip_state stays killed
  // (a non-Kill/Rearm action never moves trip_state) — then Rearm@400
  // clears it, and a STALE Tripped@250 replay never re-kills.
  const limitsData = {
    action: { SetLimits: {} },
    previous: killData.new,
    new: { ...CREATE_TRANSITION_DATA.new, max_leverage: 9, max_slippage_bp: 600 },
    owner: CREATE_TRANSITION_DATA.owner,
  };
  await ingest.process(guardianUpdate(eventPayload("PolicyTransition", limitsData, "F0rkLimitsSig111111111111111111111111111111111111"), { slot: 310_000_300 }), POLICY);
  const afterLimits = (await db.select().from(policies))[0];
  assert.equal(afterLimits.tripState, "killed", "SetLimits keeps the killed state");
  assert.equal(afterLimits.maxLeverage, 9);
  assert.equal(afterLimits.updatedSlot, 310_000_300);
  const rearmData = { ...limitsData, action: { Rearm: {} } };
  await ingest.process(guardianUpdate(eventPayload("PolicyTransition", rearmData, "F0rkRearmSig11111111111111111111111111111111111111"), { slot: 310_000_400 }), POLICY);
  assert.equal((await db.select().from(policies))[0].tripState, "armed", "Rearm clears the kill at a later slot");
  await ingest.process(guardianUpdate({ event: "Tripped", tripState: "killed", conditionSnapshot: null, policyPda: POLICY, signature: "F0rkStaleTripSig111111111111111111111111111111111" }, { slot: 310_000_250 }), POLICY);
  const afterStaleTrip = (await db.select().from(policies))[0];
  assert.equal(afterStaleTrip.tripState, "armed", "stale Tripped replay never re-kills");
  assert.equal(afterStaleTrip.updatedSlot, 310_000_400);
});

test("redelivery_completes_the_materialization", async () => {
  // §9 Delivery semantics on the §4 plane: a delivery that lost the
  // materialization after the ledger commit (crash between stages) is
  // redelivered and the idempotent write lands — simulated by pre-inserting
  // ONLY the ledger row, then processing the event.
  const { db, ingest } = await setup();
  const ledger = createLedger(db);
  const SIG = "F0rkCreateSig1111111111111111111111111111111111111";
  const createIx = (LedgerKind.options as readonly string[]).indexOf("PolicyTransition");
  await ledger.insert({
    eventId: `${SIG}:${createIx}:PolicyTransition`,
    signature: SIG,
    ixIndex: createIx,
    policyPda: POLICY,
    slot: 310_000_100,
    kind: "PolicyTransition",
    payload: {},
    digestSha256: "bb".repeat(32),
    network: FORK,
  });
  assert.equal((await db.select().from(policies)).length, 0);
  const res = await ingest.process(guardianUpdate(eventPayload("PolicyTransition", CREATE_TRANSITION_DATA, SIG), { slot: 310_000_100 }), POLICY);
  assert.equal(res.outcome, "duplicate");
  const rows = await db.select().from(policies);
  assert.equal(rows.length, 1, "existence-first redelivery completes the materialization");
  assert.equal(rows[0].maxLeverage, 5);

  // A shape-broken transition materializes nothing (never coerced, §7.3):
  // the ledger row stays the system of record, the domain table untouched.
  // (Hand-built shape: the Anchor encoder zero-pads partial structs, so an
  // adversarial short payload can only exist as a raw/forged frame.)
  await db.delete(policies);
  const broken: Record<string, unknown> = {
    event: "PolicyTransition",
    data: { action: { Kill: {} }, new: { max_leverage: 5 } }, // no markets/owner/daily
    policyPda: POLICY,
    signature: SIG,
  };
  const brokenRes = await ingest.process(guardianUpdate(broken, { slot: 310_000_100 }), POLICY);
  assert.equal(brokenRes.outcome, "duplicate");
  assert.equal((await db.select().from(policies)).length, 0);
});
