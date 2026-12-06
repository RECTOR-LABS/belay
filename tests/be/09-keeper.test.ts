// tests/be/09-keeper.test.ts — Task 9 contract tests: the daemon keeper and
// subscriber (SPEC-BE §9 durability/scheduling/restart rows, §3 stage 7).
// Hourly snapshot floor (writer=keeper, ≤ 1 snapshot per policy per hour,
// §7.2 ceiling, Task 3 dedupe discipline), trip_close evaluation ≤ 5 s when
// armed with the AMENDED episode model (typed per-market episode key
// written at broadcast-resolve; tri-state confirm owned by the seam; the
// episode terminates only when the POSITION ceases; anti-storm spacing;
// pending bounded by the blockhash validity window, never the TTL), the
// crash windows (broadcast→record, record→confirm), per-market
// independence, leader election (two instances → one runs the jobs) and
// the subscriber's cursor resume after restart (§9 Restart row).
// HERMETIC: PGlite + real migrations + the mem stream/control seams + a
// SimClock + crash injection inside the job loop — no live process, no fork
// contact, no credentials, no real sockets (controller wall).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { count, eq } from "drizzle-orm";
import { BN, BorshCoder } from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";

import { snapshots, refusals, events } from "../../db/schema.ts";
import { createLedger, createCursors } from "../../db/repos/ledger.ts";
import { createSnapshots, type SnapshotsRepo } from "../../db/repos/snapshots.ts";
import { createIngest } from "../../services/ingest/pipeline.ts";
import { decodeGuardianEventLine, guardianEventPayload } from "../../services/venue/guardian-events.ts";
import { memStream } from "./helpers/mem-stream.ts";
import { memControl, type MemControl } from "./helpers/mem-control.ts";
import { simClock, type Clock } from "../../daemon/clock.ts";
import { runLeaderElection, type ControlClient, type LeaderHandle } from "../../daemon/leader.ts";
import {
  RECONCILE_TICK_MS,
  TRIP_BROADCAST_VALIDITY_MS,
  TRIP_REBROADCAST_MIN_MS,
  startKeeper,
  tripDedupeKey,
  type CloseablePosition,
  type EpisodeRecord,
  type KeeperPolicy,
  type PositionsSource,
  type SweepEntry,
  type TripBroadcast,
  type TripCloser,
  type TripConfirm,
  type TripCloseTarget,
  rpcSignatureSweep,
} from "../../daemon/keeper.ts";
import { guardianIdl } from "../../services/tx-build.ts";
import { SOL_PERP_MARKET } from "../../shared/registry.ts";
import { createDaemon, daemonConfigFromEnv } from "../../daemon/index.ts";
import { startSubscriber, type TrackedPolicy } from "../../daemon/subscriber.ts";
import { VenueReadStale } from "../../services/venue/types.ts";
import type { MarginView, SubscriptionPolicy, VenueAdapter, VenueSnapshot, VenueUpdate } from "../../services/venue/types.ts";
import { LedgerKind } from "../../shared/schemas/enums.ts";
import type { Db } from "../../db/repos/ledger.ts";

const NETWORK = "mainnet-fork";
const POLICY = "Po1icy111111111111111111111111111111111111";
const POLICY_B = "Po1icyBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const POLICY_C = "Po1icyCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const OWNER = "Wa11et1111111111111111111111111111111111111";
const LEASE_KEY = "belay:test:daemon:leader";
// Mid-day instant: yesterday 23:00 UTC is strictly pre-midnight (A4 anchor).
const NOW = Date.parse("2026-12-06T10:00:00.000Z");
const BASELINE_AT = Date.parse("2026-12-05T23:00:00.000Z");
// Recorded Guardian Refusal event line (same fixture as 05-ingest): the
// subscriber frames re-sign it per signature so each is a distinct ledger
// identity (event_id = signature:ix:kind).
const REFUSAL_DATA_LINE =
  "Program data: n/fH9veUz7wBYgN4nwVFEoto85/UQi6wgkv10hcwwAKCVT8jZChgjILkOXoSAAAAAAAAAAAAAAA=";

async function freshDb() {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "db/drizzle" });
  return db;
}

