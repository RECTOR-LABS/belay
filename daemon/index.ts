// daemon/index.ts — the Daemon entry (SPEC-BE §3 stages 1/4/7, §9): wires
// the leader-elected keeper jobs, the venue subscriber and the fork-only
// Pyth-pusher seam over ONE runtime environment read (env at RUNTIME — the
// Docker image bakes no secrets, §9 Durability/§13).
//
// Composition: infra (Neon, Upstash, fork RPC) derives from env; the VENUE
// transports (VenueAdapter + TripCloser) are injected by the fork runtime
// launcher — the control.sh lane already owns live fork wiring (controller
// wall; Task 14 gate-runner lane). A bare `node daemon/index.ts` exits
// non-zero NAMING that requirement instead of guessing at a chain.
//
// Shutdown: SIGTERM/SIGINT → stop accepting (leader lease released first),
// drain in-flight job bodies with a 30 s grace (§9) — every job body is
// built to resolve only after its DB commit, so the ack-after-commit
// contract holds for everything that settles inside the grace.
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";

import { env } from "../shared/env.ts";
import { policies as policiesTable } from "../db/schema.ts";
import { createCursors, createLedger, getDb, type Db } from "../db/repos/ledger.ts";
import { createSnapshots } from "../db/repos/snapshots.ts";
import { createIngest, upstashStreamClient } from "../services/ingest/pipeline.ts";
import { createVenueAdapter } from "../services/venue/index.ts";
import type { VenueAdapter } from "../services/venue/types.ts";
import { startKeeper, rpcSignatureSweep, type KeeperPolicy, type TripCloser, type PositionsSource, type SignatureSweep } from "./keeper.ts";
import { startSubscriber, type TrackedPolicy } from "./subscriber.ts";
import { createPythPusher } from "./pyth-pusher.ts";
import { runLeaderElection, upstashControlClient, type ControlClient, type LeaderHandle } from "./leader.ts";
import { systemClock, type Clock } from "./clock.ts";

export const SHUTDOWN_GRACE_MS = 30_000; // §9 SIGTERM 30 s grace

export interface DaemonConfig {
  /** Row/lease namespace — default the labelled fork (repo DEFAULT_NETWORK). */
  network: string;
  databaseUrl: string;
  redisUrl: string;
  redisToken: string;
  rpcEndpoint: string;
  /** FORK_RPC_URL — the Pyth pusher reads ONLY this, fork-only (Task 14 pointer). */
  forkRpcUrl: string | null;
  identity?: string;
}

/** Fail-fast env read at RUNTIME (§1 provider contract; no default URLs/keys). */
export function daemonConfigFromEnv(source: Record<string, string | undefined> = process.env): DaemonConfig {
  const base = env(source); // throws naming any missing required var
  return {
    network: source.BELAY_NETWORK ?? "mainnet-fork",
    databaseUrl: base.DATABASE_URL,
    redisUrl: base.UPSTASH_REDIS_REST_URL,
    redisToken: base.UPSTASH_REDIS_REST_TOKEN,
    rpcEndpoint: base.SOLANA_RPC_ENDPOINT,
    forkRpcUrl: source.FORK_RPC_URL ?? null,
  };
}

export interface PusherJob {
  start(): void;
  stop(): Promise<void>;
}

/**
 * Task 10 mounts the real fork Pyth pusher here. Control of the RUNNING
 * pusher (stop/resume) stays with control.sh via Redis control state — this
 * seam is the daemon-side integration point only (controller ruling).
 */
export type PusherFactory = (deps: {
  control: ControlClient;
  clock: Clock;
  rpcUrl: string;
  network: string;
}) => PusherJob;

export interface DaemonTransports {
  /** Venue read/subscribe surface (mode-agnostic — §C). */
  adapter: VenueAdapter;
  /** The trip_close submit edge (broadcast + tri-state confirm; keeper-side retry, A9/§C). */
  tripCloser: TripCloser;
  /** Open closeable positions (venue truth, §6); Task 14 wires the live source. */
  positions: PositionsSource;
  /** §3 stage-4 sweep; defaults to the env-configured RPC sweep. */
  sweep?: SignatureSweep;
  /** Fork Pyth pusher factory (Task 10); omitted = no pusher mounts. */
  pusherFactory?: PusherFactory;
}

export interface DaemonHandle {
  leader: LeaderHandle;
  keeper: ReturnType<typeof startKeeper>;
  subscriber: ReturnType<typeof startSubscriber>;
  pusher: PusherJob | null;
  /**
   * Stop accepting, drain in-flight within `graceMs`, release the lease.
   * Resolves true when everything settled inside the grace.
   */
  stop(graceMs?: number): Promise<boolean>;
}

/**
 * Test/hermetic overrides for createDaemon: the production defaults are the
 * wall clock, the Upstash control plane and a console error channel.
 */
export interface DaemonOptions {
  clock?: Clock;
  control?: ControlClient;
  /** Job-failure sink for keeper/subscriber/election — never null in prod. */
  onJobError?: (job: string, err: unknown) => void;
}

function loadPolicies(db: Db, network: string): Promise<KeeperPolicy[]> {
  return (async () => {
    const rows = await db.select().from(policiesTable).where(eq(policiesTable.network, network));
    return rows.map((row) => ({
      policyPda: row.policyPda,
      ownerWallet: row.ownerWallet,
      tripState: row.tripState,
      autoCloseEnabled: row.autoCloseEnabled,
      dailyLossLimitUsd: row.dailyLossLimitUsd,
      markets: row.marketsAllowlist,
    }));
  })();
}

