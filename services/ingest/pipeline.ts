// services/ingest/pipeline.ts — the ingest pipeline (SPEC-BE §3 stages
// 2–3): venue/chain events → idempotent ledger insert (dedupe on insert,
// A-1/A-3) → XADD to the events:{policy} Redis Stream with a MAXLEN cap →
// monotonic cursor advance. A duplicate delivery (ledger insert returns
// false) writes NOTHING further — exactly one ledger row AND one stream
// entry per event for NEW rows (Review Focus #1); KNOWN redeliveries
// (ledger row already present) complete their remaining stages idempotently
// instead of short-circuiting (§9 Delivery semantics). Refusal rows derive
// from the paired ledger event_id.
//
// Redis seam (controller ruling): the stream client sits behind the narrow
// StreamClient interface (XADD + XREAD); production targets the real Upstash
// Redis Streams REST surface (XADD … MAXLEN ~ N — §9, XREAD with stream-ID
// resume — §3 stage 6), tests run against an in-memory implementation. No
// credentials are read at import time; the production client is constructed
// on demand.
import { createHash } from "node:crypto";
import { createCursors, type CursorRepo, type LedgerEventInput, type LedgerRepo } from "../../db/repos/ledger.ts";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { LedgerKind } from "../../shared/schemas/enums.ts";
import type { VenueUpdate } from "../venue/types.ts";
import { guardianLedgerKind, ingestRefusal, refusalFromGuardianPayload } from "./refusal-ingest.ts";
import { ingestMaterialization } from "./materialize.ts";

type Db = PgliteDatabase | PostgresJsDatabase;

// §9: a Redis Stream is NOT a ledger — MAXLEN caps bound its growth; the
// Neon ledger is the system of record. ~ approximate trim (Upstream XADD).
export const STREAM_MAXLEN = 1_000;

export interface StreamEntry {
  id: string;
  fields: Record<string, string>;
}

export interface StreamClient {
  /** Append one entry; returns the stream id. Cap per §9 (MAXLEN ~ N). */
  xadd(
    stream: string,
    fields: Record<string, string>,
    opts?: { maxlen?: number },
  ): Promise<string>;
  /**
   * §3 stage 6 (Relay): entries with an id strictly greater than the resume
   * cursor. Cursor "$" = live-from-now (nothing already stored replays);
   * "0" = the whole retained stream. Production form:
   * XREAD [BLOCK ms] STREAMS key… id… — Upstash returns each entry's fields
   * as a flat [field, value, …] array.
   */
  xread(
    streams: { key: string; id: string }[],
    opts?: { blockMs?: number },
  ): Promise<StreamEntry[]>;
  /**
   * The newest stream id ("0-0" when the stream is empty) — the one-time
   * resolution of "$" (live-from-now) for a relay opening without a
   * Last-Event-ID. Resolving once and reading strictly-after that id keeps
   * the live loop gap-free; re-resolving "$" per poll would re-anchor past
   * entries written between polls (§3 stage 6 resume semantics).
   */
  lastId(stream: string): Promise<string>;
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
    async xread(streams, opts) {
      const cmd = ["XREAD"];
      if (opts?.blockMs) cmd.push("BLOCK", String(opts.blockMs));
      cmd.push("STREAMS", ...streams.map((s) => s.key), ...streams.map((s) => s.id));
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(cmd),
      });
      if (!res.ok) throw new Error(`Upstash XREAD failed: ${res.status}`);
      const body = (await res.json()) as { result?: unknown; error?: string };
      if (body.error) throw new Error(`Upstash XREAD error: ${body.error}`);
      // result: [[key, [[id, [field, value, …]], …]], …] | null (nothing new).
      const result = body.result as [string, [string, string[]][]][] | null;
      if (!result) return [];
      const byKey = new Map(result.map(([key, entries]) => [key, entries]));
      const out: StreamEntry[] = [];
      for (const s of streams) {
        for (const [id, flat] of byKey.get(s.key) ?? []) {
          const fields: Record<string, string> = {};
          for (let i = 0; i + 1 < flat.length; i += 2) fields[flat[i]] = flat[i + 1];
          out.push({ id, fields });
        }
      }
      return out;
    },
    async lastId(stream) {
      // Last entry by id, descending: XREVRANGE key + - COUNT 1.
      const cmd = ["XREVRANGE", stream, "+", "-", "COUNT", "1"];
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(cmd),
      });
      if (!res.ok) throw new Error(`Upstash XREVRANGE failed: ${res.status}`);
      const body = (await res.json()) as { result?: unknown; error?: string };
      if (body.error) throw new Error(`Upstash XREVRANGE error: ${body.error}`);
      // result: [[id, [field, value, …]], …] — one entry, or empty/null stream.
      const result = body.result as [string, string[]][] | null;
      return result && result.length > 0 ? result[0][0] : "0-0";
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
  ledger: LedgerRepo;
  cursors?: CursorRepo;
  stream: StreamClient;
}

