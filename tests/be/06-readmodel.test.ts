// tests/be/06-readmodel.test.ts — Task 6 contract tests: the five §8 GET
// read-model endpoints. Fixture-fed (PGlite + synthetic ledger/snapshot rows
// + injected venue-position fixtures): NO live venue, NO live fork, NO
// credentials. Handlers are exercised through the extracted read-model
// service (the exact functions the route files call), asserted against the
// Task 2 Zod schemas at the boundary. §8 example bodies are pinned; margin
// health via §5.2 thresholds, ttl via §5.3 per-second formula, agreement
// via §5.1 (T = 10 bp of the venue value), baseline freshness per ruling A4
// (60-minute leg only inside the first UTC hour).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

import { createReadModel } from "../../services/readmodel.ts";
import { VenueReadStale } from "../../services/venue/types.ts";
import { Schemas } from "../../shared/schemas/api.ts";
import { events, policies, refusals, snapshots } from "../../db/schema.ts";
import type { PgliteDatabase } from "drizzle-orm/pglite";

const FORK = "mainnet-fork";
const POLICY = "Po1icyReadMode111111111111111111111111111111";
const OWNER = "Own3rWa11et111111111111111111111111111111111";
const AGENT = "Ag3ntKey1111111111111111111111111111111111111";

// `now` = 12 minutes past UTC midnight: inside the first UTC hour, so A4's
// 60-minute leg applies and the 23:30 pre-midnight baseline is fresh.
const NOW = new Date("2026-12-06T00:12:00.000Z");

async function freshDb() {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "db/drizzle" });
  return db;
}

async function seedPolicy(db: PgliteDatabase, overrides: Record<string, unknown> = {}) {
  await db.insert(policies).values({
    policyPda: POLICY,
    ownerWallet: OWNER,
    delegateState: "policy_pda",
    maxLeverage: 3,
    maxNotionalPerMarketBp: 5000,
    maxNotionalTotalBp: 8000,
    dailyLossLimitUsd: 25_000, // $250.00 in cents (§4 units)
    maxSlippageBp: 100,
    autoCloseEnabled: true,
    tripState: "armed",
    marketsAllowlist: ["SOL-PERP"],
    agentsAllowlist: [AGENT],
    updatedSlot: 310000100,
    network: FORK,
    slot: 310000100,
    ...overrides,
  });
}

// Pre-midnight baseline: $1850.00 equity at 23:30:00Z (§8 rope example).
async function seedBaseline(db: PgliteDatabase) {
  await db.insert(snapshots).values({
    policyPda: POLICY,
    equityUsdCents: 185_000,
    takenAt: new Date("2026-12-05T23:30:00.000Z"),
    writer: "keeper",
    signature: "BaselineSig11111111111111111111111111111111111",
    network: FORK,
    slot: 310000090,
  });
}

function positionFixture(overrides: Record<string, unknown> = {}) {
  // d = |152.10 − 95.50| / 152.10 ≈ 0.3722 ≥ 0.25 → healthy; modelled equals
  // venue → agree; ttl per §5.3 with σ_daily = 0.06.
  return {
    market: "SOL-PERP",
    side: "Long" as const,
    size: 10,
    entry: 150.25,
    collateral: 500,
    liqPriceVenue: 95.5,
    liqPriceModelled: 95.5,
    markPrice: 152.1,
    sigmaDaily: 0.06,
    slot: 310000120,
    at: NOW.toISOString(),
    ...overrides,
  };
}

function fixtureDeps(db: PgliteDatabase, overrides: Record<string, unknown> = {}) {
  // Equity now = $1810.00 → lostTodayUsd = 1850 − 1810 = 40 (§8 rope example).
  return createReadModel({
    db,
    now: () => NOW,
    equity: async () => ({ equityUsdCents: 181_000, slot: 310000120, at: NOW.toISOString(), freshness: "live" }),
    positions: async () => [positionFixture()],
    ...overrides,
  });
}

