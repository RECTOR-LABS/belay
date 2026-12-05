// services/venue-finding.ts — GET/POST /api/venue-finding (SPEC-BE §8 row
// 13, §13): the recorded G-7 venue-side stale-oracle finding. GET returns
// the finding or `null` until measured — never a placeholder value (the G-7
// row is [UNVERIFIED] until the timed gate session measures the fork; the
// GET stays pinned null here). POST is the SERVER-ONLY ingest of the gate
// measurement — NOT a §8 frontend endpoint (the frontend never calls an
// endpoint §8 does not define). Protection (§13 input security, server-only
// ingest): shared secret via the `x-belay-ingest-token` header checked
// against VENUE_FINDING_INGEST_TOKEN (name only; production reads the env);
// unconfigured secret → fail closed 503; missing/wrong token → 401; the
// measurement itself Zod-validates at the boundary (§8.1 class (i) on
// malformed input). The finding is DURABLE in Neon (§9: the only durable
// store) — `venue_findings`, singleton per network; re-ingested gate
// evidence updates the record (latest measurement wins).
import { eq } from "drizzle-orm";
import { getDb, type Db } from "../db/repos/ledger.ts";
import { venueFindings } from "../db/schema.ts";
import { Schemas, VenueFinding } from "../shared/schemas/api.ts";

const DEFAULT_NETWORK = "mainnet-fork";

export interface VenueFindingDeps {
  db: Db;
  now(): Date;
  /** Shared secret for the server-only POST; undefined = unconfigured (fail closed). */
  ingestToken?: string;
}

export function createVenueFindingApi(deps: VenueFindingDeps) {
  return {
    /** GET → 200 the recorded finding | null (§8 row 13). */
    async get(): Promise<Response> {
      const rows = await deps.db
        .select()
        .from(venueFindings)
        .where(eq(venueFindings.network, DEFAULT_NETWORK))
        .limit(1);
      const row = rows[0] ?? null;
      const finding = row
        ? Schemas.venueFinding.parse({
            oracleAgeSlots: row.oracleAgeSlots,
            venueAcceptedRiskIncrease: row.venueAcceptedRiskIncrease,
            venueAcceptedReduceOnly: row.venueAcceptedReduceOnly,
            signature: row.signature,
            slot: row.slot,
            measuredAt: row.measuredAt.toISOString(),
          })
        : null;
      // Non-object body (finding | null): as-of + network ride the x-as-of
      // header, the repo's convention for array/union bodies (§8 preamble).
      return Response.json(finding, {
        headers: {
          "x-as-of": JSON.stringify({
            ...(row ? { slot: row.slot } : {}),
            at: deps.now().toISOString(),
            network: DEFAULT_NETWORK,
          }),
        },
      });
    },

    /** POST ingest — server-only gate evidence (§13 shared-secret guard). */
    async ingest(body: unknown, token: string | null): Promise<Response> {
      // Falsy check (I1): an EMPTY configured token is unconfigured — the env
      // invites `VENUE_FINDING_INGEST_TOKEN=`, and "" would otherwise match an
      // empty header and fail the guard OPEN. Same convention as
      // pipeline.ts's `if (!url || !token)`. Fail closed: without a configured
      // secret the endpoint accepts nothing.
      if (!deps.ingestToken) {
        return Response.json(
          { error: "ingest_unconfigured", detail: "VENUE_FINDING_INGEST_TOKEN is not set" },
          { status: 503 },
        );
      }
      if (token !== deps.ingestToken) {
        return Response.json(
          { error: "unauthorized", detail: "venue-finding ingest is server-only" },
          { status: 401 },
        );
      }
      const parsed = VenueFinding.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { error: "bad_request", detail: "malformed venue finding" },
          { status: 400 },
        );
      }
      const f = parsed.data;
      const values = {
        network: DEFAULT_NETWORK,
        oracleAgeSlots: f.oracleAgeSlots,
        venueAcceptedRiskIncrease: f.venueAcceptedRiskIncrease,
        venueAcceptedReduceOnly: f.venueAcceptedReduceOnly,
        signature: f.signature,
        slot: f.slot,
        measuredAt: new Date(f.measuredAt),
      };
      await deps.db
        .insert(venueFindings)
        .values(values)
        .onConflictDoUpdate({
          target: venueFindings.network,
          set: { ...values, updatedAt: deps.now() },
        });
      const ack = Schemas.venueFindingIngest.parse({
        stored: true,
        finding: f,
        asOf: { at: deps.now().toISOString() },
        network: DEFAULT_NETWORK,
      });
      return Response.json(ack);
    },
  };
}

/** Production binding: Neon via getDb(); token from the environment (name only). */
export function prodDeps(): VenueFindingDeps {
  return {
    db: getDb(),
    now: () => new Date(),
    ingestToken: process.env.VENUE_FINDING_INGEST_TOKEN,
  };
}
