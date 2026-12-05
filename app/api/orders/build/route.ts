// app/api/orders/build/route.ts — POST /api/orders/build (SPEC-BE §8). Thin
// adapter: parse the body, bind production deps (Helius RPC edge + Upstash
// replay cache); the contract lives in services/txapi.ts.
import { createTxApi, prodDeps } from "../../../../services/txapi.ts";

const api = createTxApi(prodDeps());

export async function POST(request: Request): Promise<Response> {
  return api.ordersBuild(await request.json().catch(() => null));
}