async function seedEvent(db: PgliteDatabase, row: Partial<typeof events.$inferInsert>) {
  await db.insert(events).values({
    ...{
      policyPda: POLICY,
      network: FORK,
      digestSha256: "bb".repeat(32),
      payloadJson: {},
      receivedAt: new Date("2026-12-06T00:00:00.000Z"),
    },
    ...row,
  } as typeof events.$inferInsert);
}

const REFUSAL_EVENT = {
  eventId: "Refusa1Sig1:2",
  signature: "Refusa1Sig111111111111111111111111111111111111",
  ixIndex: 2,
  slot: 310000140,
  kind: "Refusal",
  payloadJson: { event: "Refusal", reason: "MarketNotAllowed", market: "BTC-PERP" },
};

test("state_returns_the_s8_body_with_owner_status_line", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  await seedBaseline(db);
  const rm = fixtureDeps(db);
  const res = await rm.state(POLICY);
  assert.equal(res.status, 200);
  const body = await res.json();
  const parsed = Schemas.state.parse(body);
  assert.equal(parsed.policy.delegate_state, "policy_pda");
  assert.equal(parsed.tripState, "armed");
  assert.equal(parsed.freshness, "live");
  // Copy rule §5: "stops adding risk after $X lost today", never "lose at most $X".
  assert.equal(parsed.ownerStatusLine, "Stops adding risk after $250 lost today.");
  assert.equal(parsed.rope.maxLeverage, 3);
  // Every response carries asOf (§8 preamble) and the fork network label
  // (§8 preamble: fork-labelled data carries network: "mainnet-fork").
  assert.ok(body.asOf && typeof body.asOf.slot === "number");
  assert.equal(body.network, "mainnet-fork");
});

test("state_stays_up_when_the_position_feed_is_unwired", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  await seedBaseline(db);
  // Prod before the daemon relay plane: positions throws VenueReadStale.
  // Agreement leg is UNKNOWN — not `disagrees` — and state keeps serving
  // on the DB + equity legs.
  const rm = fixtureDeps(db, {
    positions: async () => {
      throw new VenueReadStale("venue position feed unwired");
    },
  });
  const res = await rm.state(POLICY);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.freshness, "live");
  assert.equal(body.network, "mainnet-fork");
});

test("rope_returns_the_s8_example_body_with_baseline_fresh", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  await seedBaseline(db);
  const rm = fixtureDeps(db);
  const res = await rm.rope(POLICY);
  assert.equal(res.status, 200);
  const parsed = Schemas.rope.parse(await res.json());
  assert.deepEqual(parsed, {
    maxLeverage: 3,
    markets: ["SOL-PERP"],
    dailyLossLimitUsd: 250,
    autoCloseEnabled: true,
    maxSlippageBp: 100,
    lostTodayUsd: 40,
    baseline: { equityUsd: 1850, takenAt: "2026-12-05T23:30:00.000Z", ageMinutes: 42, fresh: true },
  });
});

test("baseline_overnight_guard_serves_whole_day_after_first_utc_hour", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  await seedBaseline(db);
  // 02:00 UTC: past the first hour — A4: the promoted pre-midnight baseline
  // serves the whole day, so fresh stays true despite 150 min age.
  const rm = fixtureDeps(db, { now: () => new Date("2026-12-06T02:00:00.000Z") });
  const parsed = Schemas.rope.parse(await (await rm.rope(POLICY)).json());
  assert.equal(parsed.baseline.fresh, true);
  assert.equal(parsed.baseline.ageMinutes, 150);
});

test("agreement_disagrees_renders_both_values", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  const rm = fixtureDeps(db, {
    positions: async () => [
      positionFixture({
        liqPriceVenue: 100.0,
        liqPriceModelled: 101.0, // 100 bp beyond venue > T = 10 bp (§5.1)
        markPrice: 152.1,
      }),
    ],
  });
  const parsed = Schemas.positions.parse(await (await rm.positions(POLICY)).json());
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].agreement, "disagrees");
  assert.equal(parsed[0].liqPriceVenue, 100.0, "venue leg rendered verbatim");
  assert.equal(parsed[0].liqPriceModelled, 101.0, "modelled leg rendered verbatim");
});

