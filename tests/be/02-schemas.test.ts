// tests/be/02-schemas.test.ts — Task 2 contract tests: every §8 response
// schema parses its §8 example object and rejects values outside the §4/§6
// closed enums (A11: enum unions verbatim, append-only order).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DelegateState,
  TripState,
  RiskClass,
  Outcome,
  RefusalReason,
  MarginHealth,
  Freshness,
  DeliveryState,
} from "../../shared/schemas/enums.ts";
import { Schemas } from "../../shared/schemas/api.ts";
import { EventsEnvelope } from "../../shared/schemas/events.ts";

test("closed enums accept exactly the §4/§6 values", () => {
  assert.deepEqual(
    DelegateState.options,
    ["wallet_authority", "policy_pda"],
  );
  assert.deepEqual(TripState.options, ["armed", "reduce_only", "killed"]);
  assert.deepEqual(RiskClass.options, [
    "risk_increasing",
    "reduce_only",
    "cancel",
    "policy_transition",
  ]);
  assert.deepEqual(Outcome.options, ["filled", "refused", "pending", "unknown"]);
  assert.deepEqual(MarginHealth.options, ["healthy", "watch", "danger", "at_risk"]);
  assert.deepEqual(Freshness.options, ["live", "delayed", "stale", "disagrees"]);
  assert.deepEqual(DeliveryState.options, ["pending", "sent", "delivered", "failed"]);
  assert.deepEqual(RefusalReason.options, [
    "UnauthorizedAgent",
    "NotDelegated",
    "AlreadyDelegated",
    "TraderAccountExists",
    "NoTraderAccount",
    "StaleBaseline",
    "DailyLossLimit",
    "MarketNotAllowed",
    "ExposureCapExceeded",
    "LeverageCapExceeded",
    "SlippageBandExceeded",
    "VenueTripwire",
    "ConditionNotMet",
    "BadReturnData",
    "OwnerOnly",
    "VenueReadStale",
    "UpstreamFatal",
  ]);
});

test("closed enums reject values outside §4", () => {
  assert.throws(() => TripState.parse("paused"));
  assert.throws(() => Freshness.parse("unknown"));
  assert.throws(() => Outcome.parse("reverted"));
  assert.throws(() => RefusalReason.parse("RateLimited"));
});

test("GET /api/state body parses", () => {
  Schemas.state.parse({
    policy: { delegate_state: "policy_pda", trip_state: "armed" },
    rope: { maxLeverage: 3 },
    tripState: "armed",
    freshness: "live",
    ownerStatusLine: "Armed · 3x cap",
  });
  assert.throws(() => Schemas.state.parse({ tripState: "paused", freshness: "live" }));
});

test("GET /api/positions body parses with agreement + ttl.assumptions", () => {
  const parsed = Schemas.positions.parse([
    {
      market: "SOL-PERP",
      side: "Long",
      size: 12.5,
      entry: 148.32,
      collateral: 620.0,
      liqPriceVenue: 121.4,
      liqPriceModelled: 121.55,
      agreement: "agree",
      marginHealth: "healthy",
      ttl: { seconds: 3600, assumptions: "mark = venue oracle" },
      asOf: { slot: 12345, at: "2026-12-06T00:00:00Z" },
    },
  ]);
  assert.equal(parsed[0].agreement, "agree");
  assert.throws(() =>
    Schemas.positions.parse([
      { market: "SOL-PERP", side: "Long", size: 1, entry: 1, collateral: 1, liqPriceVenue: 1, liqPriceModelled: 1, agreement: "agrees", marginHealth: "healthy", ttl: { seconds: 1, assumptions: "" }, asOf: {} },
    ]),
  );
});

