// daemon/keeper.ts — the leader-elected keeper jobs (SPEC-BE §3 stage 7,
// §9 Scheduling/Idempotency/Restart):
//   • hourly `snapshot_equity` floor per active policy (§7.2 ceiling: ≤ 1
//     snapshot per policy per hour; the dedupe key (network, policy, slot,
//     writer) no-ops re-runs);
//   • trip_close evaluation on a 2 s cadence (≤ 5 s bound, §9) — fires ONLY
//     while the policy reads armed + auto-close on + a pre-midnight baseline
//     exists (A4) + D = B − E_now ≥ daily_loss_limit_usd, PER OPEN-POSITION
//     market; the episode key holds typed state {state, signature,
//     broadcastAt}, written the moment a broadcast resolves; retry is
//     KEEPER-side (A9/§C — the program retries nothing);
//   • reconcile cron (§3 stage 4): the signature sweep re-drives EVERY swept
//     event through the ingest pipeline — not only known signatures — and
//     the pipeline's ledger dedupe decides written vs idempotent completion;
//     the same pass diffs each policy's ingest cursor against chain height
//     (§9 row 4) and fires onCursorLag past the bound.
//   • heartbeat (§8 health truth): writes the Redis pulse key /api/health
//     reads — a dead daemon's pulse ages out and health reports stale.
//
// Everything schedules through the injected Clock and gates on the injected
// LeaderHandle, so tests drive the whole daemon from a SimClock. Crash
// injection lives INSIDE the job loop (submitted via the injected
// TripCloser): a mid-flight crash is safe because re-evaluation re-checks
// the on-chain condition first (§9 Restart row) and then the episode key
// (typed pending/confirmed record + anti-storm spacing; §9 delivery).
import { VenueReadStale } from "../services/venue/types.ts";
import type {
  AdapterNetwork,
  MarginView,
  SubscriptionPolicy,
  VenueAdapter,
  VenueUpdate,
} from "../services/venue/types.ts";
import type { IngestResult } from "../services/ingest/pipeline.ts";
import type { SnapshotsRepo } from "../db/repos/snapshots.ts";
import type { CursorRepo } from "../db/repos/ledger.ts";
import { cursorDiffForPolicy, type CursorLag } from "../services/reconcile.ts";
import { heartbeatKey, HEARTBEAT_TICK_MS, HEARTBEAT_TTL_S } from "../services/health.ts";
import { decodeGuardianEventLine, guardianEventPayload } from "../services/venue/guardian-events.ts";
import type { Clock } from "./clock.ts";
import type { ControlClient } from "./leader.ts";

export const SNAPSHOT_INTERVAL_MS = 3_600_000; // §7.2 ceiling: ≤ 1 per policy per hour
export const SNAPSHOT_TICK_MS = 5 * 60_000; // retry granularity under the hourly ceiling
export const TRIP_TICK_MS = 2_000; // §9: evaluation cadence ≤ 5 s when armed
export const RECONCILE_TICK_MS = 60_000; // §3 stage 4 cron (at-least-once tolerant)
export const TRIP_EPISODE_TTL_S = 86_400; // long TTL: crash-window coverage, NEVER an episode terminator
export const TRIP_BROADCAST_VALIDITY_MS = 150_000; // blockhash validity window (~2–3 min): a null past it is proof of never-landing
export const TRIP_REBROADCAST_MIN_MS = 30_000; // anti-storm spacing between re-attempts (vs the 2 s evaluation cadence)

/** The policy fields the keeper needs (projected from the §4 policy entity). */
export interface KeeperPolicy {
  policyPda: string;
  ownerWallet: string;
  tripState: string; // armed | reduce_only | killed
  autoCloseEnabled: boolean;
  dailyLossLimitUsd: number; // USD cents (§4 units)
  markets: string[];
}

export interface TripCloseTarget {
  policyPda: string;
  owner: string;
  /** trip_close is PER MARKET (locked shape 1). */
  market: string;
  reason: string;
}

/** One open, closeable position as the venue reports it (truth only, §6). */
export interface CloseablePosition {
  market: string;
  quantity: number;
}

/**
 * Positions seam (locked shape 2): venue-reported truth ONLY. The daemon
 * launcher injects the live source (Task 14); tests inject fixtures. A
 * stale read is flagged per §6 — this seam throws VenueReadStale and the
 * keeper refuses to act on it.
 */
export interface PositionsSource {
  positions(policy: SubscriptionPolicy): Promise<CloseablePosition[]>;
}

