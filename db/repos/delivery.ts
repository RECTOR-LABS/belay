// db/repos/delivery.ts — delivery receipt repository over the §4 delivery
// entity (SPEC-BE §4, §9 delivery semantics). `claim` is idempotent by
// dedupe_key via INSERT … ON CONFLICT (dedupe_key) DO NOTHING (§9
// idempotency: alert/notify dedupe key (rule, event_id)); the stored key
// encodes it channel-scoped — `${channel}:${rule}:${eventId}` — because the
// §4 column is UNIQUE and each channel is its own delivery. Until the sink
// acks, message_id holds that same deterministic key (Discord webhooks
// return no id at all — the key IS our delivery identity); a successful
// send overwrites it with the sink's id. The state machine is one-way:
// pending → sent (sink acked) → delivered (acknowledged); failed only from
// pending (§9: 429 backs off and stays pending; 4xx ≠ 429 is fatal, never
// retried). Networks never mix (§9 fork-RPC targeting).
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { z } from "zod";
import { DeliveryState } from "../../shared/schemas/enums.ts";
import { deliveries } from "../schema.ts";

const DEFAULT_NETWORK = "mainnet-fork";

// Repos run on either Neon (postgres-js) or embedded PG (PGlite tests).
export type DeliveryDb = PgliteDatabase | PostgresJsDatabase;

export type DeliveryStateValue = z.infer<typeof DeliveryState>;

export interface DeliveryRow {
  dedupeKey: string;
  channel: string;
  messageId: string | null;
  state: DeliveryStateValue;
  sentAt: string | null; // UTC ISO-8601 (§4 wall-clock field, never a slot)
  acknowledgedAt: string | null;
  slot: number | null;
  network: string;
}

export interface DeliveryClaimInput {
  channel: string;
  rule: string;
  eventId: string;
  slot?: number;
  network?: string;
}

export interface DeliveryRepo {
  /**
   * Insert the pending receipt; true iff this call inserted the row — a
   * redelivered (rule, event_id) on the same channel no-ops (§9).
   */
  claim(input: DeliveryClaimInput): Promise<{ dedupeKey: string; inserted: boolean }>;
  /** pending → sent with the sink's message id and sent_at (the ack). */
  markSent(dedupeKey: string, messageId: string, network?: string): Promise<boolean>;
  /** sent → delivered with acknowledged_at (downstream confirmation). */
  acknowledge(dedupeKey: string, network?: string): Promise<boolean>;
  /** pending → failed (fatal sink error); never from sent/delivered. */
  markFailed(dedupeKey: string, network?: string): Promise<boolean>;
  /** Pending receipts for the retry tick, oldest first. */
  pendingDue(network?: string): Promise<DeliveryRow[]>;
  /** One receipt by dedupe key, null when absent. */
  byKey(dedupeKey: string, network?: string): Promise<DeliveryRow | null>;
}

/**
 * The (rule, event_id) §9 dedupe key, channel-scoped for §4 uniqueness and
 * network-scoped because ledger identity is unique per network (§9
 * fork-RPC targeting: the fork replays mainnet txs, so the same event_id
 * legitimately exists on both networks — one delivery per network).
 */
export function deliveryKey(network: string, channel: string, rule: string, eventId: string): string {
  return `${network}:${channel}:${rule}:${eventId}`;
}

function toRow(r: typeof deliveries.$inferSelect): DeliveryRow {
  return {
    dedupeKey: r.dedupeKey,
    channel: r.channel,
    messageId: r.messageId,
    state: r.state as DeliveryStateValue,
    sentAt: r.sentAt ? r.sentAt.toISOString() : null,
    acknowledgedAt: r.acknowledgedAt ? r.acknowledgedAt.toISOString() : null,
    slot: r.slot,
    network: r.network,
  };
}

export function createDelivery(db: DeliveryDb): DeliveryRepo {
  return {
    async claim(input: DeliveryClaimInput) {
      const network = input.network ?? DEFAULT_NETWORK;
      const dedupeKey = deliveryKey(network, input.channel, input.rule, input.eventId);
      const inserted = await db
        .insert(deliveries)
        .values({
          channel: input.channel,
          messageId: dedupeKey, // provisional until the sink acks (§9)
          dedupeKey,
          state: "pending",
          slot: input.slot ?? null,
          network,
        })
        .onConflictDoNothing()
        .returning();
      return { dedupeKey, inserted: inserted.length > 0 };
    },

    async markSent(dedupeKey: string, messageId: string, network: string = DEFAULT_NETWORK) {
      const updated = await db
        .update(deliveries)
        .set({ state: "sent", messageId, sentAt: sql`now()`, updatedAt: sql`now()` })
        .where(
          and(
            eq(deliveries.dedupeKey, dedupeKey),
            eq(deliveries.network, network),
            eq(deliveries.state, "pending"),
          ),
        )
        .returning();
      return updated.length > 0;
    },

    async acknowledge(dedupeKey: string, network: string = DEFAULT_NETWORK) {
      const updated = await db
        .update(deliveries)
        .set({ state: "delivered", acknowledgedAt: sql`now()`, updatedAt: sql`now()` })
        .where(
          and(
            eq(deliveries.dedupeKey, dedupeKey),
            eq(deliveries.network, network),
            eq(deliveries.state, "sent"),
          ),
        )
        .returning();
      return updated.length > 0;
    },

    async markFailed(dedupeKey: string, network: string = DEFAULT_NETWORK) {
      const updated = await db
        .update(deliveries)
        .set({ state: "failed", updatedAt: sql`now()` })
        .where(
          and(
            eq(deliveries.dedupeKey, dedupeKey),
            eq(deliveries.network, network),
            eq(deliveries.state, "pending"),
          ),
        )
        .returning();
      return updated.length > 0;
    },

    async pendingDue(network: string = DEFAULT_NETWORK) {
      const rows = await db
        .select()
        .from(deliveries)
        .where(and(eq(deliveries.state, "pending"), eq(deliveries.network, network)))
        .orderBy(asc(deliveries.createdAt), asc(deliveries.dedupeKey));
      return rows.map(toRow);
    },

    async byKey(dedupeKey: string, network: string = DEFAULT_NETWORK) {
      const rows = await db
        .select()
        .from(deliveries)
        .where(and(eq(deliveries.dedupeKey, dedupeKey), eq(deliveries.network, network)))
        .limit(1);
      return rows.length > 0 ? toRow(rows[0]) : null;
    },
  };
}

// Prod singleton bound to DATABASE_URL (Neon pooled connection, §1).
let prodDb: PostgresJsDatabase | undefined;
function getDb(): DeliveryDb {
  if (!process.env.DATABASE_URL) throw new Error("Missing DATABASE_URL (db/repos/delivery.ts)");
  prodDb ??= drizzle(postgres(process.env.DATABASE_URL, { prepare: false }));
  return prodDb;
}

export const deliveryRepo = {
  claim: (input: DeliveryClaimInput) => createDelivery(getDb()).claim(input),
  markSent: (dedupeKey: string, messageId: string, network?: string) =>
    createDelivery(getDb()).markSent(dedupeKey, messageId, network),
  acknowledge: (dedupeKey: string, network?: string) =>
    createDelivery(getDb()).acknowledge(dedupeKey, network),
  markFailed: (dedupeKey: string, network?: string) =>
    createDelivery(getDb()).markFailed(dedupeKey, network),
  pendingDue: (network?: string) => createDelivery(getDb()).pendingDue(network),
  byKey: (dedupeKey: string, network?: string) => createDelivery(getDb()).byKey(dedupeKey, network),
};
