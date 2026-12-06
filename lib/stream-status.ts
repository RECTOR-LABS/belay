// lib/stream-status.ts — the §3 status line's stream-health store (SPEC-FE
// §4 row 11 / §5): the SSE client (lib/sse.ts) publishes every status
// transition here, and the shell StatusLine chip subscribes via
// useSyncExternalStore (the same tiny external-store pattern as the rope
// draft). Routes with an open connection show live connected/resuming/
// offline; routes without one — and every server render — hold null, the
// honest idle. The old static "connecting" default fabricated a stream
// state nothing observed; §11 honesty forbids it.
import type { StreamStatus } from "./sse.ts";

export type StreamStatusSnapshot = StreamStatus | null;

let current: StreamStatusSnapshot = null;
const listeners = new Set<() => void>();

/** Publish a transport status transition — or null when the connection
 * closes (honest idle). Called only by the SSE client. */
export function reportStreamStatus(status: StreamStatusSnapshot): void {
  if (current === status) return;
  current = status;
  for (const listener of listeners) listener();
}

export function subscribeStreamStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function streamStatusSnapshot(): StreamStatusSnapshot {
  return current;
}