export interface TripBroadcast {
  signature: string;
  slot: number;
}

/**
 * Tri-state confirmation (locked shape 3, amended episode model): the seam
 * owns the TxSubmitClient/getSignatureStatuses edge and the blockhash math
 * — the keeper NEVER derives expiry from a raw null.
 *   { landedSlot } → landed; { dropped: true } → provably never landed;
 *   null → still inside the validity window, genuinely ambiguous.
 */
export type TripConfirm = { landedSlot: number } | { dropped: true } | null;

export interface TripCloser {
  /**
   * ONE trip_close attempt per evaluation tick (A9: venue-packet bound +
   * exactly ONE attempt; if this throws, the keeper retries on its NEXT
   * tick — never inside the call). Returns WITHOUT confirming: the
   * broadcast→confirm gap is covered by the episode key.
   */
  broadcastTripClose(target: TripCloseTarget): Promise<TripBroadcast>;
  /** Tri-state confirmation of one broadcast signature (see TripConfirm). */
  confirmTripClose(signature: string, budgetMs?: number): Promise<TripConfirm>;
}

export interface SweepEntry {
  signature: string;
  slot: number;
  /** Decoded Guardian payload ready for the ingest pipeline (§3 stage 4). */
  payload: unknown;
}

export interface SignatureSweep {
  /** getSignaturesForAddress sweep for one policy (§3 stage 4). */
  signatures(policy: SubscriptionPolicy): Promise<SweepEntry[]>;
  /**
   * Current chain height (getSlot) — powers the §9-row-4 cursor-vs-chain
   * diff in the reconcile pass; absent = no chain height available (the
   * diff is skipped, never guessed).
   */
  chainHeight?(): Promise<number>;
}

export interface KeeperDeps {
  adapter: VenueAdapter;
  policies(): Promise<KeeperPolicy[]>;
  snapshots: Pick<SnapshotsRepo, "insert" | "latestPreMidnight">;
  tripCloser: TripCloser;
  /** Open closeable positions (venue truth, §6); the episode terminator. */
  positions: PositionsSource;
  sweep: SignatureSweep;
  ingest: {
    process(
      update: VenueUpdate,
      policyPda: string,
      opts?: { fromReconcile?: boolean },
    ): Promise<IngestResult>;
  };
  /**
   * Cursor reads for the §9-row-4 reconcile diff; absent = the diff is
   * skipped (daemon wiring passes createCursors(db)).
   */
  cursors?: CursorRepo;
  /**
   * Fired when a policy's ingest cursor lags chain height beyond
   * CURSOR_LAG_BOUND_SLOTS in the reconcile pass (§10 cursor-lag alert).
   */
  onCursorLag?: (policyPda: string, lag: CursorLag) => void;
  control: ControlClient;
  leader: { isLeader(): boolean };
  clock: Clock;
  network: string;
  /** Venue subaccount index (§7.0); single delegate per policy in this slice. */
  pdaIndex?: number;
  onError?: (job: string, err: unknown) => void;
}

export interface KeeperHandle {
  /** Stops accepting new tick work, then drains in-flight bodies (§9). */
  stop(): Promise<void>;
}

/** Episode key for one (policy, market) trip_close (§9 delivery: dedupe key). */
export function tripDedupeKey(network: string, policyPda: string, market: string): string {
  return `belay:${network}:trip_close:${policyPda}:${market}`;
}

/** Typed episode state stored under the episode key (amended model). */
export interface EpisodeRecord {
  state: "pending" | "confirmed";
  signature: string;
  broadcastAt: number;
}

function parseEpisode(raw: string): EpisodeRecord | null {
  try {
    const parsed = JSON.parse(raw) as EpisodeRecord;
    if (
      (parsed.state === "pending" || parsed.state === "confirmed") &&
      typeof parsed.signature === "string" &&
      typeof parsed.broadcastAt === "number"
    ) {
      return parsed;
    }
  } catch {
    // fall through: an unreadable record is treated as absent below
  }
  return null;
}

export function subscriptionFor(policy: KeeperPolicy, pdaIndex = 0): SubscriptionPolicy {
  return {
    authority: policy.ownerWallet,
    pdaIndex,
    markets: policy.markets,
    policyPda: policy.policyPda,
  };
}

