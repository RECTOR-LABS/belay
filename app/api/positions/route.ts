// app/api/positions/route.ts — GET /api/positions (SPEC-BE §8). Thin Next route adapter
// over services/readmodel.ts: the contract lives in the extracted read
// model (tested fixture-fed in tests/be/06-readmodel.test.ts); this file
// only parses the query string and binds the production deps (Neon
// singleton + DB-backed equity feed).
import { createReadModel, prodDeps } from "../../../services/readmodel.ts";

let readModel: ReturnType<typeof createReadModel> | undefined;
const getReadModel = (): ReturnType<typeof createReadModel> => (readModel ??= createReadModel(prodDeps()));

export async function GET(request: Request): Promise<Response> {
  const policy = new URL(request.url).searchParams.get("policy") ?? "";
  return getReadModel().positions(policy);
}
