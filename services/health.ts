// services/health.ts — GET /api/health (SPEC-BE §8 row 11): REAL values,
// never the Task-6 stub "unknown" (Task 12; honesty family). Probes:
//   • ledgerLag — now − max(ledger_events.received_at) for the network;
//     "unknown:no-events" when the ledger has no rows yet.
//   • daemonHeartbeat — age of the Daemon's Redis pulse key
//     (daemon/keeper.ts writes it every HEARTBEAT_TICK_MS with a
//     HEARTBEAT_TTL_S expiry). Unconfigured Redis reports
//     "absent:no-redis"; an absent/expired key reports "stale:no-pulse";
//     an over-age key reports "stale:age-…" — a missing heartbeat is
//     NEVER reported green.
//   • cursorLag — chain height − ingest cursor slot (§9 row 4 diff);
//     "unknown:no-chain" with no RPC, "unknown:no-cursor" before a
//     policy's first event (live-from-now semantics).
//   • freshness — §4 enum derived from the probes: the heartbeat governs
//     ("stale" unless live), then ledger lag and cursor lag beyond their
//     bounds report "delayed". `disagrees` is the G-5 divergence verdict
//     and is never emitted by this probe (no divergence source here).
// Plain Response (not NextResponse): the route stays runnable under
// node --test, where bare "next/server" does not resolve.
import { and, eq, like, sql } from "drizzle-orm";

import { cursors as cursorsTable, events as eventsTable } from "../db/schema.ts";
import { getDb, type Db } from "../db/repos/ledger.ts";
import { Schemas } from "../shared/schemas/api.ts";
import { upstashControlClient } from "../daemon/leader.ts";
import { CURSOR_LAG_BOUND_SLOTS, chainSlotProbe } from "./reconcile.ts";
import type { VenueFreshness } from "./venue/types.ts";

export const LEDGER_LAG_BOUND_MS = 10_000; // §6/§7.2 live window
export const HEARTBEAT_TICK_MS = 10_000; // pulse write cadence (daemon/keeper.ts)
export const HEARTBEAT_TTL_S = 30; // pulse expiry: 3 missed ticks = stale

/** The Daemon's Redis pulse key (written by the keeper heartbeat job). */
export function heartbeatKey(network: string): string {
  return `belay:${network}:daemon:heartbeat`;
}

/** The pulse read seam: the daemon leader.ts ControlClient satisfies it. */
export interface PulseStore {
  get(key: string): Promise<string | null>;
}

export interface HealthReport {
  ledgerLag: string;
  daemonHeartbeat: string;
  cursorLag: string;
  freshness: VenueFreshness;
}

export interface HealthDeps {
  /** Ledger/cursor accessor (prod: getDb() memoized lazily — no env at import). */
  db(): Db;
  /** Redis pulse reader; null = Redis unconfigured (absence reported). */
  pulse: PulseStore | null;
  network: string;
  /** Current chain slot; null = no RPC / probe failure (honest unknown). */
  chainSlot?: () => Promise<number | null>;
  now(): number;
  ledgerLagBoundMs?: number;
}