export function startKeeper(deps: KeeperDeps): KeeperHandle {
  const pdaIndex = deps.pdaIndex ?? 0;
  let stopped = false;
  const cancels = new Set<() => void>();
  const inflight = new Set<Promise<unknown>>();
  const snapshotWrittenAt = new Map<string, number>();

  /**
   * One non-overlapping timer loop: the body settles (including its DB
   * commits) before the next tick is armed, and a body throw surfaces to
   * onError without killing the loop (§10: a daemon job failure is a
   * retried event, never a dead daemon).
   */
  function loop(name: string, firstInMs: number, everyMs: number, body: () => Promise<void>): void {
    const arm = (ms: number) => {
      if (stopped) return;
      const cancelTimer = deps.clock.setTimeout(() => {
        cancels.delete(cancelWrap);
        const run = (async () => {
          try {
            if (!stopped && deps.leader.isLeader()) await body();
          } catch (err) {
            deps.onError?.(name, err);
          }
        })();
        inflight.add(run);
        void run.finally(() => {
          inflight.delete(run);
          arm(everyMs);
        });
        return run; // SimClock.advance awaits this: work lands at tick time
      }, ms);
      const cancelWrap = () => {
        cancels.delete(cancelWrap);
        cancelTimer();
      };
      cancels.add(cancelWrap);
    };
    arm(firstInMs);
  }

  // --- hourly snapshot floor (§3 stage 7, §7.2 ceiling) ---------------------
  async function snapshotBody(): Promise<void> {
    for (const policy of await deps.policies()) {
      const writtenAt = snapshotWrittenAt.get(policy.policyPda);
      if (writtenAt !== undefined && deps.clock.now() - writtenAt < SNAPSHOT_INTERVAL_MS) continue;
      let view: MarginView;
      try {
        view = await deps.adapter.marginView(subscriptionFor(policy, pdaIndex));
      } catch (err) {
        if (err instanceof VenueReadStale) continue; // stale reads act never (§6)
        throw err;
      }
      if (view.freshness === "stale") continue;
      await deps.snapshots.insert({
        policyPda: policy.policyPda,
        equityUsdCents: view.equityUsdCents,
        takenAt: new Date(deps.clock.now()),
        writer: "keeper",
        // Keeper sentinel signature: the hourly row is written off-chain
        // here; the on-chain snapshot_equity tx (gate-runner path) carries
        // the real signature. Consumers key by the §4 dedupe key (network,
        // policy, slot, writer), never by this column.
        signature: `keeper:snapshot_equity:${view.slot}`,
        slot: view.slot,
        network: deps.network,
      });
      snapshotWrittenAt.set(policy.policyPda, deps.clock.now()); // the ceiling gate
    }
  }

  // --- trip_close evaluation (≤ 5 s when armed) -----------------------------
  // Episode model (amended, controller ruling): the episode key holds TYPED
  // state {state, signature, broadcastAt}, written THE MOMENT a broadcast
  // resolves (covers the broadcast→confirm crash window, 24 h TTL). An
  // episode TERMINATES only when the POSITION ceases in PositionsSource —
  // NEVER trip_state (§3.13: trip_close leaves it alone), NEVER armed.
  async function broadcastEpisode(
    policy: KeeperPolicy,
    market: string,
    key: string,
  ): Promise<void> {
    let b: TripBroadcast;
    try {
      b = await deps.tripCloser.broadcastTripClose({
        policyPda: policy.policyPda,
        owner: policy.ownerWallet,
        market,
        reason: "daily_loss_limit",
      });
    } catch (err) {
      // Infra-class failure (or a crash between broadcast-resolve and the
      // record): surface, then the next tick re-evaluates (A9 — ONE attempt
      // per tick, never a retry inside the call).
      deps.onError?.("trip_close", err);
      return;
    }
    // Written the moment the broadcast resolves: after a crash here the key
    // is absent, so the restart broadcasts exactly once more — no storm.
    const record: EpisodeRecord = {
      state: "pending",
      signature: b.signature,
      broadcastAt: deps.clock.now(),
    };
    await deps.control.set(key, JSON.stringify(record), { ttlSeconds: TRIP_EPISODE_TTL_S });
  }

  /** The POSITION ceasing releases the episode key (§3.13, amended model). */
  async function releaseEpisode(key: string): Promise<void> {
    const raw = await deps.control.get(key);
    if (raw !== null) await deps.control.releaseIfOwner(key, raw);
  }

  async function runEpisode(policy: KeeperPolicy, market: string): Promise<void> {
    const key = tripDedupeKey(deps.network, policy.policyPda, market);
    const now = deps.clock.now();
    const record = parseEpisode((await deps.control.get(key)) ?? "");
    if (record === null) {
      await broadcastEpisode(policy, market, key); // key absent → broadcast ONCE, record
      return;
    }
    if (record.state === "pending") {
      const verdict = await deps.tripCloser.confirmTripClose(record.signature);
      if (verdict !== null && "landedSlot" in verdict) {
        // Landed: persist the confirm transition so later ticks don't
        // re-query statuses; broadcastAt keeps the ORIGINAL broadcast time.
        await deps.control.set(
          key,
          JSON.stringify({ ...record, state: "confirmed" } satisfies EpisodeRecord),
          { ttlSeconds: TRIP_EPISODE_TTL_S },
        );
      } else if (verdict === null && now - record.broadcastAt < TRIP_BROADCAST_VALIDITY_MS) {
        return; // inside the validity window: genuinely ambiguous — NEVER re-broadcast on a guess
      }
      // { dropped }, a null PAST the validity window (proof of
      // never-landing), or a landing with the position still open
      // (partial/refused close, §9 keeper-side retry): re-attempt, spaced.
    }
    // Anti-storm: re-broadcasts (confirmed-but-open or dropped) wait out the
    // spacing so a halted market can't produce a tx every 2 s tick.
    if (now - record.broadcastAt < TRIP_REBROADCAST_MIN_MS) return;
    await broadcastEpisode(policy, market, key); // fresh signature OVERWRITES the key
  }

  async function tripBody(): Promise<void> {
    for (const policy of await deps.policies()) {
      // Condition gate per tick, unchanged (§9 Restart: the on-chain
      // condition is re-checked EVERY tick).
      if (policy.tripState !== "armed" || !policy.autoCloseEnabled) continue;
      const baseline = await deps.snapshots.latestPreMidnight(
        policy.policyPda,
        new Date(deps.clock.now()),
        deps.network,
      );
      if (baseline === null) continue; // D is undefined without a pre-midnight baseline (A4)
      let view: MarginView;
      try {
        view = await deps.adapter.marginView(subscriptionFor(policy, pdaIndex));
      } catch (err) {
        if (err instanceof VenueReadStale) continue;
        throw err;
      }
      if (view.freshness === "stale") continue;
      const lossUsdCents = baseline.equityUsdCents - view.equityUsdCents;
      if (lossUsdCents < policy.dailyLossLimitUsd) continue;
      // Work loop iterates OPEN-POSITION markets (venue truth, §6): a stale
      // positions read is a refusal to act — every market of the policy skips.
      let positions: CloseablePosition[];
      try {
        positions = await deps.positions.positions(subscriptionFor(policy, pdaIndex));
      } catch (err) {
        if (err instanceof VenueReadStale) continue;
        throw err;
      }
      const openMarkets = new Set(positions.map((p) => p.market));
      for (const market of policy.markets) {
        const key = tripDedupeKey(deps.network, policy.policyPda, market);
        if (!openMarkets.has(market)) {
          await releaseEpisode(key); // position gone → the episode terminates
          continue;
        }
        await runEpisode(policy, market);
      }
    }
  }

  // --- reconcile cron (§3 stage 4) ------------------------------------------
  async function reconcileBody(): Promise<void> {
    // §9 row 4, cursor half: one chain-height read per pass, diffed against
    // every policy's ingest cursor (services/reconcile.ts). A height read
    // failure throws → onError → the next pass retries (at-least-once).
    const height = deps.sweep.chainHeight ? await deps.sweep.chainHeight() : null;
    for (const policy of await deps.policies()) {
      let entries;
      try {
        entries = await deps.sweep.signatures(subscriptionFor(policy, pdaIndex));
      } catch (err) {
        deps.onError?.("reconcile", err);
        continue; // sweep is at-least-once; the next cron pass retries
      }
      for (const entry of entries) {
        // Re-drive EVERY swept event — not only known signatures (Task 5
        // pointer): the pipeline's ledger dedupe decides written vs
        // idempotent completion, so the gap (absent ledger row) is exactly
        // what this repair re-queues. Replay never sends on-chain actions.
        await deps.ingest.process(
          {
            channel: "guardian_event",
            network: deps.network as AdapterNetwork,
            freshness: "live",
            slot: entry.slot,
            at: new Date(deps.clock.now()).toISOString(),
            payload: entry.payload,
          },
          policy.policyPda,
          { fromReconcile: true }, // chain-truth sweep: the slot guard must not drop gaps (§3 stage 4)
        );
      }
      // §9 row 4, cursor half: flag the missed cursor in the SAME pass that
      // re-drives its events (a stuck cursor with a live chain is the §10
      // cursor-lag alert signature).
      if (height !== null && deps.cursors) {
        const lag = await cursorDiffForPolicy({
          policyPda: policy.policyPda,
          cursors: deps.cursors,
          chainSlot: height,
        });
        if (lag?.beyondBound) deps.onCursorLag?.(lag.policyPda, lag);
      }
    }
  }

  // --- daemon heartbeat (§8 health truth) ------------------------------------
  // The Redis pulse /api/health reads: written every HEARTBEAT_TICK_MS with
  // a HEARTBEAT_TTL_S expiry — a dead daemon's pulse ages out, so health
  // reports stale instead of a fabricated green heartbeat.
  loop("heartbeat", HEARTBEAT_TICK_MS, HEARTBEAT_TICK_MS, async () => {
    await deps.control.set(
      heartbeatKey(deps.network),
      new Date(deps.clock.now()).toISOString(),
      { ttlSeconds: HEARTBEAT_TTL_S },
    );
  });

  loop("snapshot", 0, SNAPSHOT_TICK_MS, snapshotBody);
  loop("trip_close", TRIP_TICK_MS, TRIP_TICK_MS, tripBody);
  loop("reconcile", RECONCILE_TICK_MS, RECONCILE_TICK_MS, reconcileBody);

  return {
    async stop(): Promise<void> {
      stopped = true;
      for (const cancel of [...cancels]) cancel();
      await Promise.allSettled([...inflight]);
    },
  };
}