test("GET /api/rope body parses with baseline.fresh", () => {
  const parsed = Schemas.rope.parse({
    maxLeverage: 3,
    markets: ["SOL-PERP"],
    dailyLossLimitUsd: 250,
    autoCloseEnabled: true,
    maxSlippageBp: 100,
    lostTodayUsd: 40,
    baseline: { equityUsd: 1850.0, takenAt: "2026-12-05T23:30:00Z", ageMinutes: 12, fresh: true },
  });
  assert.equal(parsed.baseline.fresh, true);
  assert.throws(() =>
    Schemas.rope.parse({ baseline: { equityUsd: 1, takenAt: "", ageMinutes: 0, fresh: "yes" } }),
  );
});

test("GET /api/events body parses with typed events and nextCursor", () => {
  const parsed = EventsEnvelope.parse({
    events: [
      {
        eventId: "sig123:2",
        slot: 99,
        kind: "Refusal", // closed LedgerKind union (Task 5)
        payload: { reason: "StaleBaseline" },
        digestSha256: "abc",
        receivedAt: "2026-12-06T00:00:00Z",
      },
    ],
    nextCursor: "1710000000000-0",
  });
  const [firstEvent] = parsed.events;
  assert.ok(firstEvent && "payload" in firstEvent && firstEvent.payload !== null);
  const payload = firstEvent.payload;
  assert.ok(typeof payload === "object" && "reason" in payload && payload.reason === "StaleBaseline");
  assert.throws(() => EventsEnvelope.parse({ events: [], nextCursor: 5 }));
});

test("GET /api/refusals body parses", () => {
  const parsed = Schemas.refusals.parse([
    { reason: "MarketNotAllowed", details: { market: "BTC-PERP" }, slot: 42, agentKey: "Ag3nt", at: "2026-12-06T00:00:00Z" },
  ]);
  assert.equal(parsed[0].reason, "MarketNotAllowed");
  assert.throws(() =>
    Schemas.refusals.parse([{ reason: "SomeVagueError", details: null, slot: 1, agentKey: "a", at: "" }]),
  );
});

test("POST /api/orders/build body parses as tx or typed refusal", () => {
  const tx = Schemas.ordersBuild.parse({
    transactionBase64: "AAAA",
    preflightChecks: [{ check: "slippage_band", passed: true, detail: "80bp ≤ 100bp" }],
    signers: ["Ag3nt"],
  });
  assert.ok("transactionBase64" in tx && tx.transactionBase64 === "AAAA");
  Schemas.ordersBuild.parse({ outcome: "refused", refusalReason: "SlippageBandExceeded", details: null });
  assert.throws(() =>
    Schemas.ordersBuild.parse({ outcome: "refused", refusalReason: "Meh", details: null }),
  );
});

test("POST /api/orders/submit returns the §8.2 receipt with optionals null, never absent", () => {
  const parsed = Schemas.ordersSubmit.parse({
    signature: "5ig",
    policyPda: "P0L1CY",
    kind: "order",
    outcome: "unknown",
    refusalReason: null,
    slot: 777,
    landedSlot: null,
    asOf: { slot: 777 },
    network: "mainnet-fork",
    checks: [{ check: "cpi_return", passed: false, detail: "unverified until S-4" }],
  });
  assert.equal(parsed.outcome, "unknown");
  assert.equal(parsed.landedSlot, null);
  assert.equal(parsed.network, "mainnet-fork");
  // optionals are null, never absent
  assert.throws(() =>
    Schemas.ordersSubmit.parse({
      signature: "s", policyPda: "p", kind: "order", outcome: "filled",
      refusalReason: null, slot: 1, asOf: {}, network: "mainnet-fork", checks: [],
    }),
  );
});

test("POST /api/delegate/build and /api/account/build bodies parse", () => {
  for (const schema of [Schemas.delegateBuild, Schemas.accountBuild]) {
    const parsed = schema.parse({
      transactionBase64: "AAAA",
      preflightChecks: [],
      signers: ["Own3r"],
    });
    assert.ok("signers" in parsed && Array.isArray(parsed.signers));
    if ("signers" in parsed) assert.deepEqual(parsed.signers, ["Own3r"]);
  }
});

