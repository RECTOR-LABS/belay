// app/api/venue-finding/route.ts — GET/POST /api/venue-finding (SPEC-BE §8
// row 13 + §13). GET: the recorded G-7 venue finding, `null` until measured
// — the timed gate session writes it via POST; nothing is fabricated here.
// POST: server-only ingest (the gate session, NOT a §8 frontend endpoint),
// guarded by the VENUE_FINDING_INGEST_TOKEN shared secret — unconfigured
// fails closed, missing/wrong token 401, malformed measurement 400.
import { createVenueFindingApi, prodDeps } from "../../../services/venue-finding.ts";

let api: ReturnType<typeof createVenueFindingApi> | undefined;
const getApi = (): ReturnType<typeof createVenueFindingApi> => (api ??= createVenueFindingApi(prodDeps()));

export async function GET(): Promise<Response> {
  return getApi().get();
}

export async function POST(request: Request): Promise<Response> {
  return getApi().ingest(
    await request.json().catch(() => null),
    request.headers.get("x-belay-ingest-token"),
  );
}
