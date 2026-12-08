// tests/be/12-health.test.ts — Task 12 contract tests (SPEC-BE §8 row 11,
// §9 row 4, §13 G-7 honesty family). /api/health reports REAL values:
// ledgerLag from the ledger's own received_at (fixture ingest → measured
// lag), daemonHeartbeat from the Daemon's Redis pulse (a missing or expired
// pulse reports stale; unconfigured Redis reports absent — never a green
// heartbeat), cursorLag from the §9-row-4 cursor-vs-chain diff, freshness
// derived from those probes. The reconcile cron catches a missed cursor: a
// policy whose ingest cursor lags chain height beyond the bound is flagged
// (onCursorLag) in the same pass whose chain sweep re-drives the missed
// events. venue-finding on fork-day1 serves the RECORDED gate evidence
// (infra/fork/gates/evidence/g7.json) verbatim — pass:false and the
// measured finding, never a prettified copy. HERMETIC: PGlite + real
// migrations + mem-control/mem-stream + a SimClock; no live Redis/RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

import { createCursors, createLedger, type Db } from "../../db/repos/ledger.ts";
import { createSnapshots } from "../../db/repos/snapshots.ts";
import { createIngest } from "../../services/ingest/pipeline.ts";
import { decodeGuardianEventLine, guardianEventPayload } from "../../services/venue/guardian-events.ts";
import {
  createHealthApi,
  heartbeatKey,
  HEARTBEAT_TTL_S,
  LEDGER_LAG_BOUND_MS,
} from "../../services/health.ts";
import { CURSOR_LAG_BOUND_SLOTS } from "../../services/reconcile.ts";
import { createVenueFindingApi } from "../../services/venue-finding.ts";
import { memControl } from "./helpers/mem-control.ts";
import { memStream } from "./helpers/mem-stream.ts";
import { simClock } from "../../daemon/clock.ts";
import { runLeaderElection } from "../../daemon/leader.ts";
import {
  RECONCILE_TICK_MS,
  startKeeper,
  type KeeperPolicy,
  type SignatureSweep,
  type TripCloser,
} from "../../daemon/keeper.ts";
import type {
  MarginView,
  SubscriptionPolicy,
  VenueAdapter,
  VenueSnapshot,
} from "../../services/venue/types.ts";
import { LedgerKind } from "../../shared/schemas/enums.ts";

const NETWORK = "mainnet-fork";
const POLICY = "Po1icy111111111111111111111111111111111111";
const POLICY_B = "Po1icyBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const OWNER = "Wa11et1111111111111111111111111111111111111";
const LEASE_KEY = "belay:test:daemon:leader";
const NOW = Date.parse("2026-12-06T10:00:00.000Z");
// Recorded Guardian Refusal event line (same fixture as 05-ingest/09-keeper).
const REFUSAL_DATA_LINE =
  "Program data: n/fH9veUz7wBYgN4nwVFEoto85/UQi6wgkv10hcwwAKCVT8jZChgjILkOXoSAAAAAAAAAAAAAAA=";

async function freshDb() {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "db/drizzle" });
  return db;
}