// Let async microtask chains (mem repos, clock-driven loop bodies) settle:
// yield macrotask TURNS (never duration timers — the SimClock owns domain
// time; these turns only drain already-scheduled promise work).
async function settle(turns = 6) {
  for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

// Poll a REAL condition (a deterministic signal the code under test already
// exposes), bounded by turn budget — no fixed-latency sleeps.
async function waitUntil(cond: () => boolean | Promise<boolean>, label = "condition", maxTurns = 2_000) {
  for (let turn = 0; turn < maxTurns; turn++) {
    if (await cond()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`waitUntil exhausted ${maxTurns} turns: ${label}`);
}

function keeperPolicy(overrides: Partial<KeeperPolicy> = {}): KeeperPolicy {
  return {
    policyPda: POLICY,
    ownerWallet: OWNER,
    tripState: "armed",
    autoCloseEnabled: false,
    dailyLossLimitUsd: 500_00,
    markets: ["SOL-PERP"],
    ...overrides,
  };
}

type TestAdapter = VenueAdapter & {
  setEquity(equityUsdCents: number): void;
  freezeSlot(slot: number): void;
  push(update: VenueUpdate): void;
  close(): void;
  marginCalls: { count: number };
  resyncs: SubscriptionPolicy[];
};

// VenueAdapter seam: margin reads drive the keeper (venue slots advance with
// time via slotFor — the t=0 tick and the 60-min tick then see DIFFERENT
// slots); the update queue drives the subscriber (close() releases a pending
// take so stop() drains cleanly — the shouldStop pattern Task 4's adapter
// options established).
function fakeAdapter(
  opts: { equityUsdCents?: number; slotFor?: (nowMs: number) => number; clock?: Clock } = {},
): TestAdapter {
  let equity = opts.equityUsdCents ?? 9_900_00;
  const clock = opts.clock ?? { now: () => NOW };
  let frozenSlot: number | null = null;
  const marginCalls = { count: 0 };
  const resyncs: SubscriptionPolicy[] = [];
  const queue: VenueUpdate[] = [];
  let take = Promise.withResolvers<VenueUpdate | null>();
  let takePending = false;
  const adapter: TestAdapter = {
    network: "mainnet-fork",
    marginCalls,
    resyncs,
    setEquity(cents) {
      equity = cents;
    },
    freezeSlot(s) {
      frozenSlot = s;
    },
    push(update) {
      if (takePending) {
        takePending = false;
        take.resolve(update);
      } else {
        queue.push(update);
      }
    },
    close() {
      if (takePending) {
        takePending = false;
        take.resolve(null);
      }
    },
    async *subscribe(_policy: SubscriptionPolicy): AsyncGenerator<VenueUpdate> {
      for (;;) {
        const queued = queue.shift();
        if (queued) {
          yield queued;
          continue;
        }
        takePending = true;
        const taken = await take.promise;
        take = Promise.withResolvers<VenueUpdate | null>(); // re-arm for the next frame
        if (taken === null) return; // closed
        yield taken;
      }
    },
    async resync(policy: SubscriptionPolicy): Promise<VenueSnapshot> {
      resyncs.push(policy);
      return {
        network: "mainnet-fork",
        slot: frozenSlot ?? (opts.slotFor ? opts.slotFor(clock.now()) : 900),
        freshness: "live",
        at: new Date(NOW).toISOString(),
        payload: {},
      };
    },
    async marginView(_policy: SubscriptionPolicy): Promise<MarginView> {
      marginCalls.count += 1;
      return {
        equityUsdCents: equity,
        slot: frozenSlot ?? (opts.slotFor ? opts.slotFor(clock.now()) : 900),
        network: "mainnet-fork",
        freshness: "live",
        source: "hawkeye_view_margin",
        at: new Date(NOW).toISOString(),
      };
    },
    freshness() {
      return "live";
    },
  };
  return adapter;
}

// Broadcast/confirm spy with crash injection INSIDE the job loop (locked
// shape 3 + test corrections): broadcastTripClose resolves WITHOUT
// confirming; failAfterBroadcast models kill -9 between broadcast-resolve
// and the episode record; failMarkets models a per-market broadcast failure.
// confirmTripClose is tri-state (default: landed) — the seam owns the
// blockhash truth; the keeper never does blockhash math from a raw null.
function tripCloserSpy(): TripCloser & {
  sent: { target: TripCloseTarget; signature: string; slot: number }[];
  confirmCalls: string[];
  failAfterBroadcast: boolean;
  failMarkets: Set<string>;
  confirmVerdicts: Map<string, TripConfirm>;
  /** When true, signatures without an EXPLICIT verdict stay null (pending). */
  freezePending: boolean;
} {
  const spy = {
    sent: [] as { target: TripCloseTarget; signature: string; slot: number }[],
    confirmCalls: [] as string[],
    failAfterBroadcast: false,
    failMarkets: new Set<string>(),
    confirmVerdicts: new Map<string, TripConfirm>(),
    freezePending: false,
    async broadcastTripClose(target: TripCloseTarget): Promise<TripBroadcast> {
      if (spy.failMarkets.has(target.market)) {
        throw new Error(`simulated broadcast failure for ${target.market}`);
      }
      const attempt = {
        target,
        signature: `TripCloseSig${spy.sent.length + 1}${"1".repeat(38)}`,
        slot: 900 + spy.sent.length + 1,
      };
      spy.sent.push(attempt);
      if (spy.failAfterBroadcast) {
        throw new Error("simulated kill -9 between broadcast-resolve and record");
      }
      return { signature: attempt.signature, slot: attempt.slot };
    },
    async confirmTripClose(signature: string): Promise<TripConfirm> {
      spy.confirmCalls.push(signature);
      // Tri-state: an EXPLICIT null verdict (Map contains the key) must stay
      // null — `??` would wrongly substitute the landed default.
      return spy.confirmVerdicts.has(signature)
        ? (spy.confirmVerdicts.get(signature) as TripConfirm)
        : spy.freezePending
          ? null
          : { landedSlot: 901 };
    },
  };
  return spy;
}

// PositionsSource fixture (locked shape 2): venue-reported truth only; the
// `stale` flag throws VenueReadStale — the keeper must refuse to act (§6).
function positionsFixture(initial: string[] = []): PositionsSource & {
  open: string[];
  stale: boolean;
  calls: number;
} {
  const src = {
    open: [...initial],
    stale: false,
    calls: 0,
    async positions(): Promise<CloseablePosition[]> {
      src.calls += 1;
      if (src.stale) throw new VenueReadStale("stale positions read");
      return src.open.map((m) => ({ market: m, quantity: 1 }));
    },
  };
  return src;
}

function noopPositions(): PositionsSource {
  return { positions: async (): Promise<CloseablePosition[]> => [] };
}

/** Typed episode record under one (policy, market) key (or null). */
async function episodeOf(
  control: MemControl,
  market: string,
  policyPda = POLICY,
): Promise<EpisodeRecord | null> {
  const raw = await control.get(tripDedupeKey(NETWORK, policyPda, market));
  return raw === null ? null : (JSON.parse(raw) as EpisodeRecord);
}

function noopSweep() {
  return { signatures: async (): Promise<SweepEntry[]> => [] };
}

function noopIngest() {
  return { process: async (): Promise<{ outcome: "skipped" }> => ({ outcome: "skipped" }) };
}

async function snapshotCount(db: Db): Promise<number> {
  const rows = await db.select({ c: count() }).from(snapshots);
  return rows[0].c;
}

async function latestSnapshot(db: Db) {
  const rows = await db.select().from(snapshots);
  assert.equal(rows.length > 0, true, "expected at least one snapshot row");
  return rows[rows.length - 1];
}

async function keeperSetup() {
  const db = await freshDb();
  const clock = simClock(NOW);
  const control = memControl(clock);
  return { db, clock, control, snapshots: createSnapshots(db) };
}

// Seed the A4 baseline: a pre-midnight snapshot written by the owner path.
async function seedBaseline(repo: SnapshotsRepo, policyPda = POLICY, equityUsdCents = 10_000_00) {
  await repo.insert({
    policyPda,
    equityUsdCents,
    takenAt: new Date(BASELINE_AT),
    writer: "owner",
    signature: "BaselineSig1111111111111111111111111111111111",
    slot: 800,
    network: NETWORK,
  });
}

test("hourly_snapshot_written_with_keeper_writer", async () => {
  const { db, clock, control, snapshots } = await keeperSetup();
  const adapter = fakeAdapter({ clock, slotFor: (now) => 500 + Math.floor((now - NOW) / 600_000) });
  const leader = runLeaderElection({ control, key: LEASE_KEY, identity: "A", clock });
  // Decide the lease BEFORE any job tick can gate on it: the SimClock fires
  // timers synchronously, so the async lease acquisition must settle first.
  await clock.advance(0);
  await settle();
  const keeper = startKeeper({
    adapter,
    policies: async () => [keeperPolicy()],
    snapshots,
    tripCloser: tripCloserSpy(),
    positions: noopPositions(),
    sweep: noopSweep(),
    ingest: noopIngest(),
    control,
    leader,
    clock,
    network: NETWORK,
  });

  // The hourly floor opens at start: one snapshot, writer=keeper (§3 stage 7).
  await clock.advance(0);
  await waitUntil(async () => await snapshotCount(db) === 1, "initial snapshot");
  const first = await latestSnapshot(db);
  assert.equal(first.writer, "keeper");
  assert.equal(first.policyPda, POLICY);
  assert.equal(first.slot, 500);
  assert.equal(first.equityUsdCents, 9_900_00);
  assert.equal(first.takenAt.toISOString(), new Date(NOW).toISOString());
  assert.equal(first.signature, "keeper:snapshot_equity:500");

  // §7.2 ceiling: inside the hour no second snapshot fires, even as the
  // chain moves under the keeper.
  await clock.advance(59 * 60_000);
  await settle();
  assert.equal(await snapshotCount(db), 1);

  // Hour boundary: the next keeper snapshot lands with a fresh slot.
  await clock.advance(60_000);
  await waitUntil(async () => await snapshotCount(db) === 2, "hourly snapshot");
  const second = await latestSnapshot(db);
  assert.equal(second.writer, "keeper");
  assert.equal(second.slot, 506); // 500 + 6 venue slots over the hour

  // Task 3 dedupe discipline: a re-run at an already-snapshotted slot
  // (network, policy, slot, writer) no-ops instead of duplicating.
  adapter.freezeSlot(506);
  await clock.advance(60 * 60_000);
  await settle();
  assert.equal(await snapshotCount(db), 2);

  await keeper.stop();
  await leader.stop();
});

test("trip_close_evaluated_within_5s_when_armed", async () => {
  const { db, clock, control, snapshots } = await keeperSetup();
  await seedBaseline(snapshots);
  // Baseline 10_000_00; live equity 9_900_00 → D = 100_00 < limit 500_00.
  const adapter = fakeAdapter({ equityUsdCents: 9_900_00 });
  const spy = tripCloserSpy();
  const positions = positionsFixture(["SOL-PERP"]);
  const leader = runLeaderElection({ control, key: LEASE_KEY, identity: "A", clock });
  const keeper = startKeeper({
    adapter,
    policies: async () => [
      keeperPolicy({ autoCloseEnabled: true }),
      // Negatives: auto-close off and a venue-tripped policy never send.
      keeperPolicy({ policyPda: POLICY_B, autoCloseEnabled: false }),
      keeperPolicy({ policyPda: POLICY_C, tripState: "reduce_only" }),
    ],
    snapshots,
    tripCloser: spy,
    positions,
    sweep: noopSweep(),
    ingest: noopIngest(),
    control,
    leader,
    clock,
    network: NETWORK,
  });

  await clock.advance(4_000); // two trip ticks; the condition is not met yet
  await settle();
  assert.equal(spy.sent.length, 0);

  // D crosses the limit: 10_000_00 − 9_000_00 = 1_000_00 ≥ 500_00.
  adapter.setEquity(9_000_00);
  await clock.advance(2_000); // the 2 s evaluation cadence lands well inside 5 s
  await waitUntil(() => spy.sent.length === 1, "trip_close sent");
  // Per-market target (locked shape 1) + the condition gate fields.
  assert.equal(spy.sent[0].target.policyPda, POLICY);
  assert.equal(spy.sent[0].target.market, "SOL-PERP");
  assert.equal(spy.sent[0].target.reason, "daily_loss_limit");

  // The episode key is TYPED state, written the moment the broadcast
  // resolved: pending → confirmed once the tri-state confirm reports the
  // landing; later ticks inside the anti-storm spacing re-send nothing.
  await clock.advance(6_000);
  await settle();
  assert.equal(spy.sent.length, 1);
  const rec = await episodeOf(control, "SOL-PERP");
  assert.equal(rec?.state, "confirmed");
  assert.equal(rec?.signature, spy.sent[0].signature);
  // Only the armed + auto-close policy fired; the negatives never even
  // reached the positions seam.
  assert.equal(await episodeOf(control, "SOL-PERP", POLICY_B), null);
  assert.equal(await episodeOf(control, "SOL-PERP", POLICY_C), null);
  assert.ok(positions.calls >= 1);

  await keeper.stop();
  await leader.stop();
});

test("leader_election_single_worker", async () => {
  const { db, clock, control, snapshots } = await keeperSetup();
  const adapterA = fakeAdapter({ clock, slotFor: (now) => 500 + Math.floor((now - NOW) / 600_000) });
  const adapterB = fakeAdapter({ clock, slotFor: (now) => 500 + Math.floor((now - NOW) / 600_000) });
  // Two simulated daemon instances over ONE Redis control plane.
  const leaderA = runLeaderElection({ control, key: LEASE_KEY, identity: "A", clock });
  const leaderB = runLeaderElection({ control, key: LEASE_KEY, identity: "B", clock });
  await clock.advance(0); // both elections decide; settle the async acquisitions
  await settle();
  assert.equal(leaderA.isLeader(), true);
  assert.equal(leaderB.isLeader(), false);
  const start = (adapter: TestAdapter, leader: LeaderHandle) =>
    startKeeper({
      adapter,
      policies: async () => [keeperPolicy()],
      snapshots,
      tripCloser: tripCloserSpy(),
      positions: noopPositions(),
      sweep: noopSweep(),
      ingest: noopIngest(),
      control,
      leader,
      clock,
      network: NETWORK,
    });
  const keeperA = start(adapterA, leaderA);
  const keeperB = start(adapterB, leaderB);

  await clock.advance(60 * 60_000); // a full hourly window across both instances
  await settle();

  // Exactly one instance ran the jobs: B never even probed the venue.
  assert.equal(adapterB.marginCalls.count, 0);
  assert.ok(adapterA.marginCalls.count >= 2, "the leader ran the snapshot jobs");
  assert.equal(await snapshotCount(db), 2);
  assert.equal(leaderB.isLeader(), false, "the loser never stole the lease");

  await keeperA.stop();
  await keeperB.stop();
  await leaderA.stop();
  await leaderB.stop();
});

// Crash injection lives INSIDE the job loop via the injected TripCloser /
// PositionsSource fixtures — NO killed-flip fixture (the program never
// flips trip_state in trip_close; §3.13). The episode TERMINATES only when
// the position ceases in PositionsSource.
test("crash_between_broadcast_and_record_rebroadcasts_once_after_restart", async () => {
  const { clock, control, snapshots } = await keeperSetup();
  await seedBaseline(snapshots);
  const adapter = fakeAdapter({ equityUsdCents: 9_000_00 }); // D ≥ limit
  const spy = tripCloserSpy();
  const errors: unknown[] = [];
  const depsFields = {
    adapter,
    policies: async () => [keeperPolicy({ autoCloseEnabled: true })],
    snapshots,
    tripCloser: spy,
    positions: positionsFixture(["SOL-PERP"]),
    sweep: noopSweep(),
    ingest: noopIngest(),
    control,
    clock,
    network: NETWORK,
    onError: (_job: string, err: unknown) => errors.push(err),
  };
  const startKeeperInstance = (identity: string) => {
    const leader = runLeaderElection({ control, key: LEASE_KEY, identity, clock });
    const keeper = startKeeper({ ...depsFields, leader });
    return {
      stopAll: async () => {
        await keeper.stop();
        await leader.stop();
      },
    };
  };

  // kill -9 between broadcast-resolve and the episode record: the broadcast
  // went out, the key never landed, the crash surfaced to the loop.
  spy.failAfterBroadcast = true;
  const instance1 = startKeeperInstance("k1");
  await clock.advance(0); // settle the lease decision before job ticks gate on it
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 1, "first broadcast");
  assert.ok(errors.length >= 1, "the injected crash surfaced to the loop");
  assert.equal(await episodeOf(control, "SOL-PERP"), null, "no record before the crash");
  await instance1.stopAll(); // process death: in-memory state discarded

  // Restart: the key is absent → exactly ONE broadcast (never a storm).
  spy.failAfterBroadcast = false;
  const instance2 = startKeeperInstance("k2");
  await clock.advance(0);
  await settle();
  await clock.advance(4_000); // two re-evaluation ticks after restart
  await settle();
  assert.equal(spy.sent.length, 2, "exactly one re-broadcast after restart");
  const rec = await episodeOf(control, "SOL-PERP");
  spy.confirmVerdicts.set(spy.sent[1].signature, null); // freeze the episode pending
  assert.equal(rec?.signature, spy.sent[1].signature);
  await instance2.stopAll();
});

test("pending_episode_never_rebroadcasts_on_a_guess", async () => {
  // Record→confirm crash (amended model): the episode key holds the pending
  // record, the confirm is genuinely ambiguous (null) INSIDE the blockhash
  // validity window — the keeper must NOT re-broadcast on a guess, across
  // many ticks. (Replaces the post-TTL retry pin: pending is bounded by the
  // validity-window check, NEVER the 24 h TTL.)
  const { clock, control, snapshots } = await keeperSetup();
  await seedBaseline(snapshots);
  const adapter = fakeAdapter({ equityUsdCents: 9_000_00 });
  const spy = tripCloserSpy();
  const leader = runLeaderElection({ control, key: LEASE_KEY, identity: "p1", clock });
  const keeper = startKeeper({
    adapter,
    policies: async () => [keeperPolicy({ autoCloseEnabled: true })],
    snapshots,
    tripCloser: spy,
    positions: positionsFixture(["SOL-PERP"]),
    sweep: noopSweep(),
    ingest: noopIngest(),
    control,
    leader,
    clock,
    network: NETWORK,
  });
  await clock.advance(0);
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 1, "broadcast");
  await settle(); // the episode record lands in the same tick body
  assert.equal((await episodeOf(control, "SOL-PERP"))?.state, "pending");

  // Ambiguous confirmation inside the validity window: many ticks, zero
  // re-broadcasts.
  spy.confirmVerdicts.set(spy.sent[0].signature, null);
  await clock.advance(TRIP_BROADCAST_VALIDITY_MS - 4_000); // just short of the window
  await settle();
  assert.equal(spy.sent.length, 1, "no re-broadcast while genuinely ambiguous");
  assert.equal(spy.confirmCalls.length >= 1, true, "the keeper kept confirming");
  await keeper.stop();
  await leader.stop();
});

