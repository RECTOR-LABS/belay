"use client";

// The shell status line's stream chip (SPEC-FE §3/§5): the SSE client
// publishes its health into the shared store (lib/stream-status.ts) and the
// chip subscribes with useSyncExternalStore. Routes with an open connection
// show live connected/resuming/offline; routes without one show the honest
// "idle" — never a fabricated "connecting".
import { useSyncExternalStore } from "react";
import { Radio } from "lucide-react";
import { streamStatusSnapshot, subscribeStreamStatus } from "../../lib/stream-status.ts";

export function StreamChip() {
  // Server snapshot null: the connection is a client-side fact — the SSR
  // markup renders the honest idle until hydration reports the real state.
  const status = useSyncExternalStore(
    subscribeStreamStatus,
    streamStatusSnapshot,
    () => null,
  );
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <Radio aria-hidden className="size-3" />
      Stream {status ?? "idle"}
    </span>
  );
}