test("delegate/account build schemas accept §8.1 in-body refusals", () => {
  // §8: AlreadyDelegated in-body on delegate, NotDelegated on revoke;
  // TraderAccountExists in-body on account/build — HTTP-200 refused bodies.
  Schemas.delegateBuild.parse({ outcome: "refused", refusalReason: "AlreadyDelegated", details: null });
  Schemas.delegateBuild.parse({ outcome: "refused", refusalReason: "NotDelegated", details: null });
  Schemas.accountBuild.parse({ outcome: "refused", refusalReason: "TraderAccountExists", details: null });
  // Outside the §8-mandated refusal set the tx arm still doesn't match a refused body:
  assert.throws(() =>
    Schemas.delegateBuild.parse({ outcome: "refused", refusalReason: null, details: null }),
  );
});

test("GET /api/account body parses as state or NoTraderAccount refusal", () => {
  Schemas.account.parse({ outcome: "refused", refusalReason: "NoTraderAccount", details: null });
  Schemas.account.parse({ authority: "Wa11et", state: { slot: 900 } });
});

test("POST /api/policy and /api/kill return §8.2 receipts", () => {
  const receipt = {
    signature: "5ig", policyPda: "P", kind: "rearm", outcome: "filled",
    refusalReason: null, slot: 2, landedSlot: 3, asOf: { at: "2026-12-06T00:00:00Z" },
    network: "mainnet-fork", checks: [],
  };
  Schemas.policy.parse(receipt);
  Schemas.kill.parse(receipt);
  assert.throws(() => Schemas.policy.parse({ ...receipt, outcome: "guessed" }));
});

test("POST /api/rescue body parses the rescue receipt", () => {
  const parsed = Schemas.rescue.parse({
    signature: "R5c",
    slot: 800,
    landedSlot: 802,
    postState: "reduce_only",
  });
  assert.equal(parsed.postState, "reduce_only");
  assert.throws(() => Schemas.rescue.parse({ signature: "R", slot: 1 }));
});

test("GET /api/venue-finding allows null until the G-7 measurement exists", () => {
  assert.equal(Schemas.venueFinding.parse(null), null);
  const finding = Schemas.venueFinding.parse({
    oracleAgeSlots: 12,
    venueAcceptedRiskIncrease: false,
    venueAcceptedReduceOnly: true,
    signature: "G7ForkMeasurementSig111111111111111111111111",
    slot: 310000900,
    measuredAt: "2026-12-06T02:45:00.000Z",
  });
  assert.ok(finding !== null);
  assert.equal(finding.oracleAgeSlots, 12);
  assert.equal(finding.venueAcceptedRiskIncrease, false);
  // An acceptance arm may be genuinely unresolvable on the fork (§13).
  const unknown = Schemas.venueFinding.parse({
    oracleAgeSlots: 0,
    venueAcceptedRiskIncrease: "unknown",
    venueAcceptedReduceOnly: "unknown",
    signature: "G7ForkMeasurementSig111111111111111111111111",
    slot: 310000901,
    measuredAt: "2026-12-06T02:50:00.000Z",
  });
  assert.ok(unknown !== null);
  assert.equal(unknown.venueAcceptedRiskIncrease, "unknown");
  assert.throws(() => Schemas.venueFinding.parse({ venue: "phoenix", finding: "guessed" }));
});

test("GET /api/health freshness is the §4 closed enum", () => {
  const parsed = Schemas.health.parse({
    ledgerLag: "0 slots",
    daemonHeartbeat: "42s ago",
    cursorLag: "0",
    freshness: "live",
  });
  assert.equal(parsed.freshness, "live");
  assert.throws(() => Schemas.health.parse({ ledgerLag: "", daemonHeartbeat: "", cursorLag: "", freshness: "paused" }));
});
