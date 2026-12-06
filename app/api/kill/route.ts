// app/api/kill/route.ts — POST /api/kill (SPEC-BE §8): Owner-only trip kill
// (§3.7 S-2 amendment); OwnerOnly in-body for non-owners. Thin adapter over
// services/txapi.ts.
import { createTxApi, prodDeps } from "../../../services/txapi.ts";
import { lazy } from "../../../shared/env.ts";

const getApi = lazy(() => createTxApi(prodDeps()));

export async function POST(request: Request): Promise<Response> {
  return getApi().kill(await request.json().catch(() => null));
}
