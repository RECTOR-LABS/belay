// tests/be/11-alerts.test.ts — Task 11 contract tests: honest-copy alert
// fan-out with delivery receipts (SPEC-BE §4 delivery entity, §9 delivery
// semantics + idempotency row, SPEC-UIUX §11 binding copy). The S-10
// strings are asserted verbatim — a paraphrase fails. Dedupe is the
// (rule, event_id) key (§9 idempotency, watchtower invariant): the same
// event arriving twice produces exactly one delivery row and one sink
// send per channel. A sink 429 backs off (Retry-After honored), the
// message stays `pending` until the sink acks, and the retry fires on a
// later tick (SimClock — Task 9's injected clock seam). HERMETIC: PGlite +
// real migrations + mock sinks + a SimClock — no live Discord/Telegram,
// no credentials (controller wall).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { count } from "drizzle-orm";

import { deliveries } from "../../db/schema.ts";
import { createDelivery, deliveryKey } from "../../db/repos/delivery.ts";
import type { LedgerEventRow } from "../../db/repos/ledger.ts";
import {
  ALERT_COPY,
  RULE_NAMES,
  evaluateAlerts,
  type RopePolicy,
} from "../../services/alerts/rules.ts";
import {
  createFanout,
  deepLink,
  memoryRetryStore,
  renderMessage,
  type AlertSink,
  type SinkResult,
} from "../../services/alerts/fanout.ts";
import { simClock } from "../../daemon/clock.ts";

const NETWORK = "mainnet-fork";
const POLICY = "Po1icy111111111111111111111111111111111111";
const NOW = Date.parse("2026-12-06T10:00:00.000Z");

const POLICY_ROPE: RopePolicy = {
  maxLeverage: 5,
  markets: ["SOL-PERP"],
  dailyLossLimitUsdCents: 100_00, // $100
  autoCloseEnabled: false,
};

function ledgerEvent(overrides: Partial<LedgerEventRow> = {}): LedgerEventRow {
  return {
    eventId: "sig1:2:Refusal",
    signature: "sig1",
    ixIndex: 2,
    policyPda: POLICY,
    slot: 100,
    kind: "Refusal",
    payload: {
      event: "Refusal",
      reason: "LeverageCapExceeded",
      agentKey: "Agent1111111111111111111111111111111111111",
      slot: 100,
      details: { expected: 10, reference: 5 },
      policyPda: POLICY,
      signature: "sig1",
    },
    digestSha256: "digest",
    receivedAt: "2026-12-06T10:00:01.000Z",
    network: NETWORK,
    ...overrides,
  };
}

function refusalEvent(): LedgerEventRow {
  return ledgerEvent();
}

function snapshotEvent(
  eventId: string,
  slot: number,
  takenAtSec: number,
  equityUsdCents: number,
): LedgerEventRow {
  return ledgerEvent({
    eventId,
    signature: eventId.split(":")[0],
    ixIndex: 0,
    slot,
    kind: "SnapshotWritten",
    payload: {
      event: "SnapshotWritten",
      data: {
        equity_usd_cents: equityUsdCents,
        taken_at: takenAtSec,
        slot,
        writer: "keeper",
      },
      policyPda: POLICY,
      signature: eventId.split(":")[0],
    },
  });
}

async function freshDb() {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: "db/drizzle" });
  return db;
}

/** Recorded sink: every rendered message, and the scripted results. */
function mockSink(results: SinkResult[]): {
  sink: AlertSink;
  messages: string[];
} {
  const messages: string[] = [];
  let i = 0;
  return {
    messages,
    sink: {
      async send(message) {
        messages.push(renderMessage(message));
        const result = results[Math.min(i, results.length - 1)];
        i += 1;
        return result;
      },
    },
  };
}

