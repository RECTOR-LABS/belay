// tests/be/04-adapter.test.ts — Task 4 contract tests: the dual-mode venue
// adapter behind one VenueAdapter interface (SPEC-BE §7). All tests replay
// the recorded ws-transcripts fixtures — NO live sockets, NO live RPC, NO
// fork contact (§B: the live fork is owned by the timed gate run).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { VenueReadStale } from "../../services/venue/types.ts";
import { PhoenixApiAdapter, type PhoenixTraderState } from "../../services/venue/phoenix-api-adapter.ts";
import { ForkRpcAdapter } from "../../services/venue/fork-rpc-adapter.ts";
import { createVenueAdapter } from "../../services/venue/index.ts";
import { retryingFeed } from "../../services/venue/retry.ts";
import type { SubscriptionPolicy } from "../../services/venue/types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

// Structural view of services/venue/fixtures/ws-transcripts.json (recorded
// shape; keep in sync with the fixture file).
interface TranscriptFixture {
  mainnet: {
    handshake: Record<string, unknown>;
    messages: Record<string, unknown>[];
    restResync: Record<string, PhoenixTraderState>;
  };
  fork: {
    guardianProgramId: string;
    logMessages: Record<string, unknown>[];
    hawkeyeMargin: { equityUsdCents: number; slot: number };
  };
}

const FIXTURES = JSON.parse(
  readFileSync(join(HERE, "../../services/venue/fixtures/ws-transcripts.json"), "utf8"),
) as TranscriptFixture;

const POLICY: SubscriptionPolicy = {
  authority: "Wa11et1111111111111111111111111111111111111",
  pdaIndex: 0,
  markets: ["SOL-PERP"],
  policyPda: "Po1icy111111111111111111111111111111111111",
};

const BASE_MS = 1765000000000;

function replayFeed<T>(messages: T[], atMs = BASE_MS): () => AsyncGenerator<T> {
  return async function* () {
    for (const message of messages) yield message;
  };
}

function recordedRest() {
  const rest = FIXTURES.mainnet.restResync["GET /v1/trader/state/Wa11et1111111111111111111111111111111111111"];
  const calls: number[] = [];
  return {
    calls,
    fetch: async (_path: string, _now: number) => {
      calls.push(_now);
      return rest;
    },
  };
}

function asPayload(update: { payload: unknown }): Record<string, unknown> {
  assert.ok(typeof update.payload === "object" && update.payload !== null);
  return update.payload as Record<string, unknown>;
}