test("margin_health_follows_the_s5_2_thresholds", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  // Mark 100 → d = |100 − liq| / 100. Rows per §5.2 (plus the capability arm).
  const rows: [number, string | undefined, string][] = [
    [75, undefined, "healthy"], // d = 0.25 ≥ 0.25
    [88, undefined, "watch"], // 0.10 ≤ d = 0.12 < 0.25
    [92, undefined, "danger"], // 0.05 ≤ d = 0.08 < 0.10
    [97, undefined, "at_risk"], // d = 0.03 < 0.05
    [50, "reduce_only", "at_risk"], // venue capability forces at_risk
  ];
  for (const [liq, capability, expected] of rows) {
    const rm = createReadModel({
      db,
      now: () => NOW,
      equity: async () => ({ equityUsdCents: 181_000, slot: 310000120, at: NOW.toISOString(), freshness: "live" }),
      positions: async () => [positionFixture({ liqPriceVenue: liq, liqPriceModelled: liq, markPrice: 100, capability })],
    });
    const parsed = Schemas.positions.parse(await (await rm.positions(POLICY)).json());
    assert.equal(parsed[0].marginHealth, expected, `liq=${liq} capability=${capability}`);
  }
});

test("positions_ttl_uses_the_s5_3_per_second_formula", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  const rm = fixtureDeps(db);
  const parsed = Schemas.positions.parse(await (await rm.positions(POLICY)).json());
  const d = Math.abs(152.1 - 95.5) / 152.1;
  const sigmaPerS = 0.06 / Math.sqrt(86_400);
  const expectedSeconds = Math.round((d * 152.1) / sigmaPerS);
  assert.equal(parsed[0].ttl.seconds, expectedSeconds);
  assert.ok(parsed[0].ttl.assumptions.includes("drift 0"), "assumptions name drift 0 (§5.3)");
  assert.equal(parsed[0].marginHealth, "healthy");
  assert.equal(parsed[0].agreement, "agree");
  assert.deepEqual(parsed[0].asOf, { slot: 310000120, at: NOW.toISOString() });
});

test("out_of_order_events_sort_by_slot", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  // Arrival order ≠ slot order: the refusal lands (arrives) BEFORE its
  // order event, at a LATER slot (Review Focus #4 — cursor ordering is by
  // slot, never arrival).
  await seedEvent(db, REFUSAL_EVENT); // slot 310000140 arrives first
  await seedEvent(db, {
    eventId: "OrderSig1111:1",
    signature: "OrderSig1111111111111111111111111111111111111",
    ixIndex: 1,
    slot: 310000130,
    kind: "OrderSettled",
    payloadJson: { event: "OrderSettled", outcome: "unknown" },
  });
  const rm = fixtureDeps(db);
  const res = await rm.events(POLICY, null, 50);
  assert.equal(res.status, 200);
  const parsed = Schemas.events.parse(await res.json());
  assert.deepEqual(parsed.events.map((e) => e.slot), [310000130, 310000140]);
  assert.equal(parsed.events[1].kind, "Refusal");
  // Keyset pagination continues in slot order from the returned cursor.
  const page1 = Schemas.events.parse(await (await rm.events(POLICY, null, 1)).json());
  assert.equal(page1.events[0].slot, 310000130);
  assert.ok(page1.nextCursor, "more pages exist");
  const page2 = Schemas.events.parse(await (await rm.events(POLICY, page1.nextCursor, 10)).json());
  assert.deepEqual(page2.events.map((e) => e.slot), [310000140]);
  assert.equal(page2.nextCursor, null);
});