function trackedPolicies(db: Db, network: string): Promise<TrackedPolicy[]> {
  return (async () => {
    const rows = await db.select().from(policiesTable).where(eq(policiesTable.network, network));
    return rows.map((row) => ({
      policyPda: row.policyPda,
      authority: row.ownerWallet,
      // §7.0 per (authority, pda_index): one delegated policy per owner in
      // this slice, so the venue subaccount index is 0.
      pdaIndex: 0,
      markets: row.marketsAllowlist,
    }));
  })();
}

export function createDaemon(cfg: DaemonConfig, transports: DaemonTransports, opts: DaemonOptions = {}): DaemonHandle {
  const clock = opts.clock ?? systemClock;
  const reportJobError =
    opts.onJobError ??
    ((job: string, err: unknown) => {
      console.error(`belay-daemon[${cfg.network}]: ${job} failed`, err);
    });
  const db = getDb(); // binds DATABASE_URL at runtime — never baked (§13)
  const control = opts.control ?? upstashControlClient(cfg.redisUrl, cfg.redisToken);
  const ingest = createIngest({
    db,
    ledger: createLedger(db),
    stream: upstashStreamClient(cfg.redisUrl, cfg.redisToken),
  });
  const leader = runLeaderElection({
    control,
    key: `belay:${cfg.network}:daemon:leader`,
    identity: cfg.identity ?? randomUUID(),
    clock,
    onError: (err) => reportJobError("leader", err),
  });
  const keeper = startKeeper({
    adapter: transports.adapter,
    policies: () => loadPolicies(db, cfg.network),
    snapshots: createSnapshots(db),
    tripCloser: transports.tripCloser,
    positions: transports.positions,
    sweep: transports.sweep ?? rpcSignatureSweep(cfg.rpcEndpoint),
    ingest,
    cursors: createCursors(db),
    onCursorLag: (policyPda, lag) => {
      // §10 alert (cursor lag): the daemon's error channel is the ops sink —
      // the measured lag is reported, never silently dropped.
      console.error(
        `belay-daemon[${cfg.network}]: cursor lag ${lag.lagSlots} slots beyond bound ` +
          `(policy ${policyPda}, cursor ${lag.cursorSlot}, chain ${lag.chainSlot})`,
      );
    },
    control,
    leader,
    clock,
    network: cfg.network,
    onError: (job, err) => reportJobError(job, err),
  });
  const subscriber = startSubscriber({
    adapter: transports.adapter,
    policies: () => trackedPolicies(db, cfg.network),
    ingest,
    cursors: createCursors(db),
    leader,
    clock,
    network: cfg.network,
    onError: (err) => reportJobError("subscriber", err),
  });

  // Fork-only pusher mount (§9 fork-RPC targeting, G-7): the pusher loads
  // ONLY on the labelled fork AND only when FORK_RPC_URL is configured —
  // never on mainnet. Task 10 supplies the factory; control.sh owns run
  // control through Redis pusher:{state,last_slot}.
  let pusher: PusherJob | null = null;
  if (cfg.network === "mainnet-fork" && cfg.forkRpcUrl !== null && transports.pusherFactory) {
    pusher = transports.pusherFactory({
      control,
      clock,
      rpcUrl: cfg.forkRpcUrl,
      network: cfg.network,
    });
    pusher.start();
  }

  async function stop(graceMs = SHUTDOWN_GRACE_MS): Promise<boolean> {
    await leader.stop(); // stop accepting: a follower may win mid-drain; jobs are idempotent
    const drained = Promise.allSettled([
      keeper.stop(),
      subscriber.stop(),
      pusher ? pusher.stop() : Promise.resolve(),
    ]).then(() => true);
    const grace = new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), graceMs); // real-clock shutdown budget
      void drained.then(() => clearTimeout(t));
    });
    return Promise.race([drained, grace]);
  }

  return { leader, keeper, subscriber, pusher, stop };
}

export async function main(transports: DaemonTransports, source: Record<string, string | undefined> = process.env): Promise<void> {
  // Task 10 registration: default-mount the real fork Pyth pusher. The mount
  // itself stays fork-only — createDaemon loads it only when
  // network === "mainnet-fork" AND FORK_RPC_URL is configured, and the job
  // refuses to construct off mainnet-fork on its own; a launcher may still
  // inject a custom factory (e.g. a stub) via transports.pusherFactory.
  const handle = createDaemon(daemonConfigFromEnv(source), {
    ...transports,
    pusherFactory: transports.pusherFactory ?? createPythPusher,
  });
  const shutdown = (signal: string) => {
    console.error(`daemon: ${signal} — draining in-flight work (grace ${SHUTDOWN_GRACE_MS} ms)`);
    void handle.stop().then((drained) => {
      if (!drained) console.error("daemon: shutdown grace exhausted; exiting non-zero");
      process.exit(drained ? 0 : 1);
    });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
  // Park forever; the signal handlers own shutdown.
  await new Promise<never>(() => {});
}

// Bare runs never attach to any chain: the venue transports are injected by
// the fork runtime launcher (control.sh lane). Exit non-zero naming it —
// the image carries the runtime, the launcher owns live wiring.
const scriptPath = process.argv[1];
if (scriptPath !== undefined && import.meta.url === pathToFileURL(scriptPath).href) {
  console.error(
    "daemon: venue transports (adapter, tripCloser) must be injected — import createDaemon()/main() from the fork runtime launcher (control.sh lane); bare daemon/index.ts does not attach to any chain",
  );
  process.exit(1);
}
