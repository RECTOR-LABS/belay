// app/api/account/build/route.ts — POST /api/account/build (SPEC-BE §8 /
// SPEC-FE §4 row 16): unsigned Phoenix trader-account creation transaction;
// TraderAccountExists in-body when one already exists. Thin adapter.
import { createTxApi, prodDeps } from "../../../../services/txapi.ts";

const api = createTxApi(prodDeps());

export async function POST(request: Request): Promise<Response> {
  return api.accountBuild(await request.json().catch(() => null));
}