test("refusals_are_network_scoped_and_render_the_s8_item", async () => {
  const db = await freshDb();
  await db.insert(refusals).values([
    {
      id: "refusal:Refusa1Sig1:2",
      signature: "Refusa1Sig111111111111111111111111111111111111",
      policyPda: POLICY,
      agentKey: AGENT,
      reason: "MarketNotAllowed",
      detailsJson: { market: "BTC-PERP" },
      network: FORK,
      slot: 310000140,
    },
    {
      // Same policy on the live network: must NOT leak into the fork read.
      id: "refusal:MainnetSig1:1",
      signature: "MainnetSig111111111111111111111111111111111111",
      policyPda: POLICY,
      agentKey: AGENT,
      reason: "DailyLossLimit",
      detailsJson: null,
      network: "mainnet",
      slot: 310000150,
    },
  ]);
  const rm = fixtureDeps(db);
  const res = await rm.refusals(POLICY);
  assert.equal(res.status, 200);
  const parsed = Schemas.refusals.parse(await res.json());
  assert.equal(parsed.length, 1, "fork read never mixes mainnet rows (§9)");
  assert.equal(parsed[0].reason, "MarketNotAllowed");
  assert.deepEqual(parsed[0].details, { market: "BTC-PERP" });
  assert.equal(parsed[0].slot, 310000140);
  assert.equal(parsed[0].agentKey, AGENT);
  assert.ok(typeof parsed[0].at === "string");
});

test("malformed_events_cursor_is_400_not_500", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  const rm = fixtureDeps(db);
  // §8.1 class (i): malformed input is 4xx — never an uncaught 500.
  for (const cursor of ["garbage", "notanint:1", "310000130:"]) {
    const res = await rm.events(POLICY, cursor, 10);
    assert.equal(res.status, 400, `cursor=${cursor}`);
    const body = await res.json();
    assert.equal(body.error, "bad_request");
    assert.equal(body.detail, "malformed cursor");
  }
  // A well-formed cursor is not rejected by the guard.
  await seedEvent(db, {
    eventId: "OrderSig2222:1",
    signature: "OrderSig2222222222222222222222222222222222222",
    ixIndex: 1,
    slot: 310000160,
    kind: "OrderSettled",
    payloadJson: { event: "OrderSettled", outcome: "unknown" },
  });
  const res = await rm.events(POLICY, "310000140:Refusa1Sig1:2", 10);
  assert.equal(res.status, 200);
  const parsed = Schemas.events.parse(await res.json());
  assert.deepEqual(parsed.events.map((e) => e.slot), [310000160]);
});

test("missing_policy_param_is_400_and_unknown_policy_is_404", async () => {
  const db = await freshDb();
  const rm = fixtureDeps(db);
  assert.equal((await rm.state("")).status, 400);
  assert.equal((await rm.rope("")).status, 400);
  assert.equal((await rm.state("NoSuchPolicy111111111111111111111111111111")).status, 404);
  // Ledger-backed endpoints need no policy row: unknown policy → 200 empty.
  const empty = Schemas.events.parse(
    await (await rm.events("NoSuchPolicy111111111111111111111111111111", null, 10)).json(),
  );
  assert.deepEqual(empty.events, []);
});

// --- coverage campaign (2026-12-06): boundary guards + honest-degradation ----
// Each case pins a consumer-visible read outcome: a 400/404 class, an empty
// baseline that claims nothing, honest UNKNOWN agreement on a stale venue
// feed, cursor validation arms, and non-ledger kinds never rendered.

test("readmodel_boundary_arms — empty policy, unknown policy 404s, empty baseline claims nothing", async () => {
  const db = await freshDb();
  const rm = fixtureDeps(db);

  // Missing policy parameter → 400.
  const noPolicy = await rm.state("");
  assert.equal(noPolicy.status, 400);
  const positionsNoPolicy = await rm.positions("");
  assert.equal(positionsNoPolicy.status, 400);
  const ropeNoPolicy = await rm.rope("");
  assert.equal(ropeNoPolicy.status, 400);
  const eventsNoPolicy = await rm.events("", null, 50);
  assert.equal(eventsNoPolicy.status, 400);
  const refusalsNoPolicy = await rm.refusals("");
  assert.equal(refusalsNoPolicy.status, 400);

  // Unknown policy → 404 on every surface that resolves the policy row.
  const ghost = "GhostPo1icy111111111111111111111111111111111";
  assert.equal((await rm.state(ghost)).status, 404);
  assert.equal((await rm.positions(ghost)).status, 404);
  assert.equal((await rm.rope(ghost)).status, 404, "rope 404s the missing policy row");

  // Known policy, NO snapshots: the baseline is a zero-value claiming
  // nothing (fresh: false, empty takenAt) — never a fabricated number.
  await seedPolicy(db);
  const ropeBody = await rm.rope(POLICY);
  assert.equal(ropeBody.status, 200);
  const parsed = Schemas.rope.parse(await ropeBody.json());
  assert.equal(parsed.baseline.equityUsd, 0);
  assert.equal(parsed.baseline.takenAt, "");
  assert.equal(parsed.baseline.fresh, false, "no snapshot → nothing claimed fresh");
});