test("dropped_tx_rebroadcasts_fresh_after_validity_window", async () => {
  // No stranding on dropped txs: {dropped} (or a null PAST the validity
  // window — proof of never-landing) re-broadcasts a FRESH signature that
  // overwrites the pending key.
  const { clock, control, snapshots } = await keeperSetup();
  await seedBaseline(snapshots);
  const adapter = fakeAdapter({ equityUsdCents: 9_000_00 });
  const spy = tripCloserSpy();
  const leader = runLeaderElection({ control, key: LEASE_KEY, identity: "d1", clock });
  const keeper = startKeeper({
    adapter,
    policies: async () => [keeperPolicy({ autoCloseEnabled: true })],
    snapshots,
    tripCloser: spy,
    positions: positionsFixture(["SOL-PERP"]),
    sweep: noopSweep(),
    ingest: noopIngest(),
    control,
    leader,
    clock,
    network: NETWORK,
  });
  await clock.advance(0);
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 1, "first broadcast");
  const firstSig = spy.sent[0].signature;

  // Explicit drop: the re-attempt waits out the anti-storm spacing, then
  // overwrites the key with the fresh pending signature. freezePending
  // keeps the FRESH signature genuinely ambiguous (null) so no later tick
  // confirms it between the re-broadcast and the pins below.
  spy.confirmVerdicts.set(firstSig, { dropped: true });
  spy.freezePending = true;
  await clock.advance(TRIP_REBROADCAST_MIN_MS); // spacing elapsed
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 2, "re-broadcast after drop");
  await settle(); // the fresh record lands in the same tick body
  assert.notEqual(spy.sent[1].signature, firstSig, "fresh signature overwrites the key");
  const rec = await episodeOf(control, "SOL-PERP");
  assert.equal(rec?.state, "pending");
  assert.equal(rec?.signature, spy.sent[1].signature);

  // A null PAST the blockhash validity window is PROOF of never-landing:
  // the same re-broadcast path fires (bounded minutes, never the 24 h TTL).
  await clock.advance(TRIP_BROADCAST_VALIDITY_MS); // null well past the window
  await settle();
  await clock.advance(TRIP_REBROADCAST_MIN_MS); // spacing elapsed for sig #2
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 3, "re-broadcast after expiry");
  spy.confirmVerdicts.set(spy.sent[2].signature, null);
  assert.equal((await episodeOf(control, "SOL-PERP"))?.signature, spy.sent[2].signature);
  await keeper.stop();
  await leader.stop();
});

