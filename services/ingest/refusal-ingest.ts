// services/ingest/refusal-ingest.ts — typed normalization of Guardian
// program events (Refusal / Tripped / SnapshotWritten / OrderSettled /
// PolicyTransition) into ledger rows and first-class refusal rows (SPEC-BE
// §3 stage 3, §7.3, FR-14). ALL program-event parsing goes through the
// shared IDL decoder in services/venue/guardian-events.ts — this module
// never re-parses borsh bytes. Refusal rows are slot-guarded by the
// pipeline (§7.3 / A-4) and their id derives deterministically from the
// paired ledger event_id, so at-least-once delivery dedupes on insert.
import { eq } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { refusals } from "../../db/schema.ts";
import { LedgerKind } from "../../shared/schemas/enums.ts";
import type { z } from "zod";

type LedgerKindValue = z.infer<typeof LedgerKind>;

type Db = PgliteDatabase | PostgresJsDatabase;

// §4 ledger kind for a program event: the IDL event name verbatim. `null`
// for anything outside the closed LedgerKind union (e.g. an Unparsed
// raw payload) — never coerced (§7.3).
export function guardianLedgerKind(name: string): LedgerKindValue | null {
  return (LedgerKind.options as readonly string[]).includes(name)
    ? (name as LedgerKindValue)
    : null;
}

export interface RefusalRow {
  id: string;
  signature: string;
  policyPda: string;
  agentKey: string;
  reason: string;
  detailsJson: unknown;
  network: string;
  slot: number;
}

/**
 * Build the refusal row paired with a ledger event. `null` when the
 * payload is not a parsed Refusal (other kinds / Unparsed raw). The id is
 * `refusal:${ledgerEventId}` — deterministic, so a redelivered event
 * no-ops on the primary key instead of duplicating product data.
 */
export function refusalFromGuardianPayload(
  payload: Record<string, unknown>,
  ledgerEventId: string,
): RefusalRow | null {
  if (payload.event !== "Refusal") return null;
  const agentKey = payload.agentKey;
  const reason = payload.reason;
  const slot = payload.slot;
  if (
    typeof agentKey !== "string" ||
    typeof reason !== "string" ||
    typeof slot !== "number" ||
    typeof payload.signature !== "string" ||
    typeof payload.policyPda !== "string"
  ) {
    return null;
  }
  return {
    id: `refusal:${ledgerEventId}`,
    signature: payload.signature,
    policyPda: payload.policyPda,
    agentKey,
    reason,
    detailsJson: payload.details ?? null,
    network: "mainnet-fork",
    slot,
  };
}

/** Insert the refusal row; idempotent on its derived id (§9 Idempotency). */
export async function ingestRefusal(db: Db, row: RefusalRow): Promise<boolean> {
  const inserted = await db
    .insert(refusals)
    .values({
      id: row.id,
      signature: row.signature,
      policyPda: row.policyPda,
      agentKey: row.agentKey,
      reason: row.reason,
      detailsJson: row.detailsJson,
      network: row.network,
      slot: row.slot,
    })
    .onConflictDoNothing()
    .returning();
  return inserted.length > 0;
}

/** Read one policy's refusals (§8 GET /api/refusals shape). */
export async function refusalsForPolicy(db: Db, policyPda: string) {
  return db.select().from(refusals).where(eq(refusals.policyPda, policyPda));
}