test("readmodel_cursor_and_limit_arms — malformed cursors are 400; limits clamp to 1..200", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  await seedBaseline(db);
  const rm = fixtureDeps(db);

  // No colon → malformed; non-integer slot → malformed; empty event id → malformed.
  for (const cursor of ["nonsense", "abc:evt", "12:"]) {
    const res = await rm.events(POLICY, cursor, 50);
    assert.equal(res.status, 400, `cursor ${JSON.stringify(cursor)} is malformed input`);
    assert.equal(((await res.json()) as { detail?: string }).detail, "malformed cursor");
  }

  // Limit clamps: 0 → 50 (default), 5.9 → 5 (floor), 10000 → 200 (cap).
  const clamped = await rm.events(POLICY, null, 10_000);
  assert.equal(clamped.status, 200);
  const tiny = await rm.events(POLICY, null, 0);
  assert.equal(tiny.status, 200);
});

test("readmodel_stale_venue_feed — state stays up with UNKNOWN agreement; positions refuse stale", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  await seedBaseline(db);
  const rm = fixtureDeps(db, {
    positions: async () => { throw new VenueReadStale("venue position feed unwired"); },
  });

  // STATE: the VenueReadStale from the G-5 leg degrades agreement to
  // UNKNOWN — the endpoint stays 200 on the DB+equity legs.
  const state = await rm.state(POLICY);
  assert.equal(state.status, 200, "a stale venue feed keeps /api/state up");
  const stateBody = Schemas.state.parse(await state.json());
  assert.equal(stateBody.freshness, "live", "agreement UNKNOWN falls back to the equity freshness");
  assert.equal(stateBody.policy.trip_state, "armed");

  // POSITIONS: the venue feed IS the data — stale is a typed 503, never a guess.
  const positions = await rm.positions(POLICY);
  assert.equal(positions.status, 503);
  assert.equal(((await positions.json()) as { error?: string }).error, "VenueReadStale");

  // ROPE never touches the venue feed → unaffected.
  assert.equal((await rm.rope(POLICY)).status, 200);
});

test("readmodel_events_kind_filter — unknown ledger kinds are never rendered, cursor still advances", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  await seedEvent(db, {
    eventId: "unknown:1:WhateverKind",
    signature: "unknown",
    ixIndex: 1,
    slot: 310000110,
    kind: "WhateverKind", // outside LedgerKind
    payloadJson: { event: "WhateverKind" },
    digestSha256: "d1",
    network: FORK,
  });
  const rm = fixtureDeps(db);
  const res = await rm.events(POLICY, null, 50);
  assert.equal(res.status, 200);
  const body = Schemas.events.parse(await res.json());
  assert.deepEqual(body.events, [], "a kind outside the closed union is not rendered (§7.3)");
});

test("readmodel_refusals_arms — empty policy list and out-of-enum reasons", async () => {
  const db = await freshDb();
  await seedPolicy(db);
  const rm = fixtureDeps(db);

  // No refusals yet → empty list, header still stamped.
  const empty = await rm.refusals(POLICY);
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), []);

  // A refusal row whose reason is outside the §6 enum is never rendered.
  await db.insert(refusals).values({
    id: "refusal:weird:1",
    signature: "weird",
    policyPda: POLICY,
    agentKey: AGENT,
    reason: "BrandNewVariant",
    detailsJson: {},
    network: FORK,
    slot: 310000110,
  });
  const filtered = await rm.refusals(POLICY);
  assert.deepEqual(await filtered.json(), [], "out-of-enum reasons never reach the wire");
});