// --- production sweep client -------------------------------------------------
// getSignaturesForAddress + getTransaction over SOLANA_RPC_ENDPOINT (§9
// fork-RPC targeting: one endpoint for subscriber and keeper). No keys — the
// fork RPC is keyless; Helius mainnet URLs are never stored here.
async function rpcCall<T>(rpcEndpoint: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(rpcEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`RPC ${method} failed: ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`RPC ${method} error: ${body.error.message}`);
  return body.result as T;
}

/**
 * Decodes EVERY Guardian event carried in an RPC transaction's log messages
 * (final-review I-4: the committed program emits MULTIPLE events per tx —
 * order: SnapshotWritten + OrderSettled; kill: PolicyTransition + Tripped —
 * so decoding only the FIRST line structurally dropped the second from the
 * reconcile repair; the ledger permanently lacked that OrderSettled/Tripped
 * row). One payload per decoded `Program data:` line, in log order.
 */
async function guardianPayloadsFromTx(
  rpcEndpoint: string,
  signature: string,
  policyPda: string,
): Promise<unknown[]> {
  const tx = await rpcCall<{
    meta?: { logMessages?: string[] } | null;
    slot?: number;
  } | null>(rpcEndpoint, "getTransaction", [signature, { encoding: "json", commitment: "confirmed" }]);
  const payloads: unknown[] = [];
  for (const line of tx?.meta?.logMessages ?? []) {
    const decoded = decodeGuardianEventLine(line);
    if (decoded !== null) payloads.push(guardianEventPayload(decoded, signature, policyPda));
  }
  return payloads;
}

export function rpcSignatureSweep(rpcEndpoint = process.env.SOLANA_RPC_ENDPOINT): SignatureSweep {
  if (!rpcEndpoint) throw new Error("Missing SOLANA_RPC_ENDPOINT (daemon/keeper.ts)");
  return {
    async signatures(policy) {
      const list = await rpcCall<{ signature?: string; slot?: number }[]>(
        rpcEndpoint,
        "getSignaturesForAddress",
        [policy.policyPda, { limit: 1000 }],
      );
      const out: SweepEntry[] = [];
      for (const row of list) {
        const signature = String(row.signature ?? "");
        const slot = Number(row.slot ?? 0);
        if (!signature || !slot) continue;
        // ONE SWEEP ENTRY PER EVENT (I-4): the pipeline's ledger dedupe
        // decides written vs idempotent duplicate per event, so re-driving
        // every co-tx event repairs a lost second event instead of
        // replaying only the first (idempotent duplicate).
        for (const payload of await guardianPayloadsFromTx(rpcEndpoint, signature, policy.policyPda)) {
          out.push({ signature, slot, payload });
        }
      }
      return out;
    },
    async chainHeight() {
      // §9 row 4 cursor diff: current chain height (getSlot, confirmed).
      return rpcCall<number>(rpcEndpoint, "getSlot", [{ commitment: "confirmed" }]);
    },
  };
}
