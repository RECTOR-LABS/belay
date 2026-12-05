// services/readmodel.ts — the five §8 GET read-model endpoints (SPEC-BE
// §8): state, positions, rope, events, refusals. Reads the LEDGER and the
// refusals/events/policies/snapshots tables — never Redis streams. Every
// body parses against its Task 2 Zod schema before it leaves (Zod at the
// boundary); every response carries `asOf` (§8 preamble); fork data is
// network-scoped (§9). Margin health via §5.2 thresholds; ttl via §5.3
// per-second formula; agreement via §5.1 (T = 10 bp of the venue value);
// baseline freshness per ruling A4 (the 60-minute leg applies only inside
// the first UTC hour — after promotion the pre-midnight baseline serves the
// whole day). Events order by slot, never arrival (Review Focus #4).
import { and, desc, eq, lt } from "drizzle-orm";
import { createLedger, getDb, type Db } from "../db/repos/ledger.ts";
import { createRefusals } from "../db/repos/refusals.ts";
import { policies, snapshots } from "../db/schema.ts";
import { LedgerKind, RefusalReason } from "../shared/schemas/enums.ts";
import { Schemas } from "../shared/schemas/api.ts";
import { classifyAge, VenueReadStale, type VenueFreshness } from "./venue/types.ts";

const DEFAULT_NETWORK = "mainnet-fork";
const AGREEMENT_TOLERANCE_BP = 10; // G-5 tolerance, frozen at §5.1
const FIRST_HOUR_MS = 60 * 60 * 1000; // A4 baseline overnight-guard window
const DAY_SECONDS = 86_400; // §5.3 per-second scaling

type LedgerKindValue = (typeof LedgerKind.options)[number];

/** Venue equity leg (§5.0 `E`), as-of slot + freshness classified at read. */
export interface EquityFeed {
  equityUsdCents: number;
  slot: number;
  at: string;
  freshness: VenueFreshness;
}

/** One venue position row the §5 math renders from (fixture or live feed). */
export interface VenuePosition {
  market: string;
  side: "Long" | "Short";
  size: number;
  entry: number;
  collateral: number;
  liqPriceVenue: number;
  liqPriceModelled: number;
  markPrice: number;
  sigmaDaily: number;
  capability?: "normal" | "reduce_only" | "frozen";
  slot: number;
  at: string;
}

export interface ReadModelDeps {
  db: Db;
  now: () => Date;
  equity(policy: string): Promise<EquityFeed>;
  positions(policy: string): Promise<VenuePosition[]>;
}

export interface ReadModel {
  state(policy: string): Promise<Response>;
  positions(policy: string): Promise<Response>;
  rope(policy: string): Promise<Response>;
  events(policy: string, cursor: string | null, limit: number): Promise<Response>;
  refusals(policy: string): Promise<Response>;
}

const REFUSAL_REASONS = RefusalReason.options as readonly string[];

function badRequest(what: string): Response {
  return Response.json({ error: "bad_request", detail: what }, { status: 400 });
}

function policyNotFound(policy: string): Response {
  return Response.json({ error: "policy_not_found", detail: policy }, { status: 404 });
}

function upstreamStale(err: VenueReadStale): Response {
  // §6 VenueReadStale row: flagged, never fabricated — no invented body.
  return Response.json({ error: "VenueReadStale", detail: err.message }, { status: 503 });
}

/** UTC midnight of `now`'s day — the baseline promotion boundary (A4). */
function utcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** §5.2 margin health from direction-correct distance `d` (+ capability arm). */
function marginHealth(d: number, capability?: VenuePosition["capability"]): "healthy" | "watch" | "danger" | "at_risk" {
  if (capability === "reduce_only" || capability === "frozen") return "at_risk";
  if (d >= 0.25) return "healthy";
  if (d >= 0.10) return "watch";
  if (d >= 0.05) return "danger";
  return "at_risk";
}