test("refusal_alert_copy_matches_specuiux_verbatim", async () => {
  const drafts = evaluateAlerts({
    policy: POLICY_ROPE,
    events: [refusalEvent()],
  });
  assert.equal(drafts.length, 1);
  // SPEC-UIUX §11 refusal row, character for character: plain words from
  // the typed details, the closed enum by name, the fixed frame.
  assert.equal(
    drafts[0].body,
    "Refused: 10× exceeds the 5× cap. Reason: `LeverageCapExceeded`. Details.",
  );
  // §11 alert format: subject "belay — {plain words}".
  assert.equal(drafts[0].subject, "belay — Refused: 10× exceeds the 5× cap");
  assert.equal(drafts[0].rule, "refusal");
  assert.equal(drafts[0].eventId, "sig1:2:Refusal");
});

test("s10_honesty_strings_transcribed_verbatim", async () => {
  // Every §11 row this service speaks, compared against an independent
  // transcription — including the placeholder spellings, the × sign and
  // the em dash. A re-worded string fails here (S-10: never re-worded).
  assert.equal(
    ALERT_COPY.ropeSentence,
    "Your agent may open up to {L}× on {markets} and stops adding risk after {$X} lost today.",
  );
  assert.equal(
    ALERT_COPY.keepsLosingLine,
    "Open positions can keep losing after the limit. The limit stops new risk; it does not close positions.",
  );
  assert.equal(
    ALERT_COPY.autoCloseCaption,
    "Auto-close is off. Turn it on to allow a reduce-only market close at the limit — gaps and halts can land beyond the limit.",
  );
  assert.equal(
    ALERT_COPY.agentScopedLine,
    "The rope binds whoever signs through the guardian. Your wallet keeps full control, and you can revoke in one transaction.",
  );
  assert.equal(
    ALERT_COPY.tripwireBanner,
    "The venue's price feed looks stale or diverged. belay refuses new risk until it recovers. Reduce-only, cancel and close stay available.",
  );
  assert.equal(
    ALERT_COPY.tripwireFootnote,
    "What Phoenix itself accepts under a stale feed is not verified. Your exits through belay are.",
  );
  assert.equal(
    ALERT_COPY.refusalRow,
    "{plain words}. Reason: {typed enum}. Details.",
  );

  // The rendered honesty bodies (placeholders filled, strings verbatim).
  const rope = evaluateAlerts({
    policy: POLICY_ROPE,
    events: [
      snapshotEvent("sigb:0:SnapshotWritten", 50, Date.parse("2026-12-05T23:00:00.000Z") / 1000, 100_00),
      snapshotEvent("siga:0:SnapshotWritten", 60, Date.parse("2026-12-06T09:30:00.000Z") / 1000, 20_00),
    ],
  });
  assert.equal(rope.length, 1);
  assert.equal(
    rope[0].body,
    "Your agent may open up to 5× on SOL-PERP and stops adding risk after $100 lost today. " +
      "Open positions can keep losing after the limit. The limit stops new risk; it does not close positions.",
  );
  assert.equal(rope[0].rule, "rope-nearly-used");

  const margin = evaluateAlerts({
    policy: POLICY_ROPE,
    events: [ledgerEvent({ eventId: "sig2:0:OrderSettled", kind: "OrderSettled", payload: { event: "OrderSettled", data: {}, policyPda: POLICY, signature: "sig2" } })],
    margin: { current: { health: "danger", slot: 60 }, previous: { health: "watch", slot: 55 } },
  });
  assert.equal(margin.length, 1);
  assert.equal(margin[0].rule, "margin-threshold");
  assert.equal(
    margin[0].body,
    "Open positions can keep losing after the limit. The limit stops new risk; it does not close positions. " +
      "Auto-close is off. Turn it on to allow a reduce-only market close at the limit — gaps and halts can land beyond the limit.",
  );

  const trip = evaluateAlerts({
    policy: POLICY_ROPE,
    events: [
      ledgerEvent({
        eventId: "sig3:4:Tripped",
        kind: "Tripped",
        payload: { event: "Tripped", tripState: "reduce_only", conditionSnapshot: null, policyPda: POLICY, signature: "sig3" },
      }),
    ],
  });
  assert.equal(trip.length, 1);
  assert.equal(trip[0].rule, "trip");
  assert.equal(
    trip[0].body,
    "The venue's price feed looks stale or diverged. belay refuses new risk until it recovers. Reduce-only, cancel and close stay available. " +
      "What Phoenix itself accepts under a stale feed is not verified. Your exits through belay are.",
  );

  const killed = evaluateAlerts({
    policy: POLICY_ROPE,
    events: [
      ledgerEvent({
        eventId: "sig4:1:PolicyTransition",
        kind: "PolicyTransition",
        payload: { event: "PolicyTransition", data: { action: "Kill" }, policyPda: POLICY, signature: "sig4" },
      }),
    ],
  });
  assert.equal(killed.length, 1);
  assert.equal(killed[0].rule, "killed");
  assert.equal(
    killed[0].body,
    "The rope binds whoever signs through the guardian. Your wallet keeps full control, and you can revoke in one transaction.",
  );
  assert.equal(killed[0].subject, "belay — agent refused entirely");
});

