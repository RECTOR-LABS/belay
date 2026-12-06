// daemon/subscriber.ts — stage-1 venue subscription (SPEC-BE §7.0, §9
// Restart): consume the VenueAdapter's typed update stream (mode-agnostic —
// §C: consumers never see the venue mode) and drive each frame through Task
// 5's ingest pipeline. Responsibilities:
//   • cursor resume — the (network-scoped) Redis cursor carries the last
//     slot + sequenceNumber; on restart, frames at or below it are skipped
//     BEFORE ingest, so an at-least-once venue replay never re-fans-out;
//   • ack after DB commit — the cursor advance happens only after
//     ingest.process resolves (which resolves after the ledger commit);
//   • sequence-gap detection — a traderState delta burst with a gap forces
//     an immediate REST resync (§7.0) and the gapped delta is superseded;
//   • connection ladder — immediate reconnect, then exponential backoff
//     capped at 30 s (§7.0); the adapter owns paging/freshness state;
//   • leadership — the tracked-account set is re-read on config ticks
//     (§7.0) and consumption starts only while this instance leads; a
//     leadership loss mid-stream keeps consuming (pipeline ledger dedupe
//     makes concurrent frames safe) rather than dropping a fetched frame.
import type { IngestResult } from "../services/ingest/pipeline.ts";
import type { CursorRepo } from "../db/repos/ledger.ts";
import type { SubscriptionPolicy, VenueAdapter, VenueUpdate } from "../services/venue/types.ts";
import type { Clock } from "./clock.ts";
import { ACQUIRE_EVERY_MS } from "./leader.ts";

export interface TrackedPolicy {
  policyPda: string;
  authority: string;
  pdaIndex: number;
  markets: string[];
}

export interface SubscriberDeps {
  adapter: VenueAdapter;
  policies(): Promise<TrackedPolicy[]>;
  ingest: { process(update: VenueUpdate, policyPda: string): Promise<IngestResult> };
  cursors: CursorRepo;
  leader: { isLeader(): boolean };
  clock: Clock;
  network: string;
  /** Supervisor tick: leadership re-gate + tracked-set re-read (§7.0). */
  resumeEveryMs?: number;
  /** §7.0 ladder cap. */
  backoffCapMs?: number;
  onError?: (err: unknown) => void;
}

export interface SubscriberHandle {
  /** Stops accepting frames, releases waits, drains in-flight frames (§9). */
  stop(): Promise<void>;
}

export const SUBSCRIBE_ENTITY = "venue";

/** Network-scoped resume cursor per tracked account (§9 fork-RPC targeting). */
export function subscriberCursorStream(network: string, policyPda: string): string {
  return `belay:${network}:subscribe:${policyPda}`;
}

export function startSubscriber(deps: SubscriberDeps): SubscriberHandle {
  const resumeEveryMs = deps.resumeEveryMs ?? ACQUIRE_EVERY_MS;
  const backoffCapMs = deps.backoffCapMs ?? 30_000;
  let stopped = false;
  const cancels = new Set<() => void>();
  const inflight = new Set<Promise<unknown>>();
  const desired = new Set<string>();

  /** Clock-based wait that stop() can release immediately. */
  function pause(ms: number): Promise<void> {
    const gate = Promise.withResolvers<void>();
    const cancelTimer = deps.clock.setTimeout(() => {
      cancels.delete(cancelWrap);
      gate.resolve();
    }, ms);
    const cancelWrap = () => {
      cancels.delete(cancelWrap);
      cancelTimer();
      gate.resolve();
    };
    cancels.add(cancelWrap);
    return gate.promise;
  }

  async function runPolicy(policy: TrackedPolicy): Promise<void> {
    const cursorStream = subscriberCursorStream(deps.network, policy.policyPda);
    const sub: SubscriptionPolicy = {
      authority: policy.authority,
      pdaIndex: policy.pdaIndex,
      markets: policy.markets,
      policyPda: policy.policyPda,
    };
    // §9 Restart: the resume point comes from the cursor store (last slot +
    // sequenceNumber); a fresh instance skips everything at or below it.
    const current = await deps.cursors.get(cursorStream, SUBSCRIBE_ENTITY);
    let lastSlot = current?.lastSlot ?? -1;
    let lastSeq = current?.lastSeq ?? -1;
    const lastSeqByChannel = new Map<string, number>();
    let reconnectIn = 0; // §7.0: immediate reconnect, then exponential, cap 30 s
    while (!stopped) {
      if (!deps.leader.isLeader() || !desired.has(policy.policyPda)) {
        await pause(resumeEveryMs);
        continue;
      }
      try {
        for await (const update of deps.adapter.subscribe(sub)) {
          if (stopped || !desired.has(policy.policyPda)) break;
          const seq = update.sequenceNumber;
          if (update.slot !== undefined) {
            const behind =
              update.slot < lastSlot ||
              (update.slot === lastSlot && seq !== undefined && seq <= lastSeq);
            if (behind) continue; // cursor resume: replayed frame, already committed
          }
          if (update.channel === "traderState" && seq !== undefined) {
            const previous = lastSeqByChannel.get("traderState");
            if (previous !== undefined && seq > previous + 1) {
              // §7.0: sequence gap → immediate resync before further
              // fan-out; the gapped delta is superseded by the resync state.
              await deps.adapter.resync(sub);
              lastSeqByChannel.delete("traderState");
              continue;
            }
            lastSeqByChannel.set("traderState", seq);
          }
          await deps.ingest.process(update, policy.policyPda); // resolves after commit
          // Ack AFTER commit (§9): the cursor advance is the ack.
          if (update.slot !== undefined) {
            const seqForCursor = seq ?? 0;
            await deps.cursors.setIfGreater(cursorStream, SUBSCRIBE_ENTITY, update.slot, seqForCursor);
            if (update.slot > lastSlot) lastSlot = update.slot;
            if (seqForCursor > lastSeq) lastSeq = seqForCursor;
          }
        }
        reconnectIn = 0; // clean close → immediate reconnect on the retry pass
      } catch (err) {
        deps.onError?.(err);
      }
      if (stopped) return;
      if (reconnectIn > 0) await pause(reconnectIn);
      reconnectIn = reconnectIn === 0 ? 1_000 : Math.min(backoffCapMs, reconnectIn * 2);
    }
  }

  const running = new Map<string, Promise<void>>();

  async function supervise(): Promise<void> {
    while (!stopped) {
      if (deps.leader.isLeader()) {
        let tasks: TrackedPolicy[] = [];
        try {
          tasks = await deps.policies();
        } catch (err) {
          deps.onError?.(err);
        }
        desired.clear();
        for (const task of tasks) {
          desired.add(task.policyPda);
          if (!running.has(task.policyPda)) {
            const run = runPolicy(task).finally(() => running.delete(task.policyPda));
            running.set(task.policyPda, run);
            inflight.add(run);
            void run.finally(() => inflight.delete(run));
          }
        }
      }
      await pause(resumeEveryMs); // also the SIGHUP-equivalent re-read tick
    }
  }

  const supervisor = supervise();
  inflight.add(supervisor);
  void supervisor.finally(() => inflight.delete(supervisor));

  return {
    async stop(): Promise<void> {
      stopped = true;
      for (const cancel of [...cancels]) cancel();
      await Promise.allSettled([...inflight]);
    },
  };
}