test("confirmed_but_open_retries_rate_limited", async () => {
  // No stranding on partial/refused closes: confirmed + position STILL
  // open → keeper-side re-attempt (§9), spaced ≥ TRIP_REBROADCAST_MIN_MS —
  // a halted market must NOT produce a tx every 2 s tick (anti-storm).
  const { clock, control, snapshots } = await keeperSetup();
  await seedBaseline(snapshots);
  const adapter = fakeAdapter({ equityUsdCents: 9_000_00 });
  const spy = tripCloserSpy();
  const positions = positionsFixture(["SOL-PERP"]); // the close never clears it
  const leader = runLeaderElection({ control, key: LEASE_KEY, identity: "r1", clock });
  const keeper = startKeeper({
    adapter,
    policies: async () => [keeperPolicy({ autoCloseEnabled: true })],
    snapshots,
    tripCloser: spy,
    positions,
    sweep: noopSweep(),
    ingest: noopIngest(),
    control,
    leader,
    clock,
    network: NETWORK,
  });
  await clock.advance(0);
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 1, "broadcast");
  // The confirm transition lands on the NEXT tick (one attempt per tick):
  // let it settle before pinning the confirmed state.
  await clock.advance(2_000);
  await settle();
  assert.equal((await episodeOf(control, "SOL-PERP"))?.state, "confirmed");

  // Thirteen 2 s ticks INSIDE the spacing window (26 s < 30 s): ZERO
  // re-broadcasts.
  await clock.advance(13 * 2_000);
  await settle();
  assert.equal(spy.sent.length, 1, "no 2 s tx storm");

  // Past the spacing: exactly ONE re-attempt per episode, not one per tick.
  // #1 broadcast at t=2000; the first tick with ≥30 s spacing is t=32000.
  await clock.advance(TRIP_REBROADCAST_MIN_MS); // t→60000: only t=32000 re-fires
  await settle();
  assert.equal(spy.sent.length, 2, "rate-limited re-attempt fired once");
  // Ticks t=34000…60000 (inside the re-armed spacing from #2 at 32000)
  // produce NOTHING; the next legitimate re-attempt fires only at t=62000.
  await clock.advance(2_000); // t→62000: the next 30 s boundary
  await settle();
  assert.equal(spy.sent.length, 3, "next re-attempt only at the next boundary");
  await keeper.stop();
  await leader.stop();
});

