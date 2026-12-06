// tests/be/09-keeper.test.ts — Task 9 contract tests: the daemon keeper and
// subscriber (SPEC-BE §9 durability/scheduling/restart rows, §3 stage 7).
// Hourly snapshot floor (writer=keeper, ≤ 1 snapshot per policy per hour,
// §7.2 ceiling, Task 3 dedupe discipline), trip_close evaluation ≤ 5 s when
// armed with the receipt discipline (A8: unknown stays unknown, the keeper
// never fabricates; A9/§C: retry is keeper-side), the §10 kill -9
// mid-trip_close safety (chain-truth re-check on restart + dedupe by the
// receipt's signature), leader election (two instances → one runs the jobs)
// and the subscriber's cursor resume after restart (§9 Restart row).
// HERMETIC: PGlite + real migrations + the mem stream/control seams + a
// SimClock + crash injection inside the job loop — no live process, no fork
// contact, no credentials, no real sockets (controller wall).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { count, eq } from "drizzle-orm";

import { snapshots, refusals } from "../../db/schema.ts";
import { createLedger, createCursors } from "../../db/repos/ledger.ts";
import { createSnapshots, type SnapshotsRepo } from "../../db/repos/snapshots.ts";
import { createIngest } from "../../services/ingest/pipeline.ts";
import { decodeGuardianEventLine, guardianEventPayload } from "../../services/venue/guardian-events.ts";
import { memStream } from "./helpers/mem-stream.ts";
import { memControl } from "./helpers/mem-control.ts";
import { simClock, type Clock } from "../../daemon/clock.ts";
import { runLeaderElection, type ControlClient, type LeaderHandle } from "../../daemon/leader.ts";
import { RECONCILE_TICK_MS, startKeeper, tripDedupeKey, type KeeperPolicy, type SweepEntry, type TripCloser } from "../../daemon/keeper.ts";
import { createDaemon, daemonConfigFromEnv } from "../../daemon/index.ts";
import { startSubscriber, type TrackedPolicy } from "../../daemon/subscriber.ts";
import type { MarginView, SubscriptionPolicy, VenueAdapter, VenueSnapshot, VenueUpdate } from "../../services/venue/types.ts";
import type { Receipt } from "../../shared/schemas/api.ts";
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

// §8.2 receipt stub: the submit edge reports outcome unknown until the CPI
// return data is authenticated (A8) — the keeper must record it AS RECEIVED.
function tripReceipt(n: number): Receipt {
  return {
    signature: `TripCloseSig${n}111111111111111111111111111111111111`,
    policyPda: POLICY,
    kind: "trip_close",
    outcome: "unknown",
    refusalReason: null,
    slot: 900 + n,
    landedSlot: null,
    asOf: { slot: 900 + n, at: new Date(NOW).toISOString() },
    network: "mainnet-fork",
    checks: [],
  };
}

// Submit-client spy with crash injection INSIDE the job loop: flipChain runs
// when the tx lands on chain; crashBeforeReturn models kill -9 between
// submit and confirmation (the receipt never reaches the keeper).
function tripCloserSpy(): TripCloser & {
  sent: Receipt[];
  crashBeforeReturn: boolean;
  flipChain: ((receipt: Receipt) => void) | null;
} {
  const spy: TripCloser & {
    sent: Receipt[];
    crashBeforeReturn: boolean;
    flipChain: ((receipt: Receipt) => void) | null;
  } = {
    sent: [],
    crashBeforeReturn: false,
    flipChain: null,
    async tripClose(_target): Promise<Receipt> {
      const receipt = tripReceipt(this.sent.length + 1);
      this.sent.push(receipt);
      this.flipChain?.(receipt);
      if (this.crashBeforeReturn) {
        throw new Error("simulated kill -9 between submit and confirmation");
      }
      return receipt;
    },
  };
  return spy;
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
  assert.equal(spy.sent[0].policyPda, POLICY);
  assert.equal(spy.sent[0].outcome, "unknown"); // A8: recorded AS RECEIVED

  // Dedupe by the receipt's signature: later ticks re-send nothing, and the
  // only policy that fired is the armed + auto-close one.
  await clock.advance(6_000);
  await settle();
  assert.equal(spy.sent.length, 1);
  assert.equal(control.store(tripDedupeKey(NETWORK, POLICY)), spy.sent[0].signature);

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

test("crash_mid_trip_close_is_safe", async () => {
  const { db, clock, control, snapshots } = await keeperSetup();
  await seedBaseline(snapshots);
  const policies: KeeperPolicy[] = [keeperPolicy({ autoCloseEnabled: true })];
  const adapter = fakeAdapter({ equityUsdCents: 9_000_00 }); // D ≥ limit
  const spy = tripCloserSpy();
  const errors: unknown[] = [];
  const depsFields = {
    adapter,
    policies: async () => policies,
    snapshots,
    tripCloser: spy,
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

  // Phase 1 — kill -9 between submit and confirmation (Review Focus #2):
  // the tx LANDS (chain flips to killed) but the receipt never reaches the
  // keeper, so no dedupe record was written. Restart must re-evaluate via
  // the on-chain condition and land exactly ONE close.
  spy.crashBeforeReturn = true;
  spy.flipChain = () => {
    policies[0].tripState = "killed";
  };
  const instance1 = startKeeperInstance("k1");
  await clock.advance(0); // settle the lease decision before job ticks gate on it
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 1, "first send");
  assert.ok(errors.length >= 1, "the injected crash surfaced to the loop");
  await instance1.stopAll(); // process death: in-memory state discarded

  const instance2 = startKeeperInstance("k2");
  await clock.advance(0);
  await settle();
  await clock.advance(30_000); // many re-evaluation ticks after restart
  await settle();
  assert.equal(spy.sent.length, 1, "chain-truth re-check forbids a second send");
  await instance2.stopAll();

  // Phase 2 — dedupe by the receipt's signature: the tx is broadcast but the
  // chain mirror still reads armed (confirmation lag). A fresh keeper must
  // not re-send while the episode's receipt signature is on record.
  spy.crashBeforeReturn = false;
  spy.flipChain = null;
  policies[0].tripState = "armed";
  const instance3 = startKeeperInstance("k3");
  await clock.advance(0);
  await settle();
  await clock.advance(2_000);
  await waitUntil(() => spy.sent.length === 2, "new-episode send");
  await instance3.stopAll();

  const instance4 = startKeeperInstance("k4");
  await clock.advance(0);
  await settle();
  await clock.advance(30_000); // many ticks inside the dedupe TTL
  await settle();
  assert.equal(spy.sent.length, 2, "receipt-signature dedupe holds across restart");

  // The dedupe record is the lag guard, not an episode terminator: once the
  // TTL expires, an episode whose tx never confirmed is retried keeper-side
  // (A9/§C — the program retries nothing).
  await clock.advance(6 * 60_000);
  await waitUntil(() => spy.sent.length === 3, "post-TTL keeper retry");
  await instance4.stopAll();

  // No half-sent transaction: every send is a whole receipt, never torn.
  for (const receipt of spy.sent) {
    assert.ok(receipt.signature.length > 0);
    assert.equal(receipt.outcome, "unknown");
  }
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
      { adapter: fakeAdapter(), tripCloser: tripCloserSpy() },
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
