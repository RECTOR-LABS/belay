// services/relay.ts — the SSE relay (SPEC-BE §3 stage 6, §8 row 11): one
// XREAD loop over the events:{policy} Redis Stream rendered as
// text/event-stream. Resume: `Last-Event-ID` carries the Redis stream-ID
// cursor; absent → live-from-now ("$" — the snapshot refetch is the truth,
// SPEC-FE row 11). Frames are LedgerEvent payloads parsed against
// shared/schemas/events.ts — NO JSON envelope — enriched from the Neon
// ledger: the stream entry carries event_id, the ledger row carries digest
// and received_at (§9: the ledger is the system of record, the stream is a
// resume surface). Reader-side event_id dedupe covers at-least-once appends
// (the Task 5 duplicate-XADD contract note). The loop closes itself after
// softCloseMs (700 s < maxDuration 800, §9 maxDuration discipline: the
// server reconnects by closing; clients resubscribe with their cursor).
// A frame whose ledger row is missing or does not parse is SKIPPED, never
// fabricated (§7 never-guess); the client's missing-message detector and
// the /api/events cursor page are the designed catch-up for any skipped id.
import { createLedger, getDb, type LedgerRepo } from "../db/repos/ledger.ts";
import { upstashStreamClient, type StreamClient } from "./ingest/pipeline.ts";
import { LedgerKind } from "../shared/schemas/enums.ts";
import { LedgerEvent } from "../shared/schemas/events.ts";

export interface RelayDeps {
  stream: StreamClient;
  ledger: LedgerRepo;
  now: () => Date;
  network: string;
  /** SSE `retry:` hint (ms) — §8 row 11. */
  retryMs: number;
  /** XREAD BLOCK (ms); production holds the connection between events. */
  blockMs: number;
  /** Idle sleep between empty, non-blocking polls (hermetic seam pacing). */
  pollMs: number;
  /** Self-close before maxDuration 800 s (§9 maxDuration discipline). */
  softCloseMs: number;
}

const KINDS = LedgerKind.options as readonly string[];

function badRequest(what: string): Response {
  return Response.json({ error: "bad_request", detail: what }, { status: 400 });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const finish = () => {
    signal?.removeEventListener("abort", finish);
    clearTimeout(timer);
    resolve();
  };
  const timer = setTimeout(finish, ms);
  signal?.addEventListener("abort", finish);
  if (signal?.aborted) finish();
  return promise;
}

/** One SSE frame from a stream entry, enriched from the ledger. Null when
 * the entry has no resolvable LedgerEvent (missing row, closed-kind miss,
 * schema violation) — skipped, never fabricated. */
async function frameFor(
  deps: RelayDeps,
  entryId: string,
  fields: Record<string, string>,
  seen: Set<string>,
): Promise<{ id: string; data: string } | null> {
  const eventId = fields.event_id ?? "";
  if (!eventId || seen.has(eventId)) return null;
  seen.add(eventId);
  const row = await deps.ledger.byId(eventId, deps.network);
  if (!row || !KINDS.includes(row.kind)) return null;
  let data: string;
  try {
    data = JSON.stringify(
      LedgerEvent.parse({
        eventId: row.eventId,
        slot: row.slot,
        kind: row.kind,
        payload: row.payload,
        digestSha256: row.digestSha256,
        receivedAt: row.receivedAt,
      }),
    );
  } catch {
    return null;
  }
  return { id: entryId, data };
}

export function createRelay(deps: RelayDeps) {
  return {
    /** GET /api/stream → 200 text/event-stream (§8 row 11). */
    async stream(policy: string, lastEventId: string | null, opts: { signal?: AbortSignal } = {}): Promise<Response> {
      if (!policy) return badRequest("policy query parameter is required");
      // Last-Event-ID is a Redis stream-ID cursor: "$" (live-from-now) or
      // "<ms>-<seq>" / "<ms>". Malformed input is §8.1 class (i) — 400.
      const cursor = lastEventId ?? "$";
      if (cursor !== "$" && !/^\d+(-\d+)?$/.test(cursor)) {
        return badRequest("malformed Last-Event-ID cursor");
      }

      let open = true;
      let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
      const close = () => {
        if (!open) return;
        open = false;
        try {
          controller?.close();
        } catch {
          // already closed by teardown
        }
      };
      opts.signal?.addEventListener("abort", close);

      // F1: `$` is resolved ONCE to a concrete stream id. Re-resolving it per
      // poll would re-anchor past entries written in the idle windows between
      // empty BLOCK timeouts — silent drops the FE detector cannot see on
      // non-contiguous Redis ids. Entries already stored at open are the
      // snapshot refetch's truth (SPEC-FE row 11), not replayed.
      let next = cursor === "$" ? await deps.stream.lastId(`events:${policy}`) : cursor;

      const body = new ReadableStream<Uint8Array>({
        async start(c) {
          controller = c;
          const encoder = new TextEncoder();
          const emit = (chunk: string) => {
            if (open) controller?.enqueue(encoder.encode(chunk));
          };
          const seen = new Set<string>();
          try {
            // §8 row 11: `retry:` reconnect hint; the open comment carries
            // the response-level as-of (frames carry their own slot).
            emit(`retry: ${deps.retryMs}\n\n`);
            emit(
              `: as-of ${JSON.stringify({
                at: deps.now().toISOString(),
                network: deps.network,
              })}\n\n`,
            );
            const deadline = Date.now() + deps.softCloseMs;
            // F2: `open` joins the exit conditions so a cancel-path teardown
            // (client gone without an AbortSignal) stops the poll loop too —
            // it must not keep holding the Redis connection until the deadline.
            while (open && !opts.signal?.aborted && Date.now() < deadline) {
              const entries = await deps.stream.xread(
                [{ key: `events:${policy}`, id: next }],
                { blockMs: deps.blockMs },
              );
              if (entries.length === 0) {
                await sleep(deps.pollMs, opts.signal);
                continue;
              }
              for (const entry of entries) {
                next = entry.id; // advance past skipped entries too — never re-read
                const frame = await frameFor(deps, entry.id, entry.fields, seen);
                if (frame) emit(`id: ${frame.id}\ndata: ${frame.data}\n\n`);
                if (!open || opts.signal?.aborted) break;
              }
            }
          } finally {
            opts.signal?.removeEventListener("abort", close);
            close();
          }
        },
        cancel() {
          close();
        },
      });

      return new Response(body, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache, no-transform",
        },
      });
    },
  };
}

/** Production binding: Upstash Redis Streams + Neon ledger, env names only. */
export function prodDeps(): RelayDeps {
  return {
    stream: upstashStreamClient(),
    ledger: createLedger(getDb()),
    now: () => new Date(),
    network: "mainnet-fork",
    retryMs: 5000,
    blockMs: 15_000,
    pollMs: 1_000,
    softCloseMs: 700_000,
  };
}
