// app/api/delegate/build/route.ts — POST /api/delegate/build (SPEC-BE §8):
// unsigned create_policy_and_delegate / revoke_delegation transaction. Thin
// adapter over services/txapi.ts.
import { createTxApi, prodDeps } from "../../../../services/txapi.ts";

let api: ReturnType<typeof createTxApi> | undefined;
const getApi = (): ReturnType<typeof createTxApi> => (api ??= createTxApi(prodDeps()));

export async function POST(request: Request): Promise<Response> {
  return getApi().delegateBuild(await request.json().catch(() => null));
}