test("episode_terminates_only_when_position_ceases", async () => {
  // The episode key is released when the POSITION ceases in PositionsSource
  // — NEVER on trip_state (§3.13: trip_close leaves it alone; the fixture
  // policy stays armed throughout). No day-scale stale-key suppression:
  // after release, a re-opened position fires a fresh episode immediately.
  const { clock, control, snapshots } = await keeperSetup();
  await seedBaseline(snapshots);
  const adapter = fakeAdapter({ equityUsdCents: 9_000_00 });
  const spy = tripCloserSpy();
  const positions = positionsFixture(["SOL-PERP"]);
  const policies: KeeperPolicy[] = [keeperPolicy({ autoCloseEnabled: true })];
  const leader = runLeaderElection({ control, key: LEASE_KEY, identity: "t1", clock });
  const keeper = startKeeper({
    adapter,
    policies: async () => policies,
    snapshots,
    tripCloser: spy,
    positions,
    sweep: noopSweep(),
    ingest: noopIngest(),
    control,
    leader,
    clock,
    network: NETWORK,
  });
  await clock.advance(0);
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 1, "broadcast");

  // Position gone → key released on the next tick; trip_state untouched.
  positions.open = [];
  await clock.advance(2_000);
  await waitUntil(async () => (await episodeOf(control, "SOL-PERP")) === null, "key released");
  assert.equal(spy.sent.length, 1, "no tx after the position ceased");
  assert.equal(policies[0].tripState, "armed", "trip_close never flips trip_state");

  // Position re-opens → a fresh episode fires within one tick (no 24 h
  // stale-key suppression).
  positions.open = ["SOL-PERP"];
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 2, "fresh episode after release");
  assert.equal((await episodeOf(control, "SOL-PERP"))?.signature, spy.sent[1].signature);
  await keeper.stop();
  await leader.stop();
});

