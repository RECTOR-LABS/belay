// app/api/health/route.ts — GET /api/health (SPEC-BE §8 row 11). REAL
// values (Task 12; honesty family): ledger lag from the ledger's received_at,
// daemon heartbeat from the Daemon's Redis pulse (a missing/expired pulse
// reports stale; unconfigured Redis reports absent — never a fabricated
// green heartbeat), cursor lag from the §9-row-4 cursor-vs-chain diff,
// freshness derived from those probes. Probes live in services/health.ts;
// this file is the wiring. Plain Response (not NextResponse): identical in
// route handlers, and the contract tests run under node --test where bare
// specifiers like "next/server" do not resolve.
import { createHealthApi, prodHealthDeps } from "../../../services/health.ts";
import { lazy } from "../../../shared/env.ts";

const getApi = lazy(() => createHealthApi(prodHealthDeps()));

export async function GET(): Promise<Response> {
  return getApi().get();
}
