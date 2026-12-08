// app/api/stream/route.ts — GET /api/stream (SPEC-BE §8 row 11). Thin
// adapter over services/relay.ts: Redis Stream → text/event-stream SSE
// relay (§3 stage 6). `Last-Event-ID` is the Redis stream-ID cursor; no
// header = live-from-now ("$"); every frame is a LedgerEvent payload
// (shared/schemas/events.ts — no JSON envelope). The stream self-closes
// before maxDuration 800 s (§9 maxDuration discipline: clients resubscribe
// with their cursor; gap-fill flows through /api/events's cursor contract).
import { createRelay, prodDeps } from "../../../services/relay.ts";

// Every streaming route sets the 800 s cap (§1; vercel.json pins it too).
export const maxDuration = 800;

let relay: ReturnType<typeof createRelay> | undefined;
const getRelay = (): ReturnType<typeof createRelay> => (relay ??= createRelay(prodDeps()));

export async function GET(request: Request): Promise<Response> {
  const policy = new URL(request.url).searchParams.get("policy") ?? "";
  return getRelay().stream(policy, request.headers.get("last-event-id"), {
    signal: request.signal,
  });
}
