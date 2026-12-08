// lib/sse.ts — the row-11 stream client (SPEC-FE §4): GET /api/stream with
// Last-Event-ID resume, the missing-message detector (a stream-id sequence
// gap forces GET /api/events gap-fill from the last ledger cursor) and the
// 1 s→30 s exponential reconnect backoff that resets after 5 s live. The
// reconnect schedule is the app's ONE permitted timer (F-2, Plan 3 Global
// Constraints): a fixed 700 s client schedule; the deployed relay
// soft-closes its own window at the same 700 s (services/relay.ts
// softCloseMs), so a server-won rotation arrives as a clean EOF and joins
// the healthy rotation path instead of the backoff ladder. The server
// `retry:` hint is parsed and deliberately ignored.
// Transport only: parsed LedgerEvents flow to `onEvent` (the caller
// dispatches them into lib/store.ts) and the status surface styles the §3
// status line — it never changes taxonomy state, and no other part of the
// app schedules anything.
import { LedgerEvent } from "../shared/schemas/events.ts";
import type { EventsEnvelope, LedgerEvent as LedgerEventValue } from "../shared/schemas/events.ts";
import type { Fetched } from "./api.ts";
import { api } from "./api.ts";
import { reportStreamStatus } from "./stream-status.ts";

/** Stream health for the §3 status line: `connected` (live frames), `resuming`
 * (the missing-message detector is replaying from the cursor), `offline`
 * (reconnect scheduled — the "Live updates paused" banner). `degraded` is
 * health-poll styling elsewhere, never this client's word. */
export type StreamStatus = "connected" | "resuming" | "offline";

export type Schedule = (fn: () => void, ms: number) => () => void;

export type GapFill = (policy: string, cursor: string | null) => Promise<Fetched<EventsEnvelope>>;

export interface SseDeps {
  fetch?: typeof fetch;
  /** The reconnect scheduler — the one permitted timer seam. */
  schedule?: Schedule;
  /** GET /api/events gap-fill; defaults to the fetch layer's events row. */
  gapFill?: GapFill;
  now?: () => number;
  /** Fixed reconnect schedule (F-2) — under the server's 800 s window. */
  reconnectMs?: number;
  /** Drop backoff ladder: base × 2^(n-1), capped. */
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** A connection that lived at least this long was healthy — the next drop
   * restarts the ladder (§4 row 11: "reset after 5 s live"). */
  liveResetMs?: number;
}

export interface SseHandle {
  /** Stop the client for good: aborts the live connection, cancels every
   * scheduled reconnect. */
  close(): void;
  /** The Last-Event-ID cursor — the id of the last frame seen, or null while
   * the client has not yet seen one (page reload: resumes from now). */
  cursor(): string | null;
}

/** Redis stream-id ordering (`<ms>-<seq>`). Non-numeric ids order unprovable —
 * the detector stays silent rather than guess. */
function streamIdParts(id: string): { ms: number; seq: number } | null {
  const m = /^(\d+)(?:-(\d+))?$/.exec(id);
  if (!m) return null;
  return { ms: Number(m[1]), seq: m[2] === undefined ? 0 : Number(m[2]) };
}

/** The missing-message detector (re-implemented from 07-arch/v4-web.md's
 * sequence-gap rule, never copied — SPEC-FE §4 row 11). Stream ids are
 * `<ms>-<seq>`: within one ms, seq counts XADDs from 0, so a jump (or a new-ms
 * entry with seq > 0) proves entries we never saw existed at that ms — relay
 * skips and lost frames both land here. Pure time passage across ms is not a
 * gap. */
export function isGap(prev: string | null, next: string): boolean {
  if (prev === null) return false;
  const a = streamIdParts(prev);
  const b = streamIdParts(next);
  if (!a || !b) return false;
  if (b.ms === a.ms) return b.seq !== a.seq + 1;
  return b.seq > 0;
}

/** Incremental SSE frame parser over the text chunks: dispatches each
 * blank-line-terminated block as (id, data-or-null). Comments (`: as-of …`,
 * keep-alives) and `retry:` hints are consumed and ignored (F-2: the fixed
 * client schedule wins; frames are `id:`/`data:` pairs only). */
