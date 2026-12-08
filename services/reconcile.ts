// services/reconcile.ts — the §9-row-4 cursor-vs-chain diff, shared by the
// keeper's reconcile cron (Daemon plane, daemon/keeper.ts) and the
// serverless /api/reconcile cron route (vercel.json schedule). The §9 row
// splits reconcile in two halves: the signature re-drive
// (getSignaturesForAddress sweep → re-queue gaps) lives keeper-side ("§9
// Scheduling: Keeper on the Daemon"); this module is the cursor-truth half —
// it measures, per policy, how far the ingest cursor sits behind chain
// height and flags the policies beyond CURSOR_LAG_BOUND_SLOTS (a frozen
// cursor with a live chain is exactly the §10 "Phoenix WS drop / webhook
// loss" signature). Read-only and idempotent: safe under cron
// at-least-once jitter (05 §6 [V21]).
import { eq } from "drizzle-orm";

import { cursors as cursorsTable, policies as policiesTable } from "../db/schema.ts";
import { createCursors, getDb, type CursorRepo, type Db } from "../db/repos/ledger.ts";

/** A cursor more than this many slots behind chain height is MISSED (§9 row 4). */
export const CURSOR_LAG_BOUND_SLOTS = 50;

export interface CursorLag {
  policyPda: string;
  cursorSlot: number;
  chainSlot: number;
  lagSlots: number;
  beyondBound: boolean;
}

/** The ingest cursor stream/entity pair for one policy (services/ingest/pipeline.ts). */
export function ingestCursorKey(policyPda: string): { stream: string; entity: string } {
  return { stream: `ingest:${policyPda}`, entity: "events" };
}

/**
 * One policy's cursor-vs-chain diff. A policy with NO cursor row is
 * live-from-now (pipeline "$" semantics — resume never skips work) and is
 * deliberately NOT flagged: there is no stored position to lag behind.
 */
export async function cursorDiffForPolicy(opts: {
  policyPda: string;
  cursors: CursorRepo;
  chainSlot: number;
  bound?: number;
}): Promise<CursorLag | null> {
  const key = ingestCursorKey(opts.policyPda);
  const cursor = await opts.cursors.get(key.stream, key.entity);
  if (cursor === null) return null;
  const bound = opts.bound ?? CURSOR_LAG_BOUND_SLOTS;
  const lagSlots = Math.max(0, opts.chainSlot - cursor.lastSlot);
  return {
    policyPda: opts.policyPda,
    cursorSlot: cursor.lastSlot,
    chainSlot: opts.chainSlot,
    lagSlots,
    beyondBound: lagSlots > bound,
  };
}

export interface ReconcileDeps {
  /** Policy accessor (prod: getDb() memoized lazily — no env at import). */
  db(): Db;
  cursors: CursorRepo;
  /** Current chain height; null = no RPC / probe failure (honest no-diff). */
  chainSlot(): Promise<number | null>;
  network: string;
}

export function createReconcileApi(deps: ReconcileDeps) {
  return {
    /** GET /api/reconcile → the diff receipt (read-only; never mutates). */
    async run(): Promise<Response> {
      const at = new Date().toISOString();
      const height = await deps.chainSlot();
      if (height === null) {
        return Response.json({ diffed: false, reason: "no-chain", lags: [], at });
      }
      const rows = await deps
        .db()
        .select({ policyPda: policiesTable.policyPda })
        .from(policiesTable)
        .where(eq(policiesTable.network, deps.network));
      const lags: CursorLag[] = [];
      for (const row of rows) {
        const lag = await cursorDiffForPolicy({
          policyPda: row.policyPda,
          cursors: deps.cursors,
          chainSlot: height,
        });
        if (lag?.beyondBound) lags.push(lag);
      }
      return Response.json({
        diffed: true,
        height,
        lags,
        policies: rows.length,
        network: deps.network,
        at,
      });
    },
  };
}

/** JSON-RPC getSlot probe; failures return null (logged, never guessed). */
export function chainSlotProbe(rpcEndpoint: string): () => Promise<number | null> {
  return async () => {
    try {
      const res = await fetch(rpcEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [] }),
      });
      if (!res.ok) throw new Error(`getSlot failed: ${res.status}`);
      const body = (await res.json()) as { result?: unknown };
      return typeof body.result === "number" ? body.result : null;
    } catch (err) {
      console.error("health: chain slot probe failed", err);
      return null;
    }
  };
}

/** Production binding: Neon + the env RPC (name only); no default URLs. */
export function prodReconcileDeps(source: Record<string, string | undefined> = process.env): ReconcileDeps {
  let cell: { db: Db; cursors: CursorRepo } | undefined;
  const bind = (): { db: Db; cursors: CursorRepo } =>
    (cell ??= { db: getDb(), cursors: createCursors(getDb()) });
  const rpc = source.SOLANA_RPC_ENDPOINT;
  return {
    db: () => bind().db,
    cursors: {
      get: (stream, entity) => bind().cursors.get(stream, entity),
      set: (stream, entity, lastSlot, lastSeq, network) =>
        bind().cursors.set(stream, entity, lastSlot, lastSeq, network),
      setIfGreater: (stream, entity, lastSlot, lastSeq, network) =>
        bind().cursors.setIfGreater(stream, entity, lastSlot, lastSeq, network),
    },
    chainSlot: rpc ? chainSlotProbe(rpc) : async () => null,
    network: source.BELAY_NETWORK ?? "mainnet-fork",
  };
}
