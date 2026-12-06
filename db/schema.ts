// db/schema.ts — Drizzle schema for the Neon system of record (SPEC-BE §4).
// Column names are the §4 entity field sets verbatim; every table carries
// `network` + `slot` + `created_at` (Global Constraints) plus `updated_at`
// (§4 preamble). Closed enums are TEXT columns (ruling A11: closed enums are
// append-only, never reordered — pg-native enum types would freeze the
// order); validity is enforced by the Task 2 Zod enums at the boundary.
// Ledger identity is `event_id` = (signature, ix_index), UNIQUE, with
// `INSERT … ON CONFLICT (event_id) DO NOTHING` (§9 Idempotency). `kind`
// stays a plain text column until Task 5 enumerates the ledger kinds (§4
// leaves the kind enum unpinned; mirrored by LedgerEvent in
// shared/schemas/events.ts).
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

// §4 `policy` entity (table pluralized: policies).
export const policies = pgTable("policies", {
  policyPda: text("policy_pda").primaryKey(),
  ownerWallet: text("owner_wallet").notNull(),
  // delegate_state enum: wallet_authority | policy_pda.
  delegateState: text("delegate_state").notNull(),
  maxLeverage: integer("max_leverage").notNull(),
  maxNotionalPerMarketBp: integer("max_notional_per_market_bp").notNull(),
  maxNotionalTotalBp: integer("max_notional_total_bp").notNull(),
  // USD to the cent per §4 units (integer cents in code); §4 field name kept.
  dailyLossLimitUsd: bigint("daily_loss_limit_usd", { mode: "number" }).notNull(),
  maxSlippageBp: integer("max_slippage_bp").notNull(),
  autoCloseEnabled: boolean("auto_close_enabled").notNull().default(false),
  // trip_state enum: armed | reduce_only | killed.
  tripState: text("trip_state").notNull(),
  marketsAllowlist: text("markets_allowlist").array().notNull(),
  agentsAllowlist: text("agents_allowlist").array().notNull(),
  updatedSlot: bigint("updated_slot", { mode: "number" }).notNull(),
  network: text("network").notNull(),
  slot: bigint("slot", { mode: "number" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// §4 `event` (ledger) entity. `policy_pda` is carried per row so §8
// `GET /api/events?policy=` filters and fork/mainnet data stay unmixable
// (§9 fork-RPC targeting).
export const events = pgTable(
  "events",
  {
    eventId: text("event_id").primaryKey(), // UNIQUE = (signature, ix_index)
    signature: text("signature").notNull(),
    ixIndex: integer("ix_index").notNull(),
    policyPda: text("policy_pda").notNull(),
    kind: text("kind").notNull(), // enum arrives with Task 5
    payloadJson: jsonb("payload_json").notNull(),
    digestSha256: text("digest_sha256").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    network: text("network").notNull(),
    slot: bigint("slot", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Layer-1 identity (signature, ix_index) enforced at the DB level, scoped
  // by network: a fork replays mainnet transactions, so the same signature
  // legitimately exists on both networks — the pair is unique per network.
  // Read-path index for GET /api/events (Task 6): the slot-ordered keyset
  // page is (policy_pda, network, slot, event_id) — the exact column order
  // of ledger.page's WHERE + ORDER BY.
  (t) => [
    unique("events_network_signature_ix_unique").on(t.network, t.signature, t.ixIndex),
    index("events_policy_network_slot_idx").on(t.policyPda, t.network, t.slot, t.eventId),
  ],
);

// §4 `refusal` entity — refusals are first-class product data (FR-14).
export const refusals = pgTable("refusals", {
  id: text("id").primaryKey(), // uuid, assigned by the repository layer
  signature: text("signature").notNull(),
  policyPda: text("policy_pda").notNull(),
  agentKey: text("agent_key").notNull(),
  // refusal_reason: closed §6 list (RefusalReason in shared/schemas/enums.ts).
  reason: text("reason").notNull(),
  detailsJson: jsonb("details_json"),
  network: text("network").notNull(),
  slot: bigint("slot", { mode: "number" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// §4 `snapshot` entity — day-baseline candidates (S-11). Equity at a slot is
// single-valued, so (network, policy_pda, slot, writer) is the dedupe key:
// at-least-once retries and keeper re-runs no-op instead of duplicating
// baseline candidates.
export const snapshots = pgTable(
  "snapshots",
  {
    policyPda: text("policy_pda").notNull(),
    equityUsdCents: bigint("equity_usd_cents", { mode: "number" }).notNull(),
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull(),
    writer: text("writer").notNull(), // order_path | keeper | owner
    signature: text("signature").notNull(),
    network: text("network").notNull(),
    slot: bigint("slot", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("snapshots_network_policy_slot_writer_unique").on(t.network, t.policyPda, t.slot, t.writer)],
);

// §4 `order_record` entity. A8: cancel rows carry sentinel side `Long` /
// notional 0 — consumers key by `risk_class`, never derive from side.
// Fills are `outcome: unknown` receipts until Task 10 authenticates CPI
// return data — this table stores what the receipt says, never derives.
export const orderRecords = pgTable("order_records", {
  signature: text("signature").primaryKey(),
  policyPda: text("policy_pda").notNull(),
  agentKey: text("agent_key").notNull(),
  market: text("market").notNull(),
  side: text("side").notNull(), // Long | Short (sentinel Long per A8)
  notionalUsdCents: bigint("notional_usd_cents", { mode: "number" }).notNull(),
  riskClass: text("risk_class").notNull(),
  outcome: text("outcome").notNull(), // filled | refused | pending | unknown
  landedSlot: bigint("landed_slot", { mode: "number" }),
  network: text("network").notNull(),
  slot: bigint("slot", { mode: "number" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// §4 `cursor` entity — resume point per (stream, entity); A-2: a cursor
// never passes unprocessed work.
export const cursors = pgTable(
  "cursors",
  {
    stream: text("stream").notNull(),
    entity: text("entity").notNull(),
    lastSlot: bigint("last_slot", { mode: "number" }).notNull(),
    lastSeq: bigint("last_seq", { mode: "number" }).notNull(),
    network: text("network").notNull(),
    // Not chain-derived rows; `slot`/`created_at` present per the
    // Global Constraints "every table" rule, null where not applicable.
    slot: bigint("slot", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.stream, t.entity] })],
);

// §4 `delivery` entity — alert/rescue notification receipts.
export const deliveries = pgTable("deliveries", {
  channel: text("channel").notNull(),
  messageId: text("message_id").notNull(),
  dedupeKey: text("dedupe_key").notNull().unique(), // ${network}:${channel}:${rule}:${eventId} (deliveryKey, db/repos/delivery.ts)
  state: text("state").notNull(), // pending | sent | delivered | failed
  sentAt: timestamp("sent_at", { withTimezone: true }),
  acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
  network: text("network").notNull(),
  slot: bigint("slot", { mode: "number" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// §13 G-7 venue finding — the recorded venue-side stale-oracle measurement
// (Task 8). Singleton per network: measured on the fork Day 1 (the finding's
// provenance per §9 fork-RPC targeting), so the PK is `network`; re-ingested
// gate evidence updates the record (latest measurement wins, `measured_at`
// carries age). Acceptance arms are JSONB holding the exact §13 value set
// (`true | false | "unknown"`) so reads round-trip without string coercion;
// validity is the Task 2 Zod union at the boundary (A11: closed value sets
// are TEXT/JSONB at the DB, never pg-native enum types).
export const venueFindings = pgTable("venue_findings", {
  network: text("network").primaryKey(),
  oracleAgeSlots: bigint("oracle_age_slots", { mode: "number" }).notNull(),
  venueAcceptedRiskIncrease: jsonb("venue_accepted_risk_increase").notNull(),
  venueAcceptedReduceOnly: jsonb("venue_accepted_reduce_only").notNull(),
  signature: text("signature").notNull(),
  slot: bigint("slot", { mode: "number" }).notNull(),
  measuredAt: timestamp("measured_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
