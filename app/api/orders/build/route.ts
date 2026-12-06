// app/api/orders/build/route.ts — POST /api/orders/build (SPEC-BE §8). Thin
// adapter: parse the body, bind production deps (Helius RPC edge + Upstash
// replay cache); the contract lives in services/txapi.ts.
import { createTxApi, prodDeps } from "../../../../services/txapi.ts";
import { lazy } from "../../../../shared/env.ts";

const getApi = lazy(() => createTxApi(prodDeps()));

export async function POST(request: Request): Promise<Response> {
  return getApi().ordersBuild(await request.json().catch(() => null));
}
