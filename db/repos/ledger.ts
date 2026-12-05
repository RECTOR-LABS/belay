// db/repos/ledger.ts — ledger + cursor repositories over the Neon schema
// (SPEC-BE §4, §9). `ledger.insert` is idempotent by event_id via
// INSERT … ON CONFLICT (event_id) DO NOTHING (§9 Idempotency, A-1/A-3);
// reads are slot-ordered (§4 Timestamp and slot semantics) with keyset
// pagination so pages stay stable under concurrent inserts. Networks never
// mix (§9 fork-RPC targeting): every read filters on `network`; the backend
// plane targets the labelled fork, so "mainnet-fork" is the default.
import { and, asc, eq, gt, gte, lt, lte, or, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import { events, cursors as cursorsTable } from "../schema.ts";

const DEFAULT_NETWORK = "mainnet-fork";

// Repos run on either Neon (postgres-js) or embedded PG (PGlite tests).
export type Db = PgliteDatabase | PostgresJsDatabase;

export interface LedgerEventInput {
  eventId: string; // (signature, ix_index)
  signature: string;
  ixIndex: number;
  policyPda: string;
  slot: number;
  kind: string; // enumerated by Task 5
  payload: unknown;
  digestSha256: string;
  network?: string;
}

export interface LedgerEventRow {
  eventId: string;
  signature: string;
  ixIndex: number;
  policyPda: string;
  slot: number;
  kind: string;
  payload: unknown;
  digestSha256: string;
  receivedAt: string;
  network: string;
}

function toRow(r: typeof events.$inferSelect): LedgerEventRow {
  return {
    eventId: r.eventId,
    signature: r.signature,
    ixIndex: r.ixIndex,
    policyPda: r.policyPda,
    slot: r.slot,
    kind: r.kind,
    payload: r.payloadJson,
    digestSha256: r.digestSha256,
    receivedAt: r.receivedAt.toISOString(),
    network: r.network,
  };
}

export interface LedgerRepo {
  insert(event: LedgerEventInput): Promise<boolean>;
  /** One ledger row by event_id (network-scoped), null when absent. */
  byId(eventId: string, network?: string): Promise<LedgerEventRow | null>;
  page(
    policy: string,
    cursor: string | null,
    limit: number,
    network?: string,
  ): Promise<{ events: LedgerEventRow[]; nextCursor: string | null }>;
  bySlotRange(policy: string, from: number, to: number, network?: string): Promise<LedgerEventRow[]>;
}

export function createLedger(db: Db): LedgerRepo {
  return {
    /** Idempotent by event_id (§9): true iff this call inserted the row. */
    async insert(event: LedgerEventInput): Promise<boolean> {
      const inserted = await db
        .insert(events)
        .values({
          eventId: event.eventId,
          signature: event.signature,
          ixIndex: event.ixIndex,
          policyPda: event.policyPda,
          slot: event.slot,
          kind: event.kind,
          payloadJson: event.payload,
          digestSha256: event.digestSha256,
          network: event.network ?? DEFAULT_NETWORK,
        })
        .onConflictDoNothing()
        .returning();
      return inserted.length > 0;
    },

    async byId(eventId: string, network: string = DEFAULT_NETWORK) {
      const rows = await db
        .select()
        .from(events)
        .where(and(eq(events.eventId, eventId), eq(events.network, network)))
        .limit(1);
      return rows.length > 0 ? toRow(rows[0]) : null;
    },

    /**
     * Slot-ascending page after a cursor. Cursor format: `${slot}:${eventId}`
     * (opaque string, matches the §8 nextCursor contract).
     */
    async page(
      policy: string,
      cursor: string | null,
      limit: number,
      network: string = DEFAULT_NETWORK,
    ): Promise<{ events: LedgerEventRow[]; nextCursor: string | null }> {
      const base = and(
        eq(events.policyPda, policy),
        eq(events.network, network),
      );
      let where = base;
      if (cursor !== null) {
        const idx = cursor.indexOf(":");
        if (idx < 0) throw new Error("malformed cursor");
        const slot = Number(cursor.slice(0, idx));
        const eventId = cursor.slice(idx + 1);
        if (!Number.isInteger(slot) || !eventId) throw new Error("malformed cursor");
        where = and(
          base,
          or(
            gt(events.slot, slot),
            and(eq(events.slot, slot), gt(events.eventId, eventId)),
          ),
        );
      }
      const rows = await db
        .select()
        .from(events)
        .where(where)
        .orderBy(asc(events.slot), asc(events.eventId))
        .limit(limit + 1);
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit).map(toRow);
      return {
        events: page,
        nextCursor: hasMore
          ? `${page[page.length - 1].slot}:${page[page.length - 1].eventId}`
          : null,
      };
    },

    /** Slot-ascending rows for one policy within [from, to]. */
    async bySlotRange(
      policy: string,
      from: number,
      to: number,
      network: string = DEFAULT_NETWORK,
    ): Promise<LedgerEventRow[]> {
      const rows = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.policyPda, policy),
            eq(events.network, network),
            gte(events.slot, from),
            lte(events.slot, to),
          ),
        )
        .orderBy(asc(events.slot), asc(events.eventId));
      return rows.map(toRow);
    },
  };
}

