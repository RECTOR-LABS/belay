// daemon/keeper.ts — the leader-elected keeper jobs (SPEC-BE §3 stage 7,
// §9 Scheduling/Idempotency/Restart):
//   • hourly `snapshot_equity` floor per active policy (§7.2 ceiling: ≤ 1
//     snapshot per policy per hour; the dedupe key (network, policy, slot,
//     writer) no-ops re-runs);
//   • trip_close evaluation on a 2 s cadence (≤ 5 s bound, §9) — fires ONLY
//     while the policy reads armed + auto-close on + a pre-midnight baseline
//     exists (A4) + D = B − E_now ≥ daily_loss_limit_usd; the receipt is
//     recorded AS RECEIVED (unknown stays unknown, A8 — the keeper never
//     fabricates) and deduped by the receipt's signature; retry is
//     KEEPER-side (A9/§C — the program retries nothing);
//   • reconcile cron (§3 stage 4): the signature sweep re-drives EVERY swept
//     event through the ingest pipeline — not only known signatures — and
//     the pipeline's ledger dedupe decides written vs idempotent completion.
//
// Everything schedules through the injected Clock and gates on the injected
// LeaderHandle, so tests drive the whole daemon from a SimClock. Crash
// injection lives INSIDE the job loop (submitted via the injected
// TripCloser): a mid-flight crash is safe because re-evaluation re-checks
// the on-chain condition first (§9 Restart row) and then the receipt-
// signature dedupe record (§9 delivery: dedupe key + pending queue).
import { VenueReadStale } from "../services/venue/types.ts";
import type {
  AdapterNetwork,
  MarginView,
  SubscriptionPolicy,
  VenueAdapter,
  VenueUpdate,
} from "../services/venue/types.ts";
import type { IngestResult } from "../services/ingest/pipeline.ts";
import type { Receipt } from "../shared/schemas/api.ts";
import type { SnapshotsRepo } from "../db/repos/snapshots.ts";
import { decodeGuardianEventLine, guardianEventPayload } from "../services/venue/guardian-events.ts";
import type { Clock } from "./clock.ts";
import type { ControlClient } from "./leader.ts";

export const SNAPSHOT_INTERVAL_MS = 3_600_000; // §7.2 ceiling: ≤ 1 per policy per hour
export const SNAPSHOT_TICK_MS = 5 * 60_000; // retry granularity under the hourly ceiling
export const TRIP_TICK_MS = 2_000; // §9: evaluation cadence ≤ 5 s when armed
export const RECONCILE_TICK_MS = 60_000; // §3 stage 4 cron (at-least-once tolerant)
export const TRIP_DEDUPE_TTL_S = 300; // confirmation-lag guard, not an episode terminator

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
  reason: string;
}

export interface TripCloser {
  /**
   * ONE trip_close attempt per evaluation tick (A9: venue-packet bound +
  * exactly ONE attempt; if this throws, the keeper retries on its NEXT
  * tick — never inside the call). The returned receipt keeps its §8.2
  * outcome verbatim; unknown stays unknown until Task 10's S-4 auth.
   */
  tripClose(target: TripCloseTarget): Promise<Receipt>;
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
}

export interface KeeperDeps {
  adapter: VenueAdapter;
  policies(): Promise<KeeperPolicy[]>;
  snapshots: Pick<SnapshotsRepo, "insert" | "latestPreMidnight">;
  tripCloser: TripCloser;
  sweep: SignatureSweep;
  ingest: {
    process(
      update: VenueUpdate,
      policyPda: string,
      opts?: { fromReconcile?: boolean },
    ): Promise<IngestResult>;
  };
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

/** Dedupe key for one trip_close episode (§9 delivery: dedupe key). */
export function tripDedupeKey(network: string, policyPda: string): string {
  return `belay:${network}:trip_close:${policyPda}`;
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
  async function tripBody(): Promise<void> {
    for (const policy of await deps.policies()) {
      // On-chain condition, re-checked EVERY tick (§9 Restart: "a mid-flight
      // trip_close is safe to re-evaluate (on-chain condition re-checked)").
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
      const dedupeKey = tripDedupeKey(deps.network, policy.policyPda);
      if ((await deps.control.get(dedupeKey)) !== null) continue; // receipt signature on record
      try {
        const receipt = await deps.tripCloser.tripClose({
          policyPda: policy.policyPda,
          owner: policy.ownerWallet,
          reason: "daily_loss_limit",
        });
        // Dedupe by the receipt's signature (§9 delivery semantics). The
        // outcome is stored AS RECEIVED — unknown stays unknown (A8); a
        // throw skips the write so the next tick retries keeper-side (A9).
        await deps.control.set(dedupeKey, receipt.signature, { ttlSeconds: TRIP_DEDUPE_TTL_S });
      } catch (err) {
        // Infra-class failure (or an abort between submit and confirmation):
        // surface for observability, then the next tick re-evaluates (A9).
        deps.onError?.("trip_close", err);
      }
    }
  }

  // --- reconcile cron (§3 stage 4) ------------------------------------------
  async function reconcileBody(): Promise<void> {
    for (const policy of await deps.policies()) {
      let entries;
      try {
        entries = await deps.sweep.signatures(subscriptionFor(policy, pdaIndex));
      } catch {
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
    }
  }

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

async function guardianPayloadFromTx(
  rpcEndpoint: string,
  signature: string,
  policyPda: string,
): Promise<unknown | null> {
  const tx = await rpcCall<{
    meta?: { logMessages?: string[] } | null;
    slot?: number;
  } | null>(rpcEndpoint, "getTransaction", [signature, { encoding: "json", commitment: "confirmed" }]);
  for (const line of tx?.meta?.logMessages ?? []) {
    const decoded = decodeGuardianEventLine(line);
    if (decoded !== null) return guardianEventPayload(decoded, signature, policyPda);
  }
  return null;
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
        const payload = await guardianPayloadFromTx(rpcEndpoint, signature, policy.policyPda);
        if (payload !== null) out.push({ signature, slot, payload });
      }
      return out;
    },
  };
}
