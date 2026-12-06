// app/api/orders/submit/route.ts — POST /api/orders/submit (SPEC-BE §8):
// Helius submit edge + §8.2 receipt. Thin adapter over services/txapi.ts.
import { createTxApi, prodDeps } from "../../../../services/txapi.ts";
import { lazy } from "../../../../shared/env.ts";

const getApi = lazy(() => createTxApi(prodDeps()));

export async function POST(request: Request): Promise<Response> {
  return getApi().ordersSubmit(await request.json().catch(() => null));
}