/** Cursor repository contract (§4 cursor entity; A-2 resume point). */
export interface CursorRepo {
  get(stream: string, entity: string): Promise<{ lastSlot: number; lastSeq: number } | null>;
  set(stream: string, entity: string, lastSlot: number, lastSeq: number, network?: string): Promise<void>;
  /**
   * A-2 compare-and-set: advance the cursor ONLY from a strictly smaller
   * slot, in ONE conditional UPDATE (no read-then-set window — §9 queue
   * consumers run concurrently; leader election covers scheduled jobs
   * only). Inserts the row when absent; no-ops on the insert race (the
   * winner keeps the max).
   */
  setIfGreater(
    stream: string,
    entity: string,
    lastSlot: number,
    lastSeq: number,
    network?: string,
  ): Promise<boolean>;
}

export function createCursors(db: Db): CursorRepo {
  return {
    /** A-2: null when no cursor exists yet — resume must never skip work. */
    async get(stream: string, entity: string) {
      const rows = await db
        .select()
        .from(cursorsTable)
        .where(
          and(
            eq(cursorsTable.stream, stream),
            eq(cursorsTable.entity, entity),
          ),
        )
        .limit(1);
      if (rows.length === 0) return null;
      return { lastSlot: rows[0].lastSlot, lastSeq: rows[0].lastSeq };
    },

    /** Upsert the resume point for (stream, entity). */
    async set(
      stream: string,
      entity: string,
      lastSlot: number,
      lastSeq: number,
      network: string = DEFAULT_NETWORK,
    ) {
      await db
        .insert(cursorsTable)
        .values({ stream, entity, lastSlot, lastSeq, network })
        .onConflictDoUpdate({
          target: [cursorsTable.stream, cursorsTable.entity],
          set: { lastSlot, lastSeq, updatedAt: sql`now()` },
        });
    },

    async setIfGreater(
      stream: string,
      entity: string,
      lastSlot: number,
      lastSeq: number,
      network: string = DEFAULT_NETWORK,
    ) {
      const updated = await db
        .update(cursorsTable)
        .set({ lastSlot, lastSeq, updatedAt: sql`now()` })
        .where(
          and(
            eq(cursorsTable.stream, stream),
            eq(cursorsTable.entity, entity),
            // Guard clause IS the compare-and-set: an interleaved older
            // advance updates nothing (A-2).
            lt(cursorsTable.lastSlot, lastSlot),
          ),
        )
        .returning();
      if (updated.length > 0) return true;
      // Absent row: insert; on the insert race (a concurrent advance won),
      // the winner keeps the max and this call reports "not advanced".
      const insertedRow = await db
        .insert(cursorsTable)
        .values({ stream, entity, lastSlot, lastSeq, network })
        .onConflictDoNothing()
        .returning();
      return insertedRow.length > 0;
    },
  };
}

// Prod singleton bound to DATABASE_URL (Neon pooled connection, §1).
let prodDb: PostgresJsDatabase | undefined;
export function getDb(): Db {
  if (!process.env.DATABASE_URL) throw new Error("Missing DATABASE_URL (db/repos/ledger.ts)");
  prodDb ??= drizzle(postgres(process.env.DATABASE_URL, { prepare: false }));
  return prodDb;
}

export const ledger = {
  insert: (event: LedgerEventInput) => createLedger(getDb()).insert(event),
  byId: (eventId: string, network?: string) => createLedger(getDb()).byId(eventId, network),
  page: (
    policy: string,
    cursor: string | null,
    limit: number,
    network?: string,
  ) => createLedger(getDb()).page(policy, cursor, limit, network),
  bySlotRange: (policy: string, from: number, to: number, network?: string) =>
    createLedger(getDb()).bySlotRange(policy, from, to, network),
};

export const cursors = {
  get: (stream: string, entity: string) => createCursors(getDb()).get(stream, entity),
  setIfGreater: (
    stream: string,
    entity: string,
    lastSlot: number,
    lastSeq: number,
    network?: string,
  ) => createCursors(getDb()).setIfGreater(stream, entity, lastSlot, lastSeq, network),
  set: (
    stream: string,
    entity: string,
    lastSlot: number,
    lastSeq: number,
    network?: string,
  ) => createCursors(getDb()).set(stream, entity, lastSlot, lastSeq, network),
};