async function collect<T>(iterable: AsyncIterable<T>, max: number): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) {
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

test("handshake_and_slots_checked", async () => {
  const rest = recordedRest();
  const adapter = new PhoenixApiAdapter({
    feed: replayFeed([FIXTURES.mainnet.handshake, ...FIXTURES.mainnet.messages]),
    rest: rest.fetch,
    nowMs: () => BASE_MS + 5_000,
  });
  const updates = await collect(
    adapter.subscribe(POLICY),
    7, // handshake, ts1, stats, ts2, gap+resync(seq6), then the no-slot message parked stale
  );
  // handshake orientation: subscriptionStatus subscribed
  assert.equal(updates[0].freshness, "live");
  // the slot-less traderState message (4th message) is parked stale + resynced
  const stale = updates.find((u) => u.freshness === "stale");
  assert.ok(stale, "slot-less message must park freshness=stale");
  assert.equal(stale.slot, undefined);
  assert.equal(rest.calls.length, 1, "stale park must trigger a REST resync");

  // §7.1 bad handshake: the resync fires INSIDE the failed-handshake branch
  // (deltas stay gated until a good handshake arrives — never silently
  // dropped without the REST truth fanning out).
  const badRest = recordedRest();
  const badHandshake = { type: "handshake", subscriptionStatus: "rejected", observedAt: BASE_MS };
  const badAdapter = new PhoenixApiAdapter({
    feed: replayFeed([badHandshake, FIXTURES.mainnet.messages[0]]),
    rest: badRest.fetch,
    nowMs: () => BASE_MS + 1_000,
  });
  const badUpdates = await collect(badAdapter.subscribe(POLICY), 2);
  assert.equal(badUpdates[0].channel, "handshake");
  assert.equal(badUpdates[0].freshness, "stale");
  assert.equal(badUpdates[1].channel, "resync", "bad handshake must fan out the REST truth");
  assert.equal(badRest.calls.length, 1, "failed handshake must trigger the resync");
});

test("sequence_gap_triggers_resync", async () => {
  const rest = recordedRest();
  const adapter = new PhoenixApiAdapter({
    feed: replayFeed([FIXTURES.mainnet.handshake, ...FIXTURES.mainnet.messages]),
    rest: rest.fetch,
    nowMs: () => BASE_MS + 1_000,
  });
  const seen: string[] = [];
  for await (const update of adapter.subscribe(POLICY)) {
    seen.push(`${update.channel}:seq${update.sequenceNumber ?? "-"}:fresh-${update.freshness}`);
    if (seen.length > 9) break;
  }
  // seq jumps 2 → 5: the adapter resyncs FIRST and the REST truth (seq 6)
  // fans out before any further delta; the superseded seq-5 delta and any
  // older delta must never fan out after the newer snapshot.
  const firstResync = seen.findIndex((entry) => entry.startsWith("resync:seq6"));
  assert.ok(firstResync >= 0, "gap must produce a resync snapshot update");
  assert.ok(rest.calls.length >= 1);
  const after = seen.slice(firstResync + 1);
  assert.ok(
    after.every((entry) => !entry.startsWith("traderState:seq5") && !entry.startsWith("traderState:seq2")),
    `no superseded delta after resync truth; seen=${seen.join(" → ")}`,
  );
});

test("slotless_message_triggers_resync_without_gap", async () => {
  // gap-free feed with ONLY the slot-less message: the resync must fire on
  // the missing-slot violation itself, not as a side effect of the gap path
  const rest = recordedRest();
  const adapter = new PhoenixApiAdapter({
    feed: replayFeed([FIXTURES.mainnet.handshake, FIXTURES.mainnet.messages[4]]),
    rest: rest.fetch,
    nowMs: () => BASE_MS + 5_000,
  });
  const updates = await collect(adapter.subscribe(POLICY), 3);
  assert.equal(rest.calls.length, 1, "slot-less message must trigger exactly one REST resync");
  const stale = updates.find((u) => u.freshness === "stale");
  assert.ok(stale, "slot-less message must park freshness=stale");
  assert.equal(stale.slot, undefined);
});

test("ttl_cache_respected", async () => {
  const rest = recordedRest();
  let now = BASE_MS + 1_000;
  const adapter = new PhoenixApiAdapter({
    feed: replayFeed([FIXTURES.mainnet.handshake]),
    rest: rest.fetch,
    nowMs: () => now,
  });
  await adapter.resync(POLICY);
  now += 2_000; // inside the 5 s REST TTL (§7.2)
  await adapter.resync(POLICY);
  assert.equal(rest.calls.length, 1, "second resync inside TTL must be served from cache");
  now += 6_000; // past the TTL
  await adapter.resync(POLICY);
  assert.equal(rest.calls.length, 2, "resync past TTL must refetch");

  // fork side: chain-derived reads cached 2 s (§7.2 RPC row)
  const views: { at: number }[] = [];
  let forkNow = BASE_MS + 10_000;
  const fork = new ForkRpcAdapter({
    guardianProgramId: FIXTURES.fork.guardianProgramId,
    logs: replayFeed([]),
    viewMargin: async () => {
      views.push({ at: forkNow });
      return FIXTURES.fork.hawkeyeMargin;
    },
    nowMs: () => forkNow,
  });
  await fork.marginView(POLICY);
  forkNow += 1_000;
  await fork.marginView(POLICY);
  assert.equal(views.length, 1, "second margin view inside the 2s TTL must be cached");
  forkNow += 3_000;
  await fork.marginView(POLICY);
  assert.equal(views.length, 2, "margin view past TTL must re-read");
});

test("stale_read_flagged_not_fabricated", async () => {
  // the last transcript message is 110+ s old at read time → stale, flagged,
  // and marginView refuses with VenueReadStale rather than inventing a value
  const rest = recordedRest();
  const adapter = new PhoenixApiAdapter({
    feed: replayFeed([FIXTURES.mainnet.handshake, FIXTURES.mainnet.messages[5]]),
    rest: rest.fetch,
    nowMs: () => BASE_MS + 120_000,
  });
  const updates = await collect(adapter.subscribe(POLICY), 2);
  const flagged = updates.find((u) => u.freshness === "stale");
  assert.ok(flagged, "aged message must be flagged stale");
  // no fabricated fallback: the flagged update carries the raw payload, not
  // an invented number
  assert.ok(flagged.payload !== null && typeof flagged.payload === "object");

  // margin/REST path: resync unavailable → VenueReadStale, never a guess
  const failing = new PhoenixApiAdapter({
    feed: replayFeed([FIXTURES.mainnet.handshake]),
    rest: async () => { throw new Error("upstream down"); },
    nowMs: () => BASE_MS + 120_000,
  });
  await assert.rejects(() => failing.marginView(POLICY), VenueReadStale);

  // fork side: a Hawkeye view response without a slot is stale, not fabricated
  const fork = new ForkRpcAdapter({
    guardianProgramId: FIXTURES.fork.guardianProgramId,
    logs: replayFeed([]),
    viewMargin: async () => ({ equityUsdCents: 449600, slot: undefined as unknown as number }),
    nowMs: () => BASE_MS,
  });
  await assert.rejects(() => fork.marginView(POLICY), VenueReadStale);
});

test("fork_adapter_decodes_guardian_refusal_events", async () => {
  const adapter = new ForkRpcAdapter({
    guardianProgramId: FIXTURES.fork.guardianProgramId,
    logs: replayFeed(FIXTURES.fork.logMessages),
    viewMargin: async () => FIXTURES.fork.hawkeyeMargin,
    nowMs: () => BASE_MS + 45_000, // logs observed at +10s..+12s → aged past live
  });
  const updates = await collect(adapter.subscribe(POLICY), 3);
  const refusalUpdate = updates[0];
  const refusal = asPayload(refusalUpdate);
  assert.equal(refusalUpdate.channel, "guardian_event");
  assert.equal(refusalUpdate.slot, 310000100);
  // F3: the age-derived label lands on guardian_event updates too — no
  // hardcoded "live" on replayed logs
  assert.equal(refusalUpdate.freshness, "stale");
  assert.equal(refusal.event, "Refusal");
  assert.equal(refusal.reason, "StaleBaseline");
  // R2-F1: decoded from real `Program data:` bytes via the Anchor BorshCoder
  // over the program IDL — reason from the on-chain variant index (A11),
  // agent_key the base58 pubkey, slot the u64 event field.
  assert.equal(refusal.agentKey, "7bc2QmXEt4QmmKhaQhGXFzfCKdvbPu5r3bUqW9P6DCxH");
  assert.equal(refusal.slot, 310000100);
  assert.equal(refusal.signature, "F0rkRefusa1Sig1111111111111111111111111111111111111");
  assert.equal(refusalUpdate.network, "mainnet-fork");
  const tripped = asPayload(updates[1]);
  assert.equal(tripped.event, "Tripped");
  assert.equal(tripped.tripState, "reduce_only");
  assert.equal(tripped.signature, "F0rkTrippedSig111111111111111111111111111111111111");
  const snap = tripped.conditionSnapshot as Record<string, unknown> | null;
  assert.ok(
    snap !== null &&
      typeof snap === "object" &&
      snap.oracleSlot === 310000100 &&
      snap.oracleAgeSlots === 3 &&
      snap.divergenceBp === 40 &&
      snap.by === "ByCondition" &&
      snap.slot === 310000101,
  );
  // a non-Guardian program's logs are never decoded as Guardian events —
  // they pass through RAW (§7.3 re-decode discipline), never as Guardian data
  assert.equal(updates.length, 3);
  assert.equal(updates[2].channel, "traderState");
  assert.equal(updates[2].slot, 310000102);
  const raw = asPayload(updates[2]);
  assert.equal(raw.programId, "Phoe11111111111111111111111111111111111111111");
  assert.ok(Array.isArray(raw.logs));
});

test("fork_slot_violation_parks_stale", async () => {
  // a slot-less fork log fans out a stale resync flag and triggers the
  // state re-read — never a fabricated slot or a hardcoded live label
  const slotless = {
    type: "logs",
    observedAt: BASE_MS + 40_000,
    payload: {
      signature: "F0rkNoSlotSig1111111111111111111111111111111111111",
      programId: FIXTURES.fork.guardianProgramId,
      logs: ["Program 3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu invoke [1]"],
    },
  };
  let reads = 0;
  const adapter = new ForkRpcAdapter({
    guardianProgramId: FIXTURES.fork.guardianProgramId,
    logs: replayFeed([slotless, ...FIXTURES.fork.logMessages]),
    viewMargin: async () => {
      reads += 1;
      return FIXTURES.fork.hawkeyeMargin;
    },
    nowMs: () => BASE_MS + 50_000,
  });
  const updates = await collect(adapter.subscribe(POLICY), 2);
  assert.equal(reads, 1, "slot violation must trigger the state re-read");
  assert.equal(updates[0].channel, "resync");
  assert.equal(updates[0].freshness, "stale");
  assert.equal(updates[0].slot, undefined);
  // the following valid Guardian log still decodes normally
  assert.equal(updates[1].channel, "guardian_event");
});

test("fork_adapter_margin_via_hawkeye_read", async () => {
  const adapter = new ForkRpcAdapter({
    guardianProgramId: FIXTURES.fork.guardianProgramId,
    logs: replayFeed([]),
    viewMargin: async () => FIXTURES.fork.hawkeyeMargin,
    nowMs: () => BASE_MS + 30_000,
  });
  const view = await adapter.marginView(POLICY);
  assert.equal(view.equityUsdCents, 449600);
  assert.equal(view.slot, 310000103);
  assert.equal(view.network, "mainnet-fork");
  assert.equal(view.source, "hawkeye_view_margin");
  assert.equal(view.freshness, "live");
});

test("retry_ladder_reconnects_and_backs_off", async () => {
  // §7.0: a feed that ends or throws is a connection loss — immediate
  // reconnect first, then exponential backoff (1 s, 2 s, …, capped 30 s),
  // all on the injected clock (no real timers).
  const sleeps: number[] = [];
  let made = 0;
  const factory = () => {
    made += 1;
    if (made <= 2) {
      return (async function* () {
        yield* [];
        throw new Error("socket drop");
      })();
    }
    return (async function* () {
      yield { type: "traderState", slot: 1, sequenceNumber: 1, observedAt: BASE_MS };
    })();
  };
  const items = await collect(
    retryingFeed(factory, { sleep: async (ms) => { sleeps.push(ms); } }),
    1,
  );
  assert.equal(items.length, 1, "the good transcript flows after reconnects");
  assert.equal(made, 3, "two failed feeds then the good one");
  assert.deepEqual(sleeps, [1_000], "failure 1 reconnects immediately, failure 2 backs off 1 s");

  // clean END (no throw) is also a loss: reconnect with no backoff on the
  // first failure
  let ends = 0;
  const endingFactory = () => {
    ends += 1;
    return (async function* () {
      if (ends === 1) return; // clean end
      yield "ok";
    })();
  };
  const seen = await collect(retryingFeed(endingFactory, { sleep: async () => {} }), 1);
  assert.deepEqual(seen, ["ok"]);
  assert.equal(ends, 2, "clean feed end must reconnect");
});

test("persistent_feed_failures_page_and_park_stale", async () => {
  // §7.0: 5 consecutive failures → freshness = stale + page-operations seam
  const pages: number[] = [];
  let made = 0;
  const factory = () => {
    made += 1;
    return (async function* () {
      if (made > 1) throw new Error("down"); // first pass: clean end, then throws
    })();
  };
  let adapter!: PhoenixApiAdapter;
  adapter = new PhoenixApiAdapter({
    feed: factory,
    rest: async () => { throw new Error("unreachable"); },
    nowMs: () => BASE_MS,
    sleep: async () => {},
    shouldStop: () => adapter.freshness() === "stale",
    pageOperations: () => pages.push(made),
  });
  const seen: unknown[] = [];
  for await (const update of adapter.subscribe(POLICY)) seen.push(update);
  assert.equal(adapter.freshness(), "stale", "persistent failures must park freshness=stale");
  assert.equal(pages.length, 1, "page-operations seam fires at the 5-consecutive-failure threshold");
  assert.equal(made, 5, "ladder stops at the stale threshold");
});

test("retry_counters_reset_only_after_healthy_uptime", async () => {
  // R2-F2: a socket that delivers one message then drops has uptime < 30 s —
  // the ladder must NOT reset: backoff accumulates across such connections,
  // and the 5th consecutive one parks stale / pages.
  const sleeps: number[] = [];
  let failures = 0;
  let clock = BASE_MS;
  let made = 0;
  const factory = () => {
    made += 1;
    clock += 5_000; // even the gap between attempts stays well under 30 s
    return (async function* () {
      yield "msg";
    })();
  };
  await collect(
    retryingFeed(factory, {
      nowMs: () => clock,
      sleep: async (ms) => { sleeps.push(ms); },
      onPersistentFailure: () => { failures += 1; },
      shouldStop: () => failures >= 1,
    }),
    20,
  );
  assert.deepEqual(
    sleeps,
    [1_000, 2_000, 4_000, 8_000],
    "backoff must accumulate across short-lived connections",
  );
  assert.equal(failures, 1, "5 consecutive short-lived connections park stale / page");
  assert.equal(made, 5);

  // A connection that stayed up ≥ 30 s proved healthy: its death resets the
  // counters, so the reconnect is immediate (no backoff owed).
  let connections = 0;
  let healthyClock = BASE_MS;
  const healthyFactory = () => {
    connections += 1;
    return (async function* () {
      for (let i = 0; i < 3; i++) {
        healthyClock += 15_000;
        yield "msg";
      }
    })();
  };
  const sleepsAfterHealthy: number[] = [];
  await collect(
    retryingFeed(healthyFactory, {
      nowMs: () => healthyClock,
      sleep: async (ms) => { sleepsAfterHealthy.push(ms); },
    }),
    4, // three healthy items, then the connection dies once
  );
  assert.equal(connections, 2, "one healthy connection then its reconnect");
  assert.deepEqual(sleepsAfterHealthy, [], "no backoff after a ≥30 s healthy connection dies");
});

test("mode_selected_by_network", async () => {
  const fork = createVenueAdapter({
    network: "mainnet-fork",
    fork: {
      guardianProgramId: FIXTURES.fork.guardianProgramId,
      logs: replayFeed([]),
      viewMargin: async () => FIXTURES.fork.hawkeyeMargin,
    },
    nowMs: () => BASE_MS,
  });
  assert.ok(fork instanceof ForkRpcAdapter, "mainnet-fork must select the fork-rpc adapter");
  assert.equal(fork.network, "mainnet-fork");

  const live = createVenueAdapter({
    network: "mainnet",
    mainnet: {
      feed: replayFeed([]),
      rest: async () => FIXTURES.mainnet.restResync["GET /v1/trader/state/Wa11et1111111111111111111111111111111111111"],
    },
    nowMs: () => BASE_MS,
  });
  assert.ok(live instanceof PhoenixApiAdapter, "mainnet must select the phoenix-api adapter");
  assert.equal(live.network, "mainnet");
  assert.notEqual(fork.constructor, live.constructor);
});
