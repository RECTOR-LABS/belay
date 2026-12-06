// app/api/policy/route.ts — POST /api/policy (SPEC-BE §8): owner-signed
// policy transitions (addAgent|revokeAgent|setLimits|setAutoClose|rearm);
// OwnerOnly in-body for non-owners. Thin adapter over services/txapi.ts.
import { createTxApi, prodDeps } from "../../../services/txapi.ts";
import { lazy } from "../../../shared/env.ts";

const getApi = lazy(() => createTxApi(prodDeps()));

export async function POST(request: Request): Promise<Response> {
  return getApi().policy(await request.json().catch(() => null));
}
