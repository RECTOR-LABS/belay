// db/repos/refusals.ts — additive refusals READ repository over the §4
// refusal entity (SPEC-BE §8 GET /api/refusals). Network-scoped (§9
// fork-RPC targeting): rows never mix fork and mainnet data. Slot-ordered
// so a refusal that arrives before its order event still renders in chain
// order (§4 timestamp and slot semantics). The write path lives in
// services/ingest/refusal-ingest.ts (Task 5); Task 5's dead unscoped read
// was removed — this is its network-scoped replacement.
import { and, asc, eq } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import { refusals } from "../schema.ts";

const DEFAULT_NETWORK = "mainnet-fork";

type Db = PgliteDatabase | PostgresJsDatabase;

export interface RefusalReadRow {
  id: string;
  signature: string;
  policyPda: string;
  agentKey: string;
  reason: string;
  details: unknown;
  slot: number;
  at: string; // created_at, UTC ISO-8601
  network: string;
}

export interface RefusalRepo {
  listByPolicy(policy: string, network?: string): Promise<RefusalReadRow[]>;
}

export function createRefusals(db: Db): RefusalRepo {
  return {
    async listByPolicy(policy: string, network: string = DEFAULT_NETWORK) {
      const rows = await db
        .select()
        .from(refusals)
        .where(and(eq(refusals.policyPda, policy), eq(refusals.network, network)))
        .orderBy(asc(refusals.slot), asc(refusals.createdAt));
      return rows.map((r) => ({
        id: r.id,
        signature: r.signature,
        policyPda: r.policyPda,
        agentKey: r.agentKey,
        reason: r.reason,
        details: r.detailsJson,
        slot: r.slot,
        at: r.createdAt.toISOString(),
        network: r.network,
      }));
    },
  };
}

// Prod singleton bound to DATABASE_URL (Neon pooled connection, §1).
let prodDb: PostgresJsDatabase | undefined;
function getDb(): Db {
  if (!process.env.DATABASE_URL) throw new Error("Missing DATABASE_URL (db/repos/refusals.ts)");
  prodDb ??= drizzle(postgres(process.env.DATABASE_URL, { prepare: false }));
  return prodDb;
}

export const refusalsRepo = {
  listByPolicy: (policy: string, network?: string) => createRefusals(getDb()).listByPolicy(policy, network),
};
