// app/api/account/route.ts — GET /api/account?authority= (SPEC-BE §8):
// trader-account state by authority for the /connect paste preview and the
// G-5 agreement leg. Thin adapter over services/txapi.ts.
import { createTxApi, prodDeps } from "../../../services/txapi.ts";

let api: ReturnType<typeof createTxApi> | undefined;
const getApi = (): ReturnType<typeof createTxApi> => (api ??= createTxApi(prodDeps()));

export async function GET(request: Request): Promise<Response> {
  const authority = new URL(request.url).searchParams.get("authority") ?? "";
  return getApi().accountGet(authority);
}
