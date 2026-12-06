// db/repos/snapshots.ts — snapshot repository over the §4 snapshot entity
// (day-baseline candidates, S-11). Insert is idempotent by the §4 dedupe key
// (network, policy_pda, slot, writer): at-least-once keeper re-runs and
// concurrent writers no-op instead of duplicating baseline candidates — the
// Task 3 note's onConflictDoNothing discipline with boolean insert truth
// (mirrors ledger.insert). Baseline reads implement the A4 anchor: the
// newest snapshot strictly before UTC midnight of `now`; a post-midnight
// snapshot never becomes the baseline.
import { and, desc, eq, lt } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { snapshots } from "../schema.ts";

// Repos run on either Neon (postgres-js) or embedded PG (PGlite tests).
export type SnapshotsDb = PgliteDatabase | PostgresJsDatabase;

// §4 closed writer enum (A11: closed value sets, never synonyms).
export type SnapshotWriter = "order_path" | "keeper" | "owner";

export interface SnapshotInsert {
  policyPda: string;
  equityUsdCents: number;
  takenAt: Date;
  writer: SnapshotWriter;
  signature: string;
  slot: number;
  network?: string;
}

export interface BaselineRow {
  equityUsdCents: number;
  takenAt: string; // UTC ISO-8601
  slot: number;
}

export interface SnapshotsRepo {
  /** Idempotent by (network, policy_pda, slot, writer): true iff inserted. */
  insert(input: SnapshotInsert): Promise<boolean>;
  /** A4 baseline: newest pre-midnight snapshot, null when none exists. */
  latestPreMidnight(policyPda: string, now: Date, network?: string): Promise<BaselineRow | null>;
}

const DEFAULT_NETWORK = "mainnet-fork";

/** UTC midnight of `now`'s day — the baseline promotion boundary (A4). */
function utcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function createSnapshots(db: SnapshotsDb): SnapshotsRepo {
  return {
    async insert(input: SnapshotInsert): Promise<boolean> {
      const inserted = await db
        .insert(snapshots)
        .values({
          policyPda: input.policyPda,
          equityUsdCents: input.equityUsdCents,
          takenAt: input.takenAt,
          writer: input.writer,
          signature: input.signature,
          slot: input.slot,
          network: input.network ?? DEFAULT_NETWORK,
        })
        .onConflictDoNothing()
        .returning();
      return inserted.length > 0;
    },

    async latestPreMidnight(policyPda: string, now: Date, network: string = DEFAULT_NETWORK): Promise<BaselineRow | null> {
      const rows = await db
        .select()
        .from(snapshots)
        .where(
          and(
            eq(snapshots.policyPda, policyPda),
            eq(snapshots.network, network),
            lt(snapshots.takenAt, utcMidnight(now)),
          ),
        )
        .orderBy(desc(snapshots.takenAt))
        .limit(1);
      if (rows.length === 0) return null;
      const row = rows[0];
      return { equityUsdCents: row.equityUsdCents, takenAt: row.takenAt.toISOString(), slot: row.slot };
    },
  };
}
