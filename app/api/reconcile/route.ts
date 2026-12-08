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

export async function GET(): Promise<Response> {
  return getApi().run();
}