test("per_market_episodes_are_independent", async () => {
  // Per-market keys (locked shape 1): two markets → two episode keys, and
  // one market's broadcast failure never blocks the other's episode.
  const { clock, control, snapshots } = await keeperSetup();
  await seedBaseline(snapshots);
  const adapter = fakeAdapter({ equityUsdCents: 9_000_00 });
  const spy = tripCloserSpy();
  spy.failMarkets.add("SOL-PERP"); // market A refuses to broadcast
  const positions = positionsFixture(["SOL-PERP", "BTC-PERP"]);
  const leader = runLeaderElection({ control, key: LEASE_KEY, identity: "m1", clock });
  const keeper = startKeeper({
    adapter,
    policies: async () => [
      keeperPolicy({ autoCloseEnabled: true, markets: ["SOL-PERP", "BTC-PERP"] }),
    ],
    snapshots,
    tripCloser: spy,
    positions,
    sweep: noopSweep(),
    ingest: noopIngest(),
    control,
    leader,
    clock,
    network: NETWORK,
  });
  await clock.advance(0);
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 1, "BTC broadcast despite SOL failure");
  assert.equal(spy.sent[0].target.market, "BTC-PERP");
  assert.equal((await episodeOf(control, "BTC-PERP"))?.state, "pending");
  assert.equal(await episodeOf(control, "SOL-PERP"), null, "SOL key absent, BTC unaffected");

  // The failed market recovers on a later tick without disturbing BTC's
  // episode: two keys, two distinct signatures.
  spy.failMarkets.delete("SOL-PERP");
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 2, "SOL broadcast after recovery");
  assert.equal(spy.sent[1].target.market, "SOL-PERP");
  assert.equal((await episodeOf(control, "BTC-PERP"))?.signature, spy.sent[0].signature);
  assert.equal((await episodeOf(control, "SOL-PERP"))?.signature, spy.sent[1].signature);
  await keeper.stop();
  await leader.stop();
});

test("stale_positions_read_refuses_to_act", async () => {
  // §6 stale-read discipline on the positions seam: a flagged read means
  // the keeper refuses to act for EVERY market of the policy — no
  // broadcast, no key, no release of an existing episode.
  const { clock, control, snapshots } = await keeperSetup();
  await seedBaseline(snapshots);
  const adapter = fakeAdapter({ equityUsdCents: 9_000_00 });
  const spy = tripCloserSpy();
  const positions = positionsFixture(["SOL-PERP"]);
  const leader = runLeaderElection({ control, key: LEASE_KEY, identity: "s1", clock });
  const keeper = startKeeper({
    adapter,
    policies: async () => [keeperPolicy({ autoCloseEnabled: true })],
    snapshots,
    tripCloser: spy,
    positions,
    sweep: noopSweep(),
    ingest: noopIngest(),
    control,
    leader,
    clock,
    network: NETWORK,
  });
  await clock.advance(0);
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 1, "broadcast on fresh truth");
  positions.stale = true;
  await clock.advance(6_000);
  await settle();
  assert.equal(spy.sent.length, 1, "stale read → no broadcast");
  assert.notEqual(await episodeOf(control, "SOL-PERP"), null, "existing episode untouched");
  await keeper.stop();
  await leader.stop();
});

test("reconcile_redrive_repairs_below_cursor_gaps", async () => {
  // §3 stage 4 / §10 webhook-loss case: an event whose ledger row is ABSENT
  // while later events advanced the ingest cursor past its slot must land
  // on the reconcile re-drive — sweep entries come from the CHAIN at
  // confirmed, so the §7.3 slot guard (a reorg artifact guard) must not
  // fire; the ledger ON CONFLICT dedupe stays the sole truth arbiter.
  const { db, clock, control, snapshots } = await keeperSetup();
  const stream = memStream();
  const cursors = createCursors(db);
  const ledgerRepo = createLedger(db);
  const ingest = createIngest({ db, ledger: ledgerRepo, cursors, stream });
  const decoded = decodeGuardianEventLine(REFUSAL_DATA_LINE);
  assert.ok(decoded, "fixture line decodes as a Guardian event");
  const LOST = "LostSig111111111111111111111111111111111111111";
  const LATER = "LaterSig2222222222222222222222222222222222222";
  const frame = (signature: string, slot: number): VenueUpdate => ({
    channel: "guardian_event",
    network: "mainnet-fork",
    freshness: "live",
    slot,
    sequenceNumber: 1,
    at: new Date(NOW).toISOString(),
    payload: guardianEventPayload(decoded, signature, POLICY),
  });
  // A later event commits first and advances the ingest cursor to slot 200.
  const later = await ingest.process(frame(LATER, 200), POLICY);
  assert.equal(later.outcome, "written");
  const keeper = startKeeper({
    adapter: fakeAdapter(),
    policies: async () => [keeperPolicy()],
    snapshots,
    tripCloser: tripCloserSpy(),
    positions: noopPositions(),
    sweep: { signatures: async () => [{ signature: LOST, slot: 100, payload: guardianEventPayload(decoded, LOST, POLICY) }] },
    ingest,
    control,
    leader: runLeaderElection({ control, key: LEASE_KEY, identity: "rec", clock }),
    clock,
    network: NETWORK,
  });
  await clock.advance(0); // settle the lease decision
  await clock.advance(RECONCILE_TICK_MS); // the reconcile cron re-drives the sweep
  const refusalIx = LedgerKind.options.indexOf("Refusal");
  const repaired = await ledgerRepo.byId(`${LOST}:${refusalIx}:Refusal`, NETWORK);
  assert.ok(repaired !== null, "below-cursor absent row landed via the re-drive");
  assert.equal(repaired.slot, 100);
  // The cursor never regresses (A-2); the re-drive is insert-side only.
  assert.deepEqual(await cursors.get(`ingest:${POLICY}`, "events"), { lastSlot: 200, lastSeq: 0 });
  const signatures = stream.entries(`events:${POLICY}`).map((e) => e.fields.signature).sort();
  assert.deepEqual(signatures, [LOST, LATER].sort());
  await keeper.stop();
});