function makeFrameParser(onFrame: (id: string | null, data: string | null) => void) {
  let buf = "";
  return {
    feed(chunk: string) {
      buf += chunk;
      let idx = buf.indexOf("\n\n");
      while (idx >= 0) {
        dispatch(buf.slice(0, idx));
        buf = buf.slice(idx + 2);
        idx = buf.indexOf("\n\n");
      }
    },
  };

  function dispatch(block: string) {
    let id: string | null = null;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue; // comment
      if (line.startsWith("id:")) id = line.slice(3).trimStart();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      // `retry:` and unknown fields: parsed, never adopted
    }
    if (id === null && data.length === 0) return;
    onFrame(id, data.length > 0 ? data.join("\n") : null);
  }
}

export function createSse(deps: SseDeps = {}): { connect(policy: string, onEvent: (event: LedgerEventValue) => void, opts?: { onStatus?: (status: StreamStatus) => void }): SseHandle } {
  const rt = {
    fetch: deps.fetch ?? fetch.bind(globalThis),
    schedule: deps.schedule ?? defaultSchedule,
    gapFill: deps.gapFill ?? ((policy: string, cursor: string | null) => api.events(policy, cursor)),
    now: deps.now ?? Date.now,
    reconnectMs: deps.reconnectMs ?? 700_000,
    backoffBaseMs: deps.backoffBaseMs ?? 1_000,
    backoffMaxMs: deps.backoffMaxMs ?? 30_000,
    liveResetMs: deps.liveResetMs ?? 5_000,
  };

  function connect(policy: string, onEvent: (event: LedgerEventValue) => void, opts?: { onStatus?: (status: StreamStatus) => void }): SseHandle {
    let closed = false;
    // Cursor bookkeeping: every frame id (last stream id delivered) rides the
    // Last-Event-ID header of every reconnect; the events-page cursor for
    // gap-fill is derived from the last delivered ledger event.
    let lastId: string | null = null;
    let lastEvent: LedgerEventValue | null = null;
    let failures = 0;
    let abort: AbortController | null = null;
    let cancelScheduled: (() => void) | null = null;
    let scheduledReconnect = false;
    let filling = false;
    let pendingGap = false;
    let connectedNow = false;
    // Every transition publishes app-wide (the §3 status line chip
    // subscribes) and to this connection's own listener.
    const status = (s: StreamStatus) => {
      reportStreamStatus(s);
      opts?.onStatus?.(s);
    };

    async function open(): Promise<void> {
      if (closed) return;
      abort = new AbortController();
      scheduledReconnect = false;
      const headers: Record<string, string> = lastId ? { "last-event-id": lastId } : {};
      let res: Response;
      try {
        res = await rt.fetch(`/api/stream?policy=${encodeURIComponent(policy)}`, { headers, signal: abort.signal });
      } catch {
        return drop();
      }
      if (!res.ok || !res.body) return drop();
      const openedAt = rt.now();
      status("connected");
      connectedNow = true;
      // THE fixed schedule (F-2): reconnect at 700 s into every live
      // connection — matching the relay's own 700 s soft-close, whichever
      // wins the per-rotation race; the loser case (clean server EOF) is
      // routed through the same healthy rotation in drop().
      cancelScheduled = rt.schedule(() => {
        scheduledReconnect = true;
        abort?.abort();
      }, rt.reconnectMs);
      let cleanEof = false;
      try {
        cleanEof = await read(res.body);
      } catch {
        cleanEof = false; // abort/transport drop — handled by drop()
      }
      return drop(openedAt, cleanEof);
    }

    /** true iff the stream ended with a clean EOF (`done`), not a throw. A
     * scheduled-reconnect abort surfaces here as `done` too (the reader is
     * cancelled), which is fine: drop() routes that by its own flag. */
    async function read(body: ReadableStream<Uint8Array>): Promise<boolean> {
      const signal = abort!.signal;
      const reader = body.getReader();
      const cancel = () => void reader.cancel().catch(() => {});
      signal.addEventListener("abort", cancel);
      if (signal.aborted) cancel();
      const decoder = new TextDecoder();
      const parser = makeFrameParser(handleFrame);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return true;
          parser.feed(decoder.decode(value, { stream: true }));
        }
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    }

    function handleFrame(id: string | null, data: string | null): void {
      if (id !== null) {
        const gap = isGap(lastId, id);
        lastId = id; // every frame advances the resume cursor
        if (gap) {
          if (filling) pendingGap = true; // coalesce; fillGap loops until even
          else void fillGap();
        }
      }
      if (data === null) return;
      let raw: unknown;
      try {
        raw = JSON.parse(data);
      } catch {
        console.warn(`[belay:sse] frame ${id ?? "?"} is not JSON — skipped, never fabricated`);
        return;
      }
      const parsed = LedgerEvent.safeParse(raw);
      if (!parsed.success) {
        console.warn(`[belay:sse] frame ${id ?? "?"} violates the event schema — skipped, never fabricated`);
        return;
      }
      lastEvent = parsed.data;
      onEvent(parsed.data);
    }

    /** The detector's forced catch-up: page /api/events from the last
     * delivered event's ledger cursor and feed the parsed envelope through the
     * same onEvent path (the store dedupes by event_id). One fill runs at a
     * time and gaps detected mid-fill coalesce into the next pass — the pass
     * cursor always advances forward, so this terminates. A failed fill is
     * logged and left to the next gap or reconnect: never a retry loop. */
    async function fillGap(): Promise<void> {
      if (filling || closed) return;
      if (!lastEvent) {
        // Row 11's truth rule: with no delivered event there is no ledger
        // cursor to fill from (reachable when every frame before the gap
        // failed JSON/schema parse — ids advance, nothing parsed). Paging
        // /api/events without a cursor would read the OLDEST page, not the
        // gap; the snapshot / initial events load is the truth. Skip.
        pendingGap = false;
        return;
      }
      filling = true;
      try {
        while (!closed) {
          pendingGap = false;
          status("resuming");
          const cursor = lastEvent ? `${lastEvent.slot}:${lastEvent.eventId}` : null;
          const res = await rt.gapFill(policy, cursor);
          if (!res.ok) {
            console.warn(`[belay:sse] gap-fill failed (${res.reason}) — live frames continue`);
            break;
          }
          for (const ev of res.data.events) {
            if (closed) break;
            lastEvent = ev;
            onEvent(ev);
          }
          if (!pendingGap) break;
        }
      } finally {
        if (!closed && connectedNow) status("connected");
        filling = false;
      }
    }

    function drop(openedAt?: number, cleanEof = false): void {
      cancelScheduled?.();
      cancelScheduled = null;
      abort = null;
      connectedNow = false;
      if (closed) return;
      const lived = openedAt === undefined ? 0 : rt.now() - openedAt;
      if (scheduledReconnect || (cleanEof && lived >= rt.liveResetMs)) {
        // healthy rotation: the fixed 700 s schedule fired, or the relay's
        // own 700 s soft-close won the race (clean EOF from a lived
        // connection). Resume immediately with the cursor; the ladder stays
        // reset and the offline banner never shows. Genuine resets (throws)
        // and abnormally early clean closes keep the ladder.
        failures = 0;
        void open();
        return;
      }
      if (lived >= rt.liveResetMs) failures = 0;
      failures += 1;
      const delay = Math.min(rt.backoffBaseMs * 2 ** (failures - 1), rt.backoffMaxMs);
      status("offline");
      cancelScheduled = rt.schedule(() => void open(), delay);
    }

    // connect starts the loop immediately: first request carries no
    // Last-Event-ID (page reload resumes from now — the snapshot refetch is
    // the truth)
    void open();

    return {
      close() {
        closed = true;
        scheduledReconnect = false;
        cancelScheduled?.();
        cancelScheduled = null;
        abort?.abort();
        abort = null;
        // §4 row 11: one connection per app — closing it leaves no stream to
        // report, so the shell chip returns to the honest idle.
        reportStreamStatus(null);
      },
      cursor: () => lastId,
    };
  }
  return { connect };
}

function defaultSchedule(fn: () => void, ms: number): () => void {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
}

/** The app-wide client (§4 row 11: one connection on /armed//activity). */
export const sse = createSse();