// Let async microtask chains (clock-driven loop bodies, lease acquisition)
// settle: yield macrotask TURNS — the SimClock owns domain time.
async function settle(turns = 6) {
  for (let i = 0; i < turns; i++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

function keeperPolicy(): KeeperPolicy {
  return {
    policyPda: POLICY,
    ownerWallet: OWNER,
    tripState: "armed",
    autoCloseEnabled: false,
    dailyLossLimitUsd: 500_00,
    markets: ["SOL-PERP"],
  };
}

// Minimum VenueAdapter the keeper jobs touch in this test: one live margin
// view (the hourly snapshot tick at t=0), everything else unused.
function quietAdapter(): VenueAdapter {
  const view = (): MarginView => ({
    equityUsdCents: 9_900_00,
    slot: 800,
    network: "mainnet-fork",
    freshness: "live",
    source: "hawkeye_view_margin",
    at: new Date(NOW).toISOString(),
  });
  return {
    network: "mainnet-fork",
    async *subscribe(): AsyncIterable<never> {},
    async resync(): Promise<VenueSnapshot> {
      throw new Error("not used in this test");
    },
    async marginView(_policy: SubscriptionPolicy): Promise<MarginView> {
      return view();
    },
    freshness() {
      return "live";
    },
  };
}

function noopTripCloser(): TripCloser {
  return {
    async broadcastTripClose(): Promise<never> {
      throw new Error("not used in this test");
    },
    async confirmTripClose(): Promise<never> {
      throw new Error("not used in this test");
    },
  };
}

async function ingestRefusal(db: Db, signature: string, slot: number) {
  const decoded = decodeGuardianEventLine(REFUSAL_DATA_LINE);
  assert.ok(decoded, "fixture line decodes as a Guardian event");
  const ingest = createIngest({ db, ledger: createLedger(db), cursors: createCursors(db), stream: memStream() });
  const result = await ingest.process(
    {
      channel: "guardian_event",
      network: NETWORK,
      freshness: "live",
      slot,
      sequenceNumber: 1,
      at: new Date(NOW).toISOString(),
      payload: guardianEventPayload(decoded, signature, POLICY),
    },
    POLICY,
  );
  assert.equal(result.outcome, "written", "fixture ingest commits");
  return ingest;
}

test("health_reports_real_lag_after_ingest", async () => {
  const db = await freshDb();
  // Wall-clock basis: the ledger's received_at is written by the DB
  // (defaultNow), so the probe's now() is wall clock too — the lag below is
  // a REAL measured lag, never a fixture-conjured one.
  const startedAt = Date.now();
  // The Daemon's Redis pulse (keeper heartbeat job): written 1 s ago.
  const control = memControl();
  await control.set(heartbeatKey(NETWORK), new Date(startedAt - 1_000).toISOString(), {
    ttlSeconds: HEARTBEAT_TTL_S,
  });
  await ingestRefusal(db, "HealthSig11111111111111111111111111111111111", 100);
  const now = startedAt + 2_000;

  const api = createHealthApi({
    db: () => db,
    pulse: control,
    network: NETWORK,
    now: () => now,
  });
  const res = await api.get();
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, string>;
  // REAL lag, measured from the ledger's received_at — not a stub "unknown".
  const lagMs = Number.parseInt(body.ledgerLag, 10);
  assert.ok(!Number.isNaN(lagMs), `ledgerLag is a measured ms value, got ${body.ledgerLag}`);
  assert.ok(lagMs >= 0, "the lag is never negative");
  assert.ok(
    lagMs < LEDGER_LAG_BOUND_MS,
    `fixture ingest → measured lag inside the bound (got ${body.ledgerLag})`,
  );
  assert.equal(body.daemonHeartbeat, "live", "fresh pulse reports live");
  assert.equal(body.cursorLag, "unknown:no-chain", "no RPC configured → honest unknown");
  assert.equal(body.freshness, "live");

  // Cursor-vs-chain diff (§9 row 4): chain at 130, cursor at 100 → 30 slots,
  // inside the bound → freshness stays live; past the bound → delayed.
  const api30 = createHealthApi({
    db: () => db,
    pulse: control,
    network: NETWORK,
    chainSlot: async () => 130,
    now: () => now,
  });
  assert.equal((await (await api30.get()).json() as Record<string, string>).cursorLag, "30 slots");
  const apiLagging = createHealthApi({
    db: () => db,
    pulse: control,
    network: NETWORK,
    chainSlot: async () => 100 + CURSOR_LAG_BOUND_SLOTS + 1,
    now: () => now,
  });
  assert.equal(
    (await (await apiLagging.get()).json() as Record<string, string>).freshness,
    "delayed",
    "cursor lag beyond the bound delays freshness",
  );

  // The stuck policy is the truth (min aggregation): with one policy fresh
  // at the chain tip and one frozen at slot 100, cursorLag reflects the
  // STUCK one — never the greener max.
  const cursors = createCursors(db);
  await cursors.set(`ingest:${POLICY}`, "events", 400, 0, NETWORK);
  await cursors.set(`ingest:${POLICY_B}`, "events", 100, 0, NETWORK);
  // The WS subscriber's resume row (same table, different population) must
  // be excluded: a frozen venue resume cursor must not read falsely delayed.
  await cursors.set(`belay:${NETWORK}:subscribe:${POLICY}`, "venue", 0, 0, NETWORK);
  const apiTwoPolicies = createHealthApi({
    db: () => db,
    pulse: control,
    network: NETWORK,
    chainSlot: async () => 400,
    now: () => now,
  });
  assert.equal(
    (await (await apiTwoPolicies.get()).json() as Record<string, string>).cursorLag,
    "300 slots",
    "a stuck policy is not masked by fresh ones",
  );

  // Honesty family: unconfigured Redis → absence reported, never green.
  const noRedis = createHealthApi({ db: () => db, pulse: null, network: NETWORK, now: () => now });
  const dead = (await (await noRedis.get()).json()) as Record<string, string>;
  assert.equal(dead.daemonHeartbeat, "absent:no-redis");
  assert.equal(dead.freshness, "stale", "absent heartbeat → stale, never fabricated live");

  // An expired pulse reads as stale too: no key under the heartbeat name.
  const staleApi = createHealthApi({ db: () => db, pulse: memControl(), network: NETWORK, now: () => now });
  const staleBody = (await (await staleApi.get()).json()) as Record<string, string>;
  assert.equal(staleBody.daemonHeartbeat, "stale:no-pulse", "absent/expired pulse → stale");
  assert.equal(staleBody.freshness, "stale");
});

test("venue_finding_serves_recorded_finding", async () => {
  const db = await freshDb();
  const clock = simClock(NOW);
  // The gate arm rides its OWN knob (gateEvidence), never the network
  // namespace: ForkNetwork is a §4 literal, so the row namespace stays
  // "mainnet-fork" while the GET serves the recorded evidence verbatim.
  const api = createVenueFindingApi({
    db,
    now: () => new Date(clock.now()),
    network: NETWORK,
    gateEvidence: "g7",
  });
  const res = await api.get();
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  // Served from the recorded gate evidence file, read at request time —
  // verbatim: the WALL-6 measured failure is product data, never prettified.
  const file = JSON.parse(
    readFileSync("infra/fork/gates/evidence/g7.json", "utf8"),
  ) as Record<string, unknown>;
  assert.deepEqual(body, file);
  const asOf = JSON.parse(res.headers.get("x-as-of") ?? "{}") as { network?: string };
  assert.equal(asOf.network, NETWORK);

  // The §13 finding fields are NOT fabricated from the evidence file: off
  // fork-day1 the GET stays pinned to the Neon record — null until measured.
  const mainnet = await createVenueFindingApi({
    db,
    now: () => new Date(clock.now()),
    network: "mainnet-fork",
  }).get();
  assert.equal(await mainnet.json(), null, "mainnet arm stays null until a real measurement lands");
});

test("reconcile_cron_catches_missed_cursor", async () => {
  const db = await freshDb();
  const clock = simClock(NOW);
  const control = memControl(clock);
  const cursors = createCursors(db);
  // A policy whose ingest cursor is STUCK at slot 100 while the chain sits
  // at 400: the §9-row-4 diff must catch it in the reconcile pass.
  await cursors.set(`ingest:${POLICY}`, "events", 100, 0, NETWORK);
  const stream = memStream();
  const ingest = createIngest({ db, ledger: createLedger(db), cursors, stream });
  const decoded = decodeGuardianEventLine(REFUSAL_DATA_LINE);
  assert.ok(decoded, "fixture line decodes as a Guardian event");
  const MISSED = "MissedSig1111111111111111111111111111111111111";
  const sweep: SignatureSweep = {
    signatures: async () => [
      { signature: MISSED, slot: 100, payload: guardianEventPayload(decoded, MISSED, POLICY) },
    ],
    chainHeight: async () => 400,
  };
  const lags: Array<{ policyPda: string; lagSlots: number; cursorSlot: number; chainSlot: number }> = [];
  const keeper = startKeeper({
    adapter: quietAdapter(),
    policies: async () => [keeperPolicy()],
    snapshots: createSnapshots(db),
    tripCloser: noopTripCloser(),
    positions: { positions: async () => [] },
    sweep,
    ingest,
    cursors,
    control,
    leader: runLeaderElection({ control, key: LEASE_KEY, identity: "rec", clock }),
    clock,
    network: NETWORK,
    onCursorLag: (policyPda, lag) =>
      lags.push({
        policyPda,
        lagSlots: lag.lagSlots,
        cursorSlot: lag.cursorSlot,
        chainSlot: lag.chainSlot,
      }),
  });
  await clock.advance(0); // settle the lease decision before job ticks gate on it
  await settle();
  await clock.advance(RECONCILE_TICK_MS); // the reconcile cron pass
  assert.deepEqual(
    lags,
    [{ policyPda: POLICY, lagSlots: 300, cursorSlot: 100, chainSlot: 400 }],
    "the missed cursor is caught with the measured lag",
  );
  assert.ok(lags[0]?.lagSlots > CURSOR_LAG_BOUND_SLOTS, "the lag is beyond the bound");
  // Same pass, §3 stage 4: the chain sweep re-drives the missed event into
  // the ledger (the pipeline's dedupe stays the sole truth arbiter).
  const refusalIx = LedgerKind.options.indexOf("Refusal");
  const repaired = await createLedger(db).byId(`${MISSED}:${refusalIx}:Refusal`, NETWORK);
  assert.ok(repaired !== null, "the missed event re-drives from the chain sweep");
  assert.equal(repaired?.slot, 100);
  await keeper.stop();
});
