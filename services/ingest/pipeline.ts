// services/ingest/pipeline.ts — the ingest pipeline (SPEC-BE §3 stages
// 2–3): venue/chain events → idempotent ledger insert (dedupe on insert,
// A-1/A-3) → XADD to the events:{policy} Redis Stream with a MAXLEN cap →
// monotonic cursor advance. A duplicate delivery (ledger insert returns
// false) writes NOTHING further — exactly one ledger row AND one stream
// entry per event (Review Focus #1). Refusal rows are slot-guarded (§7.3,
// A-4) and derive from the paired ledger event_id.
//
// Redis seam (controller ruling): the stream client sits behind the narrow
// StreamClient interface; production targets the real Upstash Redis
// Streams REST surface (XADD … MAXLEN ~ N — §9, Upstash row in §1), tests
// run against an in-memory implementation. No credentials are read at
// import time; the production client is constructed on demand.
import { createHash } from "node:crypto";
import { createCursors, type CursorRepo, type LedgerEventInput } from "../../db/repos/ledger.ts";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { VenueUpdate } from "../venue/types.ts";
import { guardianLedgerKind, ingestRefusal, refusalFromGuardianPayload } from "./refusal-ingest.ts";

type Db = PgliteDatabase | PostgresJsDatabase;

// §9: a Redis Stream is NOT a ledger — MAXLEN caps bound its growth; the
// Neon ledger is the system of record. ~ approximate trim (Upstream XADD).
export const STREAM_MAXLEN = 1_000;

export interface StreamClient {
  /** Append one entry; returns the stream id. Cap per §9 (MAXLEN ~ N). */
  xadd(
    stream: string,
    fields: Record<string, string>,
    opts?: { maxlen?: number },
  ): Promise<string>;
}

/**
 * Production client: Upstash Redis REST (§1 provider contract). Command
 * form: ["XADD", key, "MAXLEN", "~", N, "*", ...field, value, ...].
 * Names only in .env.example (UPSTASH_REDIS_REST_URL/_TOKEN); the
 * Vercel-injected-name reconciliation is Task 9's concern (SPEC-BE §13).
 */
export function upstashStreamClient(url = process.env.UPSTASH_REDIS_REST_URL, token = process.env.UPSTASH_REDIS_REST_TOKEN): StreamClient {
  if (!url || !token) throw new Error("Missing UPSTASH_REDIS_REST_URL/TOKEN (services/ingest/pipeline.ts)");
  return {
    async xadd(stream, fields, opts) {
      const cmd = ["XADD", stream];
      if (opts?.maxlen) cmd.push("MAXLEN", "~", String(opts.maxlen));
      cmd.push("*");
      for (const [k, v] of Object.entries(fields)) cmd.push(k, v);
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        // Upstash REST single-command form: a FLAT array whose first
        // element is the command name (the 2-D array form is /pipeline).
        body: JSON.stringify(cmd),
      });
      if (!res.ok) throw new Error(`Upstash XADD failed: ${res.status}`);
      const body = (await res.json()) as { result?: string; error?: string };
      if (body.error || typeof body.result !== "string") {
        throw new Error(`Upstash XADD error: ${body.error ?? "no result id"}`);
      }
      return body.result;
    },
  };
}

/** One shared field shape for ledger rows and stream entries. */
function streamFields(
  eventId: string,
  kind: string,
  slot: number,
  signature: string,
  network: string,
  payload: unknown,
): Record<string, string> {
  return {
    event_id: eventId,
    kind,
    slot: String(slot),
    signature,
    network,
    payload: JSON.stringify(payload),
  };
}

export type IngestOutcome = "written" | "duplicate" | "stale_slot" | "skipped";

export interface IngestResult {
  outcome: IngestOutcome;
  eventId?: string;
  streamId?: string;
}

export interface IngestedEvent {
  policyPda: string;
  eventId: string;
  kind: string;
  slot: number;
  outcome: IngestOutcome;
}

export interface IngestDeps {
  db: Db;
  ledger: {
    insert(event: LedgerEventInput): Promise<boolean>;
  };
  cursors?: CursorRepo;
  stream: StreamClient;
}

const DEFAULT_NETWORK = "mainnet-fork";