// --- final-review I-4 fix wave: reconcile decodes EVERY Guardian event -------
// The committed program emits MULTIPLE events per tx (order: SnapshotWritten
// + OrderSettled; kill: PolicyTransition + Tripped). Decoding only the FIRST
// `Program data:` line made the sweep re-drive one idempotent duplicate while
// the lost second event never reconciled — the ledger permanently lacked
// that OrderSettled/Tripped row (§10 webhook loss only PARTIALLY honored).

// Real Anchor-encoded event bytes (BorshCoder over the committed IDL — the
// same encode path as tests/guardian/harness.ts), so the sweep decode is
// proven against the wire shapes, never a hand-typed shadow.
function encodeGuardianEvent(name: string, data: Record<string, unknown>): string {
  const disc = createHash("sha256").update(`event:${name}`).digest().subarray(0, 8);
  const body = Buffer.from(new BorshCoder(guardianIdl() as never).types.encode(name, data as never));
  return Buffer.concat([disc, body]).toString("base64");
}

const MULTI_SIG = "Mult1Sig111111111111111111111111111111111111111";
const SWEEP_OWNER = Keypair.fromSeed(createHash("sha256").update("belay-t9-sweep-owner").digest()).publicKey;

/** `event` name off a decoded fan-out payload; null for any other shape. */
function eventNameOf(payload: unknown): string | null {
  if (payload && typeof payload === "object" && "event" in payload) {
    const event = (payload as Record<string, unknown>).event;
    return typeof event === "string" ? event : null;
  }
  return null;
}
const SNAP_EVENT = { equity_usd_cents: new BN(185_000), taken_at: new BN(1_765_000_000), slot: new BN(310_000_300), writer: { OrderPath: {} } };
const SETTLED_EVENT = {
  policy_pda: SWEEP_OWNER,
  agent_key: SWEEP_OWNER,
  market: new PublicKey(SOL_PERP_MARKET),
  side: { Long: {} },
  notional_usd_cents: new BN(100_000),
  risk_class: { RiskIncreasing: {} },
  outcome: { Filled: {} },
  refusal_reason: null,
  slot: new BN(310_000_300),
  landed_slot: new BN(310_000_301),
};

test("sweep_decodes_every_guardian_event_per_tx — one SweepEntry per co-tx event (I-4)", async () => {
  // The production sweep (rpcSignatureSweep) over a stubbed RPC edge whose
  // tx logs carry TWO Guardian events — the order tx shape.
  const realFetch = globalThis.fetch;
  const previousEndpoint = process.env.SOLANA_RPC_ENDPOINT;
  try {
    process.env.SOLANA_RPC_ENDPOINT = "http://127.0.0.1:8899";
    const snapLine = `Program data: ${encodeGuardianEvent("SnapshotWritten", SNAP_EVENT)}`;
    const settledLine = `Program data: ${encodeGuardianEvent("OrderSettled", SETTLED_EVENT)}`;
    globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string };
      if (body.method === "getSignaturesForAddress") {
        return Response.json({ result: [{ signature: MULTI_SIG, slot: 310_000_300 }] });
      }
      if (body.method === "getTransaction") {
        return Response.json({
          result: {
            slot: 310_000_300,
            meta: { logMessages: [snapLine, settledLine] },
          },
        });
      }
      return Response.json({ result: null });
    }) as typeof fetch;
    const sweep = rpcSignatureSweep();
    const entries = await sweep.signatures({ policyPda: POLICY, authority: SWEEP_OWNER.toBase58(), pdaIndex: 0, markets: ["SOL-PERP"] });
    assert.equal(entries.length, 2, "one SweepEntry per decoded event — not just the first");
    assert.ok(entries.every((e) => e.signature === MULTI_SIG && e.slot === 310_000_300));
    const kinds = entries.map((e) => eventNameOf(e.payload)).sort();
    assert.deepEqual(kinds, ["OrderSettled", "SnapshotWritten"]);
  } finally {
    globalThis.fetch = realFetch;
    if (previousEndpoint === undefined) delete process.env.SOLANA_RPC_ENDPOINT;
    else process.env.SOLANA_RPC_ENDPOINT = previousEndpoint;
  }
});

test("reconcile_fills_the_lost_second_event_of_a_multi_event_tx", async () => {
  // The reviewer's gap: a delivery loses the SECOND event of an order tx.
  // Event 1 (SnapshotWritten) is in the ledger; the sweep re-drives BOTH;
  // the pipeline's dedupe no-ops event 1 and LANDS the missing event 2.
  const { db, clock, control, snapshots } = await keeperSetup();
  const stream = memStream();
  const cursors = createCursors(db);
  const ledgerRepo = createLedger(db);
  const ingest = createIngest({ db, ledger: ledgerRepo, cursors, stream });
  const snapPayload = guardianEventPayload(decodeGuardianEventLine(`Program data: ${encodeGuardianEvent("SnapshotWritten", SNAP_EVENT)}`)!, MULTI_SIG, POLICY);
  const settledPayload = guardianEventPayload(decodeGuardianEventLine(`Program data: ${encodeGuardianEvent("OrderSettled", SETTLED_EVENT)}`)!, MULTI_SIG, POLICY);
  // Only the FIRST co-tx event was delivered and committed.
  const first = await ingest.process(
    { channel: "guardian_event", network: NETWORK, freshness: "live", slot: 310_000_300, sequenceNumber: 1, at: new Date(NOW).toISOString(), payload: snapPayload },
    POLICY,
  );
  assert.equal(first.outcome, "written");
  assert.equal((await db.select({ n: count() }).from(events)).length, 1);

  const keeper = startKeeper({
    adapter: fakeAdapter(),
    policies: async () => [keeperPolicy()],
    snapshots,
    tripCloser: tripCloserSpy(),
    positions: noopPositions(),
    sweep: { signatures: async () => [
      { signature: MULTI_SIG, slot: 310_000_300, payload: snapPayload },
      { signature: MULTI_SIG, slot: 310_000_300, payload: settledPayload },
    ] },
    ingest,
    control,
    leader: runLeaderElection({ control, key: LEASE_KEY, identity: "rec", clock }),
    clock,
    network: NETWORK,
  });
  await clock.advance(0); // settle the lease decision
  await clock.advance(RECONCILE_TICK_MS); // the reconcile cron re-drives the sweep
  const settledIx = LedgerKind.options.indexOf("OrderSettled");
  const repaired = await ledgerRepo.byId(`${MULTI_SIG}:${settledIx}:OrderSettled`, NETWORK);
  assert.ok(repaired !== null, "the lost second co-tx event reconciles into the ledger");
  assert.equal((await db.select({ n: count() }).from(events))[0].n, 2, "event 1 stays a single idempotent duplicate");
  const kinds = (await db.select().from(events)).map((e) => e.kind).sort();
  assert.deepEqual(kinds, ["OrderSettled", "SnapshotWritten"]);
  await keeper.stop();
});