export function createHealthApi(deps: HealthDeps) {
  const ledgerBound = deps.ledgerLagBoundMs ?? LEDGER_LAG_BOUND_MS;
  const heartbeatTtlMs = HEARTBEAT_TTL_S * 1000;

  async function ledgerProbe(): Promise<{ value: string; lagMs: number | null }> {
    try {
      const rows = await deps
        .db()
        .select({ latest: sql<Date | null>`max(${eventsTable.receivedAt})` })
        .from(eventsTable)
        .where(eq(eventsTable.network, deps.network));
      const latest = rows[0]?.latest ?? null;
      if (latest === null) return { value: "unknown:no-events", lagMs: null };
      const at = latest instanceof Date ? latest.getTime() : Date.parse(latest);
      const lagMs = Math.max(0, deps.now() - at);
      return { value: `${lagMs}ms`, lagMs };
    } catch (err) {
      // The health endpoint must degrade honestly, never 500: an unreachable
      // ledger reports the reason (logged), never a guessed lag.
      console.error("health: ledger probe failed", err);
      return { value: "unknown:db-unreachable", lagMs: null };
    }
  }

  async function heartbeatProbe(): Promise<{ value: string; live: boolean }> {
    if (!deps.pulse) return { value: "absent:no-redis", live: false };
    const raw = await deps.pulse.get(heartbeatKey(deps.network));
    if (raw === null) return { value: "stale:no-pulse", live: false };
    const at = Date.parse(raw);
    if (Number.isNaN(at)) return { value: "stale:unreadable-pulse", live: false };
    const ageMs = deps.now() - at;
    return ageMs <= heartbeatTtlMs
      ? { value: "live", live: true }
      : { value: `stale:age-${ageMs}ms`, live: false };
  }

  async function cursorProbe(): Promise<{ value: string; lagSlots: number | null }> {
    const height = deps.chainSlot ? await deps.chainSlot() : null;
    if (height === null) return { value: "unknown:no-chain", lagSlots: null };
    try {
      // min over the INGEST cursors that exist (stream "ingest:<pda>"): the
      // STUCK policy is the truth — max would mask one frozen cursor behind
      // fresh ones (honesty family: never greener than reality). The
      // subscriber's resume rows (stream "belay:<network>:subscribe:<pda>",
      // entity "venue") live in the same table but are a different
      // population — excluded so this stays the §9-row-4 ingest diff
      // services/reconcile.ts measures; a subscribed-but-quiet policy's
      // frozen resume row must not read falsely "delayed".
      const rows = await deps
        .db()
        .select({ earliest: sql<number | null>`min(${cursorsTable.lastSlot})` })
        .from(cursorsTable)
        .where(and(eq(cursorsTable.network, deps.network), like(cursorsTable.stream, "ingest:%")));
      const latest = rows[0]?.earliest ?? null;
      if (latest === null) return { value: "unknown:no-cursor", lagSlots: null };
      const lagSlots = Math.max(0, height - latest);
      return { value: `${lagSlots} slots`, lagSlots };
    } catch (err) {
      console.error("health: cursor probe failed", err);
      return { value: "unknown:db-unreachable", lagSlots: null };
    }
  }

  return {
    /** GET /api/health → 200 {ledgerLag, daemonHeartbeat, cursorLag, freshness}. */
    async get(): Promise<Response> {
      const [ledger, heartbeat, cursor] = await Promise.all([ledgerProbe(), heartbeatProbe(), cursorProbe()]);
      // freshness: heartbeat governs — without a live daemon the numbers are
      // stale no matter how fresh the ledger looks; otherwise any probe
      // beyond its bound reports delayed.
      let freshness: VenueFreshness = "live";
      if (!heartbeat.live) freshness = "stale";
      else if (ledger.lagMs === null || ledger.lagMs > ledgerBound) freshness = "delayed";
      else if (cursor.lagSlots !== null && cursor.lagSlots > CURSOR_LAG_BOUND_SLOTS) freshness = "delayed";
      const body = {
        ledgerLag: ledger.value,
        daemonHeartbeat: heartbeat.value,
        cursorLag: cursor.value,
        freshness,
      };
      return Response.json(Schemas.health.parse(body));
    },
  };
}

/** Production binding: Neon via getDb() (lazy — env read at request time); Redis/RPC only when configured. */
export function prodHealthDeps(source: Record<string, string | undefined> = process.env): HealthDeps {
  let cell: { db: Db } | undefined;
  const redisUrl = source.UPSTASH_REDIS_REST_URL;
  const redisToken = source.UPSTASH_REDIS_REST_TOKEN;
  const rpc = source.SOLANA_RPC_ENDPOINT;
  return {
    db: () => (cell ??= { db: getDb() }).db,
    pulse: redisUrl && redisToken ? upstashControlClient(redisUrl, redisToken) : null,
    network: source.BELAY_NETWORK ?? "mainnet-fork",
    chainSlot: rpc ? chainSlotProbe(rpc) : undefined,
    now: () => Date.now(),
  };
}
