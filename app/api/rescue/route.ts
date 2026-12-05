// app/api/rescue/route.ts — POST /api/rescue (SPEC-BE §8): owner-signed close
// ONLY, routed through the guardian; a top-up is never an endpoint (§8.1(i)).
// Thin adapter over services/txapi.ts.
import { createTxApi, prodDeps } from "../../../services/txapi.ts";

const api = createTxApi(prodDeps());

export async function POST(request: Request): Promise<Response> {
  return api.rescue(await request.json().catch(() => null));
}