export function createReadModel(deps: ReadModelDeps): ReadModel {
  const refusalsRead = createRefusals(deps.db);
  const ledgerRead = createLedger(deps.db);

  /** Policy row for the fork network, or null when absent. */
  async function policyRow(policy: string) {
    const rows = await deps.db
      .select()
      .from(policies)
      .where(and(eq(policies.policyPda, policy), eq(policies.network, DEFAULT_NETWORK)))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * A4 baseline: the newest snapshot taken strictly before today's UTC
   * midnight (a post-midnight snapshot never becomes the baseline). `fresh`
   * applies the 60-minute leg ONLY inside the first UTC hour; after that
   * the promoted baseline serves the whole day.
   */
  async function baseline(policy: string) {
    const now = deps.now();
    const rows = await deps.db
      .select()
      .from(snapshots)
      .where(
        and(
          eq(snapshots.policyPda, policy),
          eq(snapshots.network, DEFAULT_NETWORK),
          lt(snapshots.takenAt, utcMidnight(now)),
        ),
      )
      .orderBy(desc(snapshots.takenAt))
      .limit(1);
    const row = rows[0] ?? null;
    if (!row) {
      return { equityUsd: 0, takenAt: "", ageMinutes: 0, fresh: false, equityUsdCents: null };
    }
    const ageMs = now.getTime() - row.takenAt.getTime();
    const inFirstUtcHour = now.getTime() - utcMidnight(now).getTime() < FIRST_HOUR_MS;
    const fresh = inFirstUtcHour ? ageMs <= FIRST_HOUR_MS : true;
    return {
      equityUsd: row.equityUsdCents / 100,
      takenAt: row.takenAt.toISOString(),
      ageMinutes: Math.floor(ageMs / 60_000),
      fresh,
      equityUsdCents: row.equityUsdCents as number,
    };
  }

  async function ropeBody(policy: string) {
    const row = await policyRow(policy);
    if (!row) return null;
    const equity = await deps.equity(policy);
    const base = await baseline(policy);
    // D = B − E_now (§5.0); negative = profit today, rendered honestly.
    const lostTodayUsd = base.equityUsdCents === null
      ? 0
      : (base.equityUsdCents - equity.equityUsdCents) / 100;
    const body = {
      maxLeverage: row.maxLeverage,
      markets: row.marketsAllowlist,
      dailyLossLimitUsd: row.dailyLossLimitUsd / 100,
      autoCloseEnabled: row.autoCloseEnabled,
      maxSlippageBp: row.maxSlippageBp,
      lostTodayUsd,
      baseline: {
        equityUsd: base.equityUsd,
        takenAt: base.takenAt,
        ageMinutes: base.ageMinutes,
        fresh: base.fresh,
      },
      asOf: { slot: equity.slot, at: equity.at },
    };
    return { body, equity };
  }

  async function positionsBody(policy: string) {
    const rows = await deps.positions(policy);
    const items = rows.map((p) => {
      // §5.2 direction-correct distance to the venue-reported liquidation price.
      const d = Math.abs(p.markPrice - p.liqPriceVenue) / p.markPrice;
      // §5.1 agreement: within T = 10 bp of the venue value.
      const tolerance = (AGREEMENT_TOLERANCE_BP / 10_000) * p.liqPriceVenue;
      const agreement = Math.abs(p.liqPriceModelled - p.liqPriceVenue) <= tolerance ? "agree" : "disagrees";
      // §5.3: σ_per_s = σ_daily / √86 400; drift 0; modelled, never venue.
      const sigmaPerS = p.sigmaDaily / Math.sqrt(DAY_SECONDS);
      return {
        market: p.market,
        side: p.side,
        size: p.size,
        entry: p.entry,
        collateral: p.collateral,
        liqPriceVenue: p.liqPriceVenue,
        liqPriceModelled: p.liqPriceModelled,
        agreement,
        marginHealth: marginHealth(d, p.capability),
        ttl: {
          seconds: Math.round((d * p.markPrice) / sigmaPerS),
          assumptions: `drift 0; σ_daily=${p.sigmaDaily} trailing-24h realized on the venue mark; per-second σ_daily/√${DAY_SECONDS}; modelled, never a venue number`,
        },
        asOf: { slot: p.slot, at: p.at },
      };
    });
    const anyDisagrees = items.some((i) => i.agreement === "disagrees");
    return { items, anyDisagrees };
  }

  return {
    /** GET /api/state → {policy, rope, tripState, freshness, ownerStatusLine}. */
    async state(policy: string) {
      if (!policy) return badRequest("policy query parameter is required");
      try {
        const row = await policyRow(policy);
        if (!row) return policyNotFound(policy);
        const rope = await ropeBody(policy);
        if (!rope) return policyNotFound(policy);
        // The G-5 agreement leg needs the venue position feed. When the feed
        // is unwired (VenueReadStale), agreement is UNKNOWN — not `disagrees`
        // — so state stays up on the DB+equity legs and keeps the equity
        // freshness. A feed present but beyond tolerance is what renders
        // `disagrees` (§7.3 — never a silently wrong number).
        let anyDisagrees = false;
        try {
          anyDisagrees = (await positionsBody(policy)).anyDisagrees;
        } catch (err) {
          if (!(err instanceof VenueReadStale)) throw err;
        }
        const freshness: "live" | "delayed" | "stale" | "disagrees" = anyDisagrees ? "disagrees" : rope.equity.freshness;
        const body = Schemas.state.parse({
          policy: { delegate_state: row.delegateState, trip_state: row.tripState },
          rope: {
            maxLeverage: rope.body.maxLeverage,
            markets: rope.body.markets,
            dailyLossLimitUsd: rope.body.dailyLossLimitUsd,
            autoCloseEnabled: rope.body.autoCloseEnabled,
            maxSlippageBp: rope.body.maxSlippageBp,
            lostTodayUsd: rope.body.lostTodayUsd,
            baseline: rope.body.baseline,
          },
          tripState: row.tripState,
          freshness,
          // Copy rule (§5): "stops adding risk after $X lost today".
          ownerStatusLine: `Stops adding risk after $${rope.body.dailyLossLimitUsd} lost today.`,
          asOf: { slot: rope.equity.slot, at: rope.equity.at },
        });
        // §8 preamble: fork-labelled data carries network.
        return Response.json({ ...body, asOf: { slot: rope.equity.slot, at: rope.equity.at }, network: DEFAULT_NETWORK });
      } catch (err) {
        if (err instanceof VenueReadStale) return upstreamStale(err);
        throw err;
      }
    },

    /** GET /api/positions → [{market, side, size, …, ttl, asOf}]. */
    async positions(policy: string) {
      if (!policy) return badRequest("policy query parameter is required");
      try {
        const row = await policyRow(policy);
        if (!row) return policyNotFound(policy);
        const { items } = await positionsBody(policy);
        const parsed = Schemas.positions.parse(items);
        const asOf = parsed[0]?.asOf ?? { at: deps.now().toISOString() };
        return Response.json([...parsed], { headers: { "x-as-of": JSON.stringify({ ...asOf, network: DEFAULT_NETWORK }) } });
      } catch (err) {
        if (err instanceof VenueReadStale) return upstreamStale(err);
        throw err;
      }
    },

    /** GET /api/rope → the owner-visible budget with baseline freshness. */
    async rope(policy: string) {
      if (!policy) return badRequest("policy query parameter is required");
      try {
        const rope = await ropeBody(policy);
        if (!rope) return policyNotFound(policy);
        const parsed = Schemas.rope.parse(rope.body);
        return Response.json({ ...parsed, asOf: { slot: rope.equity.slot, at: rope.equity.at }, network: DEFAULT_NETWORK });
      } catch (err) {
        if (err instanceof VenueReadStale) return upstreamStale(err);
        throw err;
      }
    },

    /** GET /api/events → {events[], nextCursor}; slot-ordered keyset pages. */
    async events(policy: string, cursor: string | null, limit: number) {
      if (!policy) return badRequest("policy query parameter is required");
      if (cursor !== null) {
        // §8.1 class (i): a malformed cursor is malformed INPUT — 400, never
        // an uncaught 500 from ledger.page. Same `${slot}:${eventId}` shape
        // the keyset page produces (ledger.page throws the same rule; this
        // check only moves it to the boundary).
        const idx = cursor.indexOf(":");
        const slot = idx < 0 ? NaN : Number(cursor.slice(0, idx));
        const eventId = idx < 0 ? "" : cursor.slice(idx + 1);
        if (!Number.isInteger(slot) || !eventId) return badRequest("malformed cursor");
      }
      const clamped = Math.min(Math.max(Math.floor(limit) || 50, 1), 200);
      const page = await ledgerRead.page(policy, cursor, clamped, DEFAULT_NETWORK);
      // Kinds are the closed LedgerKind union (Task 5 ingest only writes
      // those); anything outside is never coerced — it is not rendered.
      const typed = page.events.filter((e): e is typeof e & { kind: LedgerKindValue } =>
        (LedgerKind.options as readonly string[]).includes(e.kind),
      );
      const parsed = Schemas.events.parse({
        events: typed.map((e) => ({
          eventId: e.eventId,
          slot: e.slot,
          kind: e.kind,
          payload: e.payload,
          digestSha256: e.digestSha256,
          receivedAt: e.receivedAt,
        })),
        nextCursor: page.nextCursor,
      });
      const lastSlot = typed.length > 0 ? typed[typed.length - 1].slot : undefined;
      return Response.json({ ...parsed, asOf: { slot: lastSlot, at: deps.now().toISOString() }, network: DEFAULT_NETWORK });
    },

    /** GET /api/refusals → [{reason, details, slot, agentKey, at}], network-scoped. */
    async refusals(policy: string) {
      if (!policy) return badRequest("policy query parameter is required");
      const rows = await refusalsRead.listByPolicy(policy, DEFAULT_NETWORK);
      const parsed = Schemas.refusals.parse(
        rows
          .filter((r) => REFUSAL_REASONS.includes(r.reason))
          .map((r) => ({ reason: r.reason, details: r.details, slot: r.slot, agentKey: r.agentKey, at: r.at })),
      );
      const lastSlot = rows.length > 0 ? rows[rows.length - 1].slot : undefined;
      return Response.json([...parsed], { headers: { "x-as-of": JSON.stringify({ slot: lastSlot, at: deps.now().toISOString(), network: DEFAULT_NETWORK }) } });
    },
  };
}

/**
 * Production deps: DB-backed equity (newest snapshot — the keeper's hourly
 * floor plus per-order program snapshots), classified by age. The venue
 * position feed lands with the daemon traderState relay plane; until then a
 * read throws VenueReadStale — flagged, never fabricated (§6).
 */
export function prodDeps(): ReadModelDeps {
  const db = getDb();
  return {
    db,
    now: () => new Date(),
    async equity(policy: string): Promise<EquityFeed> {
      const rows = await db
        .select()
        .from(snapshots)
        .where(and(eq(snapshots.policyPda, policy), eq(snapshots.network, DEFAULT_NETWORK)))
        .orderBy(desc(snapshots.slot), desc(snapshots.takenAt))
        .limit(1);
      const row = rows[0];
      if (!row) throw new VenueReadStale(`no equity snapshot for policy ${policy}`);
      const now = Date.now();
      return {
        equityUsdCents: row.equityUsdCents,
        slot: row.slot,
        at: row.takenAt.toISOString(),
        freshness: classifyAge(now - row.takenAt.getTime()),
      };
    },
    async positions(): Promise<VenuePosition[]> {
      throw new VenueReadStale("venue position feed lands with the daemon traderState relay plane");
    },
  };
}