const DEFAULT_NETWORK = "mainnet-fork";

/** The ingest cursor stream/entity pair for one policy (§4 dedupe/cursor key). */
export function ingestCursorKey(policyPda: string): { stream: string; entity: string } {
  return { stream: `ingest:${policyPda}`, entity: "events" };
}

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

  /**
   * A-2: monotonic via the repo's SQL-conditional setIfGreater — one
   * UPDATE … WHERE last_slot < :slot, so interleaved concurrent queue
   * consumers can never regress the cursor (leader election covers
   * scheduled jobs, not this path).
   */
  async function advanceCursor(stream: string, entity: string, slot: number, seq: number) {
    return cursors.setIfGreater(stream, entity, slot, seq);
  }

  /**
   * Process one Guardian program event (tx + logs path, §3 stage 3).
   * Order: slot guard → ledger insert (dedupe truth) → refusal row →
   * stream XADD → cursor advance → after-commit notification.
   */
  async function process(update: VenueUpdate, policyPda: string, opts?: { fromReconcile?: boolean }): Promise<IngestResult> {
    const payload = update.payload as Record<string, unknown>;
    const kind = guardianLedgerKind(String(payload.event ?? ""));
    if (kind === null) return { outcome: "skipped" }; // Unparsed raw: §7.3, never coerced
    if (typeof update.slot !== "number") return { outcome: "skipped" };

    const signature = String(payload.signature ?? "");
    if (!signature) return { outcome: "skipped" };

    // Layer-1 identity: event_id = (signature, instruction index). §4
    // DEVIATION (comment on record): log decode is tx-level — the ix is
    // not recoverable from `Program data:` logs, and the committed program
    // emits MULTIPLE events per tx (order: SnapshotWritten + OrderSettled;
    // kill: PolicyTransition + Tripped), so ixIndex=0 alone would collapse
    // co-tx events into one event_id and silently drop the second insert.
    // Until ix-level attribution exists (webhook tx meta — RECTOR
    // sign-off item), ixIndex carries the LedgerKind ordinal (append-only
    // per A11, so deterministic across deploys) AND the id appends the
    // kind: `${signature}:${ixIndex}:${kind}`. The kind ordinal keeps the
    // DB-enforced (network, signature, ix_index) UNIQUE from collapsing
    // DISTINCT-KIND co-tx pairs (order: SnapshotWritten + OrderSettled;
    // kill: PolicyTransition + Tripped); the kind in the id keeps the id
    // self-describing. KNOWN RESIDUAL (same-kind co-tx repeats): two
    // Guardian ixs of the SAME event kind in one tx (e.g. bundled
    // order/set_limits/rearm per §8 /api/delegate/build multi-ix builds)
    // still collapse under (signature, kind-ordinal) identity — the second
    // real event would triple-unique-reject and drop. This holds until
    // ix-level attribution lands (Task 6/7 pointer); RECTOR sign-off item
    // names it explicitly.
    const ixIndex = (LedgerKind.options as readonly string[]).indexOf(kind);
    const eventId = `${signature}:${ixIndex}:${kind}`;

    // Existence-first redelivery (§9 Delivery semantics): a KNOWN event
    // (ledger row already present — the first delivery committed it but a
    // downstream stage failed, and a higher-slot event may have advanced
    // the cursor since) must COMPLETE its remaining stages idempotently —
    // the §7.3 slot guard applies to NEW rows only, never to a redelivery
    // of an already-committed event (else the un-acked refusal write is
    // orphaned forever, A-3).
    const cur = ingestCursorKey(policyPda);
    const network = update.network ?? DEFAULT_NETWORK;
    const known = await deps.ledger.byId(eventId, network);
    if (known !== null) {
      // Idempotent completion: the refusal write no-ops on its derived id,
      // and the §4 materialization (policies/snapshots/order_records —
      // final-review I-2) re-runs idempotently the same way (a lost
      // materialization after the ledger commit completes on redelivery).
      const refusal = refusalFromGuardianPayload(payload, eventId);
      if (refusal) await ingestRefusal(deps.db, refusal);
      await ingestMaterialization(deps.db, payload, {
        policyPda,
        eventId,
        signature,
        slot: update.slot,
        network,
      });
      // XADD on duplicate stays open BY CONTRACT for Tasks 8/9 (at-least-
      // once append + reader-side event_id dedupe) — violation-driven gap,
      // NOT an accepted §10 mode.
      return { outcome: "duplicate", eventId };
    }

    // §7.3 slot monotonicity guard (A-4), scoped to NEW rows: an unseen
    // older-slot write is dropped before ANY state is touched — ledger,
    // refusal row and stream all stay untouched on a reorged delivery.
    // The reconcile re-drive (§3 stage 4) opts out: its entries come from
    // getSignaturesForAddress/getTransaction at confirmed CHAIN truth, not
    // from a possibly-reorged delivery, so a gap under an advanced cursor
    // (webhook loss, §10) must LAND here — the ledger ON CONFLICT dedupe
    // stays the sole arbiter of what is actually new.
    const last = await cursors.get(cur.stream, cur.entity);
    if (!opts?.fromReconcile && last !== null && update.slot < last.lastSlot) {
      return { outcome: "stale_slot" };
    }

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

    // First-class refusal row (FR-14): id derived from the paired ledger
    // event_id — deterministic dedupe key for at-least-once delivery.
    // §9 Delivery semantics: an un-acked delivery is REDELIVERED and must
    // COMPLETE its remaining stages — a duplicate ledger insert (crash or
    // redelivery between the ledger commit and this write) still re-runs
    // the idempotent refusal write (no-ops on the derived id) instead of
    // short-circuiting.
    const refusal = refusalFromGuardianPayload(payload, eventId);
    if (refusal) await ingestRefusal(deps.db, refusal);

    // §4 materialization plane (final-review I-2): PolicyTransition/Tripped
    // → policies, SnapshotWritten → snapshots (order-path included),
    // OrderSettled → order_records. Idempotent on each §4 identity, so the
    // duplicate-race arm below still completes it the same way.
    await ingestMaterialization(deps.db, payload, {
      policyPda,
      eventId,
      signature,
      slot: update.slot,
      network,
    });

    if (!inserted) {
      // CONTRACT NOTE (violation-driven, NOT an accepted §10 mode): the
      // XADD stage does NOT re-run on duplicate — an XADD lost after the
      // ledger commit stays lost from the stream until Tasks 8/9 land
      // at-least-once append + reader-side event_id dedupe. The ledger is
      // the system of record (§9 Replay); the stream is a resume surface.
      return { outcome: "duplicate", eventId };
    }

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