test("rule_list_matches_prd_phase0", () => {
  // The five PRD Phase-0 rules, exactly.
  assert.deepEqual([...RULE_NAMES], [
    "refusal",
    "rope-nearly-used",
    "trip",
    "killed",
    "margin-threshold",
  ]);
});

test("rope_nearly_used_fires_once_on_crossing", async () => {
  // Edge detection over SnapshotWritten ledger rows: fires on the event
  // that crosses 80% of the daily loss limit, not on the ones after it.
  const base = Date.parse("2026-12-05T23:00:00.000Z") / 1000;
  const events = [
    snapshotEvent("sigb:0:SnapshotWritten", 50, base, 100_00), // baseline $100
    snapshotEvent("s1:0:SnapshotWritten", 60, Date.parse("2026-12-06T09:00:00.000Z") / 1000, 95_00), // loss $5 < 80%
    snapshotEvent("s2:0:SnapshotWritten", 70, Date.parse("2026-12-06T09:30:00.000Z") / 1000, 20_00), // loss $80 ≥ 80%
    snapshotEvent("s3:0:SnapshotWritten", 80, Date.parse("2026-12-06T09:45:00.000Z") / 1000, 15_00), // still ≥, no edge
  ];
  const drafts = evaluateAlerts({ policy: POLICY_ROPE, events });
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].rule, "rope-nearly-used");
  assert.equal(drafts[0].eventId, "s2:0:SnapshotWritten");
  assert.equal(drafts[0].subject, "belay — rope nearly used today");

  // No pre-midnight baseline ⇒ no loss claim at all (A4, honest).
  const noBaseline = evaluateAlerts({
    policy: POLICY_ROPE,
    events: [snapshotEvent("s1:0:SnapshotWritten", 60, Date.parse("2026-12-06T09:00:00.000Z") / 1000, 1_00)],
  });
  assert.equal(noBaseline.length, 0);
});

test("dedupe_key_prevents_double_alert", async () => {
  const db = await freshDb();
  const clock = simClock(NOW);
  const { sink, messages } = mockSink([{ ok: true, messageId: "m-1" }]);
  const fanout = createFanout({
    db,
    clock,
    sinks: [{ channel: "discord", sink }],
    retryStore: memoryRetryStore(),
  });
  const input = { policy: POLICY_ROPE, events: [refusalEvent()], network: NETWORK };

  // At-least-once upstream: the same event arrives twice.
  await fanout.run(input);
  await fanout.run(input);

  assert.equal(messages.length, 1, "exactly one sink send per channel");
  const rows = await db.select().from(deliveries);
  assert.equal(rows.length, 1, "exactly one delivery row");
  assert.equal(rows[0].dedupeKey, "mainnet-fork:discord:refusal:sig1:2:Refusal");
  assert.equal(rows[0].channel, "discord");
  assert.equal(rows[0].state, "sent");
  assert.equal(rows[0].messageId, "m-1");
  assert.notEqual(rows[0].sentAt, null);

  // Each channel is its own delivery: two channels → two rows, one send
  // each, even under redelivery.
  const db2 = await freshDb();
  const discord = mockSink([{ ok: true, messageId: "d-1" }]);
  const telegram = mockSink([{ ok: true, messageId: 42 as unknown as string }]);
  const fanout2 = createFanout({
    db: db2,
    clock,
    sinks: [
      { channel: "discord", sink: discord.sink },
      { channel: "telegram", sink: telegram.sink },
    ],
    retryStore: memoryRetryStore(),
  });
  await fanout2.run(input);
  await fanout2.run(input);
  assert.equal(discord.messages.length, 1);
  assert.equal(telegram.messages.length, 1);
  const rows2 = await db2.select().from(deliveries);
  assert.equal(rows2.length, 2);
  assert.deepEqual(
    rows2.map((r) => r.dedupeKey).sort(),
    [
      deliveryKey(NETWORK, "discord", "refusal", "sig1:2:Refusal"),
      deliveryKey(NETWORK, "telegram", "refusal", "sig1:2:Refusal"),
    ],
  );
});