export function createIngest(deps: IngestDeps) {
  const cursors: CursorRepo = deps.cursors ?? createCursors(deps.db);
  const listeners = new Set<(e: IngestedEvent) => void>();

  /** After-commit notification for relay/UI fan-in (§3 stage 6 consumers). */
  function onEvent(cb: (e: IngestedEvent) => void): () => void {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  function emit(e: IngestedEvent) {
    for (const cb of listeners) cb(e);
  }

  function cursorKey(policyPda: string) {
    return { stream: `ingest:${policyPda}`, entity: "events" };
  }

  /**
   * A-2 compare-and-set: the cursor only ever advances (monotonic by
   * slot). Single writer per (stream, entity) per §9 leader election, so
   * read-then-set is sufficient; the guard makes out-of-order or replayed
   * writes harmless rather than correct-by-luck.
   */
  async function advanceCursor(stream: string, entity: string, slot: number, seq: number) {
    const current = await cursors.get(stream, entity);
    if (current !== null && slot <= current.lastSlot) return false;
    await cursors.set(stream, entity, slot, seq);
    return true;
  }

  /**
   * Process one Guardian program event (tx + logs path, §3 stage 3).
   * Order: slot guard → ledger insert (dedupe truth) → refusal row →
   * stream XADD → cursor advance → after-commit notification.
   */
  async function process(update: VenueUpdate, policyPda: string): Promise<IngestResult> {
    const payload = update.payload as Record<string, unknown>;
    const kind = guardianLedgerKind(String(payload.event ?? ""));
    if (kind === null) return { outcome: "skipped" }; // Unparsed raw: §7.3, never coerced
    if (typeof update.slot !== "number") return { outcome: "skipped" };

    const signature = String(payload.signature ?? "");
    if (!signature) return { outcome: "skipped" };

    // Layer-1 identity: event_id = (signature, instruction index). Log
    // decode is tx-level (the ix is not recoverable from logs), so the
    // Guardian event set of one tx is one ledger row at ix 0.
    const ixIndex = 0;
    const eventId = `${signature}:${ixIndex}`;

    // §7.3 slot monotonicity guard (A-4): an older-slot write is dropped
    // before ANY state is touched — ledger, refusal row and stream all stay
    // untouched on a reorged delivery.
    const cur = cursorKey(policyPda);
    const last = await cursors.get(cur.stream, cur.entity);
    if (last !== null && update.slot < last.lastSlot) {
      return { outcome: "stale_slot" };
    }

    const network = update.network ?? DEFAULT_NETWORK;
    const stored =
      kind === "Refusal" && payload.details !== undefined
        ? { reason: payload.reason, agentKey: payload.agentKey, details: payload.details }
        : payload;
    const ledgerInput: LedgerEventInput = {
      eventId,
      signature,
      ixIndex,
      policyPda,
      slot: update.slot,
      kind,
      // Store the normalized payload (Refusal keeps reason/agent/details);
      // Layer-2 digest covers the STORED payload (§1 hash layers: change
      // detection over what the row holds, not the raw frame).
      payload: stored,
      digestSha256: createHash("sha256")
        .update(JSON.stringify({ eventId, slot: update.slot, kind, payload: stored }))
        .digest("hex"),
      network,
    };
    const inserted = await deps.ledger.insert(ledgerInput);
    if (!inserted) {
      return { outcome: "duplicate", eventId };
    }

    // First-class refusal row (FR-14): id derived from the paired ledger
    // event_id — deterministic dedupe key for at-least-once delivery.
    const refusal = refusalFromGuardianPayload(payload, eventId);
    if (refusal) await ingestRefusal(deps.db, refusal);

    // Fan-out to the relay stream ONLY after the ledger commit (§3 stage 3
    // failure semantics: duplicate ⇒ no-op, never a second entry).
    const streamId = await deps.stream.xadd(
      `events:${policyPda}`,
      streamFields(eventId, kind, update.slot, signature, network, ledgerInput.payload),
      { maxlen: STREAM_MAXLEN },
    );

    await advanceCursor(cur.stream, cur.entity, update.slot, 0);

    const result: IngestResult = { outcome: "written", eventId, streamId };
    emit({ policyPda, eventId, kind, slot: update.slot, outcome: result.outcome });
    return result;
  }

  return { process, onEvent, advanceCursor };
}
