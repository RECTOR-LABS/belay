// app/api/reconcile/route.ts — GET (Vercel cron, vercel.json schedule; §9
// row 4): the serverless half of reconcile — diff every policy's ingest
// cursor against chain height and report the policies beyond
// CURSOR_LAG_BOUND_SLOTS. Read-only and idempotent (safe under cron
// at-least-once jitter, 05 §6 [V21]): the signature re-drive half of
// reconcile stays keeper-side on the Daemon (§9 Scheduling), which reacts to
// the same chain truth; this route never mutates.
import { createReconcileApi, prodReconcileDeps } from "../../../services/reconcile.ts";
import { lazy } from "../../../shared/env.ts";

const getApi = lazy(() => createReconcileApi(prodReconcileDeps()));

export async function GET(request: Request): Promise<Response> {
  // Vercel cron auth (§13 posture): when CRON_SECRET is configured, a hit
  // without the matching Bearer token is rejected — the cron triggers an RPC
  // + Neon read per call. Unset secret = local dev, fail-open (the route is
  // read-only).
  const secret = process.env.CRON_SECRET;
  if (secret !== undefined && request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  return getApi().run();
}