test("deep_link_targets_event", async () => {
  // §11/Plan-2 pinned shape: the /activity route, event id in the path,
  // the same id as the `event` query parameter.
  assert.equal(deepLink("evt-42"), "/activity/evt-42?event=evt-42");

  const db = await freshDb();
  const { sink, messages } = mockSink([{ ok: true, messageId: "m-1" }]);
  const fanout = createFanout({
    db,
    clock: simClock(NOW),
    sinks: [{ channel: "discord", sink }],
    retryStore: memoryRetryStore(),
  });
  await fanout.run({ policy: POLICY_ROPE, events: [refusalEvent()], network: NETWORK });
  assert.equal(messages.length, 1);
  const expected = deepLink("sig1:2:Refusal");
  assert.equal(
    expected,
    `/activity/${encodeURIComponent("sig1:2:Refusal")}?event=${encodeURIComponent("sig1:2:Refusal")}`,
  );
  assert.ok(messages[0].endsWith(expected), "message carries the deep link");
  assert.ok(messages[0].includes("belay — Refused: 10× exceeds the 5× cap"));
});

test("sink_429_stays_pending_then_retries", async () => {
  const db = await freshDb();
  const clock = simClock(NOW);
  const { sink, messages } = mockSink([
    { ok: false, status: 429, retryAfterMs: 1000, error: "rate limited" },
    { ok: true, messageId: "m-2" },
  ]);
  const fanout = createFanout({
    db,
    clock,
    sinks: [{ channel: "discord", sink }],
    retryStore: memoryRetryStore(),
  });
  const input = { policy: POLICY_ROPE, events: [refusalEvent()], network: NETWORK };

  await fanout.run(input);
  assert.equal(messages.length, 1);
  let rows = await db.select().from(deliveries);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "pending", "429 leaves the message pending (§9)");
  assert.equal(rows[0].sentAt, null);

  // Retry-After honored: half the window later the tick does NOT retry.
  await clock.advance(500);
  await fanout.run(input);
  assert.equal(messages.length, 1, "no retry before the backoff elapses");
  rows = await db.select().from(deliveries);
  assert.equal(rows[0].state, "pending");

  // Once the window elapses the next tick retries and acks → sent.
  await clock.advance(500);
  await fanout.run(input);
  assert.equal(messages.length, 2);
  rows = await db.select().from(deliveries);
  assert.equal(rows[0].state, "sent");
  assert.equal(rows[0].messageId, "m-2");
  assert.notEqual(rows[0].sentAt, null);
});

test("non_429_sink_4xx_fails_closed_without_retry", async () => {
  // §9 RPC-provider discipline mirrored for sinks: 4xx ≠ 429 is fatal —
  // the receipt says failed, nothing retried, no retry storm.
  const db = await freshDb();
  const { sink, messages } = mockSink([
    { ok: false, status: 400, retryAfterMs: null, error: "bad webhook" },
  ]);
  const fanout = createFanout({
    db,
    clock: simClock(NOW),
    sinks: [{ channel: "discord", sink }],
    retryStore: memoryRetryStore(),
  });
  const input = { policy: POLICY_ROPE, events: [refusalEvent()], network: NETWORK };
  await fanout.run(input);
  await fanout.run(input);
  assert.equal(messages.length, 1, "no retry after a fatal 4xx");
  const rows = await db.select().from(deliveries);
  assert.equal(rows[0].state, "failed");
});

