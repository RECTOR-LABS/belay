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
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { getDb, type Db } from "../db/repos/ledger.ts";
import { venueFindings } from "../db/schema.ts";
import { Schemas, VenueFinding } from "../shared/schemas/api.ts";

const DEFAULT_NETWORK = "mainnet-fork";
// The timed gate session's recorded evidence (§13 G-7), under
// infra/fork/gates/evidence/: read AT REQUEST TIME, never a hand-copied
// summary — the file is the truth, pass:false and the measured failure
// served verbatim (honesty family).
const EVIDENCE_DIR = "../infra/fork/gates/evidence/";

/** The recorded gate evidence file `stem`, or null when unreadable (logged). */
async function recordedGateFinding(stem: string): Promise<unknown | null> {
  try {
    const url = new URL(`${EVIDENCE_DIR}${stem}.json`, import.meta.url);
    return JSON.parse(await readFile(url, "utf8")) as unknown;
  } catch (err) {
    console.error(`venue-finding: gate evidence ${stem}.json unreadable`, err);
    return null;
  }
}

export interface VenueFindingDeps {
  db: Db;
  now(): Date;
  /** Shared secret for the server-only POST; undefined = unconfigured (fail closed). */
  ingestToken?: string;
  /** Row namespace (BELAY_NETWORK); always a §4 network value — never a gate name. */
  network?: string;
  /**
   * Gate-evidence stem (e.g. "g7"): when set, GET serves the recorded
   * evidence file verbatim INSTEAD of the Neon row. Decoupled from the row
   * namespace on purpose: ForkNetwork is a §4 network literal, so a
   * network="fork-day1" row namespace would corrupt every network-scoped
   * query and the ingest ack — the gate arm gets its own knob.
   */
  gateEvidence?: string;
}

export function createVenueFindingApi(deps: VenueFindingDeps) {
  const network = deps.network ?? DEFAULT_NETWORK;
  return {
    /** GET → 200 the recorded finding | null (§8 row 13). */
    async get(): Promise<Response> {
      // Gate-evidence mode: the §13 record IS the recorded gate file —
      // served verbatim, never mapped into a prettier shape.
      if (deps.gateEvidence !== undefined) {
        const finding = await recordedGateFinding(deps.gateEvidence);
        return Response.json(finding, {
          headers: {
            "x-as-of": JSON.stringify({ at: deps.now().toISOString(), network }),
          },
        });
      }
      const rows = await deps.db
        .select()
        .from(venueFindings)
        .where(eq(venueFindings.network, network))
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
            network,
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
        network,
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
        network,
      });
      return Response.json(ack);
    },
  };
}

/** Production binding: Neon via getDb(); token/network/evidence from the environment (names only). */
export function prodDeps(source: Record<string, string | undefined> = process.env): VenueFindingDeps {
  return {
    db: getDb(),
    now: () => new Date(),
    ingestToken: source.VENUE_FINDING_INGEST_TOKEN,
    network: source.BELAY_NETWORK ?? DEFAULT_NETWORK,
    gateEvidence: source.VENUE_FINDING_EVIDENCE,
  };
}