test("daemon_wiring_surfaces_job_errors", async () => {
  // I2: the production factory wiring passes a non-null onError that
  // records/propagates — asserted through the INJECTED recorder (the
  // wiring, not the console). A control plane that fails acquisition makes
  // the election step surface through the same channel, hermetically.
  const clock = simClock(NOW);
  const control = memControl(clock);
  const failingControl: ControlClient = {
    ...control,
    async setIfAbsent(key, value, ttlSeconds) {
      await control.setIfAbsent(key, value, ttlSeconds);
      throw new Error("redis acquisition failed");
    },
  };
  const recorded: { job: string; err: unknown }[] = [];
  const previousDbUrl = process.env.DATABASE_URL;
  // The prod DB pool is constructed lazily (postgres-js connects on first
  // query) and no query ever runs in this test — no socket is opened.
  process.env.DATABASE_URL = "postgres://belay:belay@127.0.0.1:5432/belay";
  try {
    const cfg = daemonConfigFromEnv({
      DATABASE_URL: process.env.DATABASE_URL,
      UPSTASH_REDIS_REST_URL: "https://upstash.invalid",
      UPSTASH_REDIS_REST_TOKEN: "token",
      SOLANA_RPC_ENDPOINT: "https://rpc.invalid",
    });
    const handle = createDaemon(
      cfg,
      { adapter: fakeAdapter(), tripCloser: tripCloserSpy(), positions: noopPositions() },
      { clock, control: failingControl, onJobError: (job, err) => recorded.push({ job, err }) },
    );
    await clock.advance(0); // the election step fails and must surface
    await waitUntil(async () => recorded.length >= 1, "election failure surfaced");
    assert.equal(recorded[0].job, "leader");
    assert.ok(recorded[0].err instanceof Error);
    await handle.stop();
  } finally {
    if (previousDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDbUrl;
  }
});

test("subscriber_resumes_from_cursor_after_restart", async () => {
  const db = await freshDb();
  const clock = simClock(NOW);
  const stream = memStream();
  const control = memControl(clock);
  const leader = runLeaderElection({ control, key: LEASE_KEY, identity: "s1", clock });
  const cursors = createCursors(db);
  const ingest = createIngest({ db, ledger: createLedger(db), cursors, stream });
  const tracked: TrackedPolicy[] = [{ policyPda: POLICY, authority: OWNER, pdaIndex: 0, markets: ["SOL-PERP"] }];
  const adapter = fakeAdapter();
  const decoded = decodeGuardianEventLine(REFUSAL_DATA_LINE);
  assert.ok(decoded, "fixture line decodes as a Guardian event");
  const frame = (signature: string, slot: number, seq: number): VenueUpdate => ({
    channel: "guardian_event",
    network: "mainnet-fork",
    freshness: "live",
    slot,
    sequenceNumber: seq,
    at: new Date(NOW).toISOString(),
    payload: guardianEventPayload(decoded, signature, POLICY),
  });
  const startSubscriberAt = () =>
    startSubscriber({
      adapter,
      policies: async () => tracked,
      ingest,
      cursors,
      leader,
      clock,
      network: NETWORK,
    });
  const S1 = "SubSigA11111111111111111111111111111111111111";
  const S2 = "SubSigB22222222222222222222222222222222222222";
  const S3 = "SubSigC33333333333333333333333333333333333333";
  const cursorKey = `belay:${NETWORK}:subscribe:${POLICY}`;

  const sub1 = startSubscriberAt();
  await clock.advance(5_000); // election decides + the supervisor wake fires
  await settle();
  adapter.push(frame(S1, 100, 1));
  await waitUntil(() => stream.entries(`events:${POLICY}`).length === 1, "S1 ingested");
  adapter.push(frame(S2, 101, 5));
  await waitUntil(() => stream.entries(`events:${POLICY}`).length === 2, "S2 ingested");
  adapter.close();
  await sub1.stop();
  assert.deepEqual(await cursors.get(cursorKey, "venue"), { lastSlot: 101, lastSeq: 5 });

  // Restart: the at-least-once venue replay re-delivers S2 — the cursor
  // skips it BEFORE ingest, so the duplicate never reaches the pipeline
  // (whose duplicate XADD stays open by contract).
  const sub2 = startSubscriberAt();
  await clock.advance(5_000);
  await settle();
  adapter.push(frame(S2, 101, 5));
  await settle();
  assert.equal(stream.entries(`events:${POLICY}`).length, 2, "replayed S2 skipped");
  adapter.push(frame(S3, 102, 6));
  await waitUntil(() => stream.entries(`events:${POLICY}`).length === 3, "S3 ingested");
  const signatures = stream.entries(`events:${POLICY}`).map((e) => e.fields.signature).sort();
  assert.deepEqual(signatures, [S1, S2, S3].sort());
  const refusalRows = await db.select({ c: count() }).from(refusals).where(eq(refusals.policyPda, POLICY));
  assert.equal(refusalRows[0].c, 3, "no duplicate refusal row for the replay");
  assert.deepEqual(await cursors.get(cursorKey, "venue"), { lastSlot: 102, lastSeq: 6 });
  adapter.close();
  await sub2.stop();
  await leader.stop();
});