test("delivery_repo_state_machine_is_one_way", async () => {
  // pending → sent → delivered (acked); failed only from pending.
  const db = await freshDb();
  const delivery = createDelivery(db);
  const { inserted } = await delivery.claim({
    channel: "telegram",
    rule: "trip",
    eventId: "evt-1",
    slot: 7,
    network: NETWORK,
  });
  assert.equal(inserted, true);
  const key = deliveryKey(NETWORK, "telegram", "trip", "evt-1");
  assert.equal(await delivery.acknowledge(key, NETWORK), false, "cannot ack before sent");
  assert.equal(await delivery.markSent(key, "tg-1", NETWORK), true);
  assert.equal(await delivery.markSent(key, "tg-1", NETWORK), false, "sent is terminal for markSent");
  assert.equal(await delivery.markFailed(key, NETWORK), false, "failed only from pending");
  assert.equal(await delivery.acknowledge(key, NETWORK), true);
  const row = await delivery.byKey(key, NETWORK);
  assert.equal(row?.state, "delivered");
  assert.notEqual(row?.acknowledgedAt, null);
});

test("ack_threads_row_network_through_markSent", async () => {
  // §9 fork-RPC targeting: rows never mix networks — the ack path must
  // filter on the row's OWN network, not the repo default, or non-default
  // deliveries send forever and never ack (duplicate alerts).
  const db = await freshDb();
  const { sink, messages } = mockSink([{ ok: true, messageId: "m-net" }]);
  const fanout = createFanout({
    db,
    clock: simClock(NOW),
    sinks: [{ channel: "discord", sink }],
    retryStore: memoryRetryStore(),
  });
  await fanout.run({ policy: POLICY_ROPE, events: [refusalEvent()], network: "mainnet" });
  const rows = await db.select().from(deliveries);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].network, "mainnet");
  assert.equal(rows[0].state, "sent", "non-default network acks instead of sticking pending");
  assert.equal(rows[0].messageId, "m-net");
  assert.notEqual(rows[0].sentAt, null);

  // The acked receipt is not retried: the next tick sends nothing.
  await fanout.run({ policy: POLICY_ROPE, events: [refusalEvent()], network: "mainnet" });
  assert.equal(messages.length, 1, "no duplicate alert after the ack");

  // Regression arm: the default network still acks identically.
  const db2 = await freshDb();
  const fork = mockSink([{ ok: true, messageId: "m-fork" }]);
  const fanout2 = createFanout({
    db: db2,
    clock: simClock(NOW),
    sinks: [{ channel: "discord", sink: fork.sink }],
    retryStore: memoryRetryStore(),
  });
  await fanout2.run({ policy: POLICY_ROPE, events: [refusalEvent()] });
  const forkRows = await db2.select().from(deliveries);
  assert.equal(forkRows[0].state, "sent");
  assert.equal(forkRows[0].network, "mainnet-fork");
  assert.equal(fork.messages.length, 1);
});

test("dedupe_key_scopes_by_network", async () => {
  // §9: (signature, ix) identity is unique PER NETWORK — the fork replays
  // mainnet txs, so the same event_id legitimately exists on both networks.
  // The delivery dedupe key must carry the network, or a fork row silently
  // suppresses the mainnet claim (and pendingDue("mainnet") never sees the
  // fork row): an alert dropped on one network, §10 permanent event loss.
  const db = await freshDb();
  const delivery = createDelivery(db);
  const fork = await delivery.claim({ channel: "discord", rule: "refusal", eventId: "sigX:2:Refusal", slot: 5, network: "mainnet-fork" });
  const main = await delivery.claim({ channel: "discord", rule: "refusal", eventId: "sigX:2:Refusal", slot: 5, network: "mainnet" });
  assert.equal(fork.inserted, true);
  assert.equal(main.inserted, true, "mainnet claim is not suppressed by the fork row");
  assert.notEqual(fork.dedupeKey, main.dedupeKey);
  const rows = await db.select().from(deliveries);
  assert.equal(rows.length, 2);
  // Same-network redelivery still no-ops (§9 at-least-once ⇒ one receipt).
  const again = await delivery.claim({ channel: "discord", rule: "refusal", eventId: "sigX:2:Refusal", slot: 5, network: "mainnet-fork" });
  assert.equal(again.inserted, false);
});
