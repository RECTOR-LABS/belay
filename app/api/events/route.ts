// app/api/events/route.ts — GET /api/events (SPEC-BE §8). Thin Next route
// adapter over services/readmodel.ts: `cursor` is the slot-ordered keyset
// cursor from nextCursor, `limit` defaults to 50 (clamped 1–200). The
// contract lives in the extracted read model (tested fixture-fed in
// tests/be/06-readmodel.test.ts).
import { createReadModel, prodDeps } from "../../../services/readmodel.ts";

let readModel: ReturnType<typeof createReadModel> | undefined;
const getReadModel = (): ReturnType<typeof createReadModel> => (readModel ??= createReadModel(prodDeps()));

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const policy = params.get("policy") ?? "";
  const limit = Number(params.get("limit") ?? "50");
  return getReadModel().events(policy, params.get("cursor"), Number.isFinite(limit) ? limit : 50);
}
