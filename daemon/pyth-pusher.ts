// daemon/pyth-pusher.ts — the fork-only Pyth pusher Daemon job (SPEC-BE §9
// Fork-RPC targeting, G-7 both-ways instrument): publishes fresh oracle
// prices so publish_time advances, with a Redis control channel the API/UI
// reads for the truthful tripwire-exercise display.
//
// Ported from Plan 1's live pusher (infra/fork/pyth-pusher/pusher.ts,
// measured 2026-12-05): there is no Pyth feed in this stack — the oracle
// surface is Phoenix's perp asset map, and prices + publish slots are
// written via Phoenix's own updateOraclePricesWithOrdering instruction,
// signed by the operator-held oracle authority provision.ts plants. The
// "publish_time" the brief names is that per-oracle publish SLOT; the names
// stay verbatim per the brief, the mechanism is the publish slot.
//
// Control state lives in Redis (network-scoped `belay:{network}:pusher`,
// JSON `{state, last_slot}`): `state` is the stop/resume EXERCISE control
// and the flipper lane (API/control surface) is its sole writer — exactly
// control.sh's role in Plan 1's file lane; the job initializes the key only
// when absent (SET NX, no TTL) so a deliberate stop survives a daemon
// restart, and writes TELEMETRY only (`last_slot`, after a CONFIRMED
// publish, merged into a fresh read so a stop landing mid-publish always
// sticks). While stopped the job publishes nothing and last_slot freezes —
// the frozen publish slot is what drives the tripwire leg of G-7. Daemon
// shutdown (stop()) drains and releases the lease; it never flips the
// exercise state the display reads.
//
// Fork-only guard: the job REFUSES to construct on any network other than
// `mainnet-fork` — a mainnet config must never publish fork prices. The
// daemon mount (daemon/index.ts) guards the same way; this is the second
// layer. Publishing targets the injected FORK_RPC_URL seam and nothing else.
//
// HERMETIC TESTS: all IO is injected (publisher seam + ControlClient +
// Clock); tests drive a SimClock and a mem control — no live fork, no
// Redis, no sockets (controller wall).
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import type { Clock } from "./clock.ts";
import { runLeaderElection, type ControlClient } from "./leader.ts";

export const PUSHER_TICK_MS = 1_000; // the brief's 1 s publish interval
export const PUSHER_BACKOFF_CAP_MS = 16_000; // a broken fork must not burn the fee payer
export const PUSHER_JOB = "pyth_pusher"; // onError job name (keeper convention)

// Phoenix wire constants (Plan 1 pusher, measured on the live fork 2026-12-05).
const PHOENIX_PROGRAM_ID = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
const GLOBAL_CONFIGURATION = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";
const PERP_ASSET_MAP = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";
// SOL oracle slot 0 on the production-map entry (provision.ts re-points it to
// the operator key); last_exchange_perp_price[0] sits at +184.
const SOL_PUBLISH_SLOT_OFFSET = 48 + 184;
const PRICE_EXPO = 4;
const UPDATE_ORACLE_PRICES_DISCRIMINANT = createHash("sha256")
  .update("global:update_oracle_prices_with_ordering")
  .digest()
  .subarray(0, 8);

export type PusherRunState = "running" | "stopped";

/** The Redis control state the G-7 exercise display reads truthfully. */
export interface PusherControlState {
  state: PusherRunState;
  /** Last CONFIRMED publish slot (string — u64 exceeds safe integers), null before the first. */
  last_slot: string | null;
}

export function pusherStateKey(network: string): string {
  return `belay:${network}:pusher`;
}

function isPusherRunState(value: unknown): value is PusherRunState {
  return value === "running" || value === "stopped";
}

/** Tolerant parse: null for absent/garbled values — status never fabricates. */
export function parsePusherState(raw: string | null): PusherControlState | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { state?: unknown; last_slot?: unknown };
    if (!isPusherRunState(parsed.state)) return null;
    if (parsed.last_slot !== null && typeof parsed.last_slot !== "string") return null;
    return { state: parsed.state, last_slot: parsed.last_slot };
  } catch {
    return null;
  }
}

export async function readPusherStatus(control: ControlClient, network: string): Promise<PusherControlState | null> {
  return parsePusherState(await control.get(pusherStateKey(network)));
}

/**
 * The control-plane writer (stop | resume): the SOLE writer of `state`,
 * control.sh's counterpart in the daemon-runtime lane. Preserves last_slot.
 */
export async function setPusherState(control: ControlClient, network: string, state: PusherRunState): Promise<void> {
  const key = pusherStateKey(network);
  const current = (await readPusherStatus(control, network)) ?? { state, last_slot: null };
  await control.set(key, JSON.stringify({ ...current, state }));
}

/** NX initialization — only when absent, no TTL (state-bearing key, §9). */
export async function initializePusherState(control: ControlClient, network: string): Promise<boolean> {
  const initial: PusherControlState = { state: "running", last_slot: null };
  return control.setIfAbsent(pusherStateKey(network), JSON.stringify(initial), 0);
}

/** One oracle publish against the fork RPC; resolves the observed publish slot. */
export interface PusherPublisher {
  publish(): Promise<string | null>;
}

export interface PythPusherDeps {
  control: ControlClient;
  clock: Clock;
  /** FORK_RPC_URL — the only URL this job ever targets (fork-only). */
  rpcUrl: string;
  network: string;
  /** Default: the production fork publisher over `rpcUrl` (the real wire path). */
  publisher?: PusherPublisher;
  intervalMs?: number;
  identity?: string;
  /** Keeper convention: (job, err) — a job failure is a retried event, never a dead daemon (§10). */
  onError?: (job: string, err: unknown) => void;
}

export interface PythPusherJob {
  start(): void;
  /** Daemon drain: cancels ticks, settles in-flight publishes, releases the lease. Never flips the exercise state. */
  stop(): Promise<void>;
  /** Truthful read of the Redis control state (same surface the display reads). */
  status(): Promise<PusherControlState | null>;
}

export function createPythPusher(deps: PythPusherDeps): PythPusherJob {
  // Fork-only guard, the constructor's first statement (pinned test):
  // refuse to even load off the labelled fork.
  if (deps.network !== "mainnet-fork") {
    throw new Error(
      `pyth pusher is fork-only: refusing to load on network "${deps.network}" — publishing fork oracle prices off mainnet-fork is forbidden (SPEC-BE §9 G-7)`,
    );
  }
  const publisher = deps.publisher ?? createForkPusherPublisher(deps.rpcUrl);
  const intervalMs = deps.intervalMs ?? PUSHER_TICK_MS;
  // §9: every scheduled job is leader-elected via SET NX EX — its own lease
  // key, so the pusher never double-publishes across daemon instances.
  const pusherLeader = runLeaderElection({
    control: deps.control,
    key: `belay:${deps.network}:pusher:leader`,
    identity: deps.identity ?? randomUUID(),
    clock: deps.clock,
  });

  let stopped = false;
  let consecutiveFailures = 0;
  const cancels = new Set<() => void>();
  const inflight = new Set<Promise<unknown>>();

  // Non-overlapping tick loop on the injected Clock (keeper's loop shape),
  // with Plan 1's failure backoff: consecutive publish failures arm the next
  // tick at 2^n × interval capped at PUSHER_BACKOFF_CAP_MS; a clean tick
  // returns to the interval cadence.
  function arm(delayMs: number): void {
    if (stopped) return;
    const cancelTimer = deps.clock.setTimeout(() => {
      cancels.delete(cancelWrap);
      const run = (async () => {
        try {
          await tick();
        } catch (err) {
          deps.onError?.(PUSHER_JOB, err);
        }
      })();
      inflight.add(run);
      void run.finally(() => {
        inflight.delete(run);
        arm(nextDelayMs());
      });
      return run; // SimClock.advance awaits this: work lands at tick time
    }, delayMs);
    const cancelWrap = () => {
      cancels.delete(cancelWrap);
      cancelTimer();
    };
    cancels.add(cancelWrap);
  }

  function nextDelayMs(): number {
    if (consecutiveFailures === 0) return intervalMs;
    return Math.min(intervalMs * 2 ** Math.min(consecutiveFailures, 4), PUSHER_BACKOFF_CAP_MS);
  }

  async function tick(): Promise<void> {
    if (!pusherLeader.isLeader()) return;
    const status = await readPusherStatus(deps.control, deps.network);
    if (status === null) {
      // Materialize the control state atomically (NX, no TTL) and give the
      // next tick the publish: the display never sees this job without a
      // control state, and initialization never clobbers an existing stop.
      await initializePusherState(deps.control, deps.network);
      return;
    }
    if (status.state === "stopped") return; // frozen: no publish, no telemetry
    try {
      const slot = await publisher.publish();
      consecutiveFailures = 0;
      if (slot !== null) await writeTelemetry(slot);
    } catch (err) {
      consecutiveFailures += 1; // the loop arms the backoff; onError sees it
      throw err;
    }
  }

  /** Telemetry write: merges into a FRESH read so a control-plane stop that
   *  lands mid-publish always sticks (Plan 1's sole-writer discipline —
   *  control.sh rewrote the file the same way). An unreadable slot read
   *  keeps the previous value: last_slot is the last KNOWN published slot,
   *  and erasure would make the display less truthful, not more. */
  async function writeTelemetry(slot: string): Promise<void> {
    const key = pusherStateKey(deps.network);
    const fresh =
      (await readPusherStatus(deps.control, deps.network)) ??
      ({ state: "running", last_slot: null } satisfies PusherControlState);
    await deps.control.set(key, JSON.stringify({ ...fresh, last_slot: slot }));
  }

  return {
    start() {
      arm(0);
    },
    async stop(): Promise<void> {
      stopped = true;
      for (const cancel of [...cancels]) cancel();
      await Promise.allSettled([...inflight]);
      await pusherLeader.stop(); // release the lease; never touches the exercise state
    },
    async status() {
      return readPusherStatus(deps.control, deps.network);
    },
  };
}

export interface ForkPusherOptions {
  /** Path to the operator-held oracle authority (default env ORACLE_PUSHER_KEYPAIR). */
  keypairPath?: string;
  perpTicks?: number;
  spotTicks?: number;
}

/**
 * The production fork publisher — Plan 1's publishOnce + readPublishSlot,
 * ported verbatim (same instruction, accounts, CU limit, confirm discipline).
 * Reads its keypair PATH from env at RUNTIME (the daemon image bakes no
 * secrets; the key file lives outside the image). The Connection binds ONLY
 * the injected fork URL.
 */
export function createForkPusherPublisher(rpcUrl: string, opts: ForkPusherOptions = {}): PusherPublisher {
  const keypairPath = opts.keypairPath ?? process.env.ORACLE_PUSHER_KEYPAIR;
  if (!keypairPath || !existsSync(keypairPath)) {
    throw new Error(
      "pyth pusher: ORACLE_PUSHER_KEYPAIR must point at the operator-held oracle keypair (provision.ts) — read at runtime, never baked",
    );
  }
  const oracle = Keypair.fromSecretKey(new Uint8Array(JSON.parse(readFileSync(keypairPath, "utf8")) as number[]));
  const conn = new Connection(rpcUrl, "confirmed");
  const perpTicks = opts.perpTicks ?? Number(process.env.PUSHER_PERP_TICKS || 541314);
  const spotTicks = opts.spotTicks ?? Number(process.env.PUSHER_SPOT_TICKS || 541650);
  // The permission parent is the config's oracleAuthority, which provision.ts
  // re-points at the operator oracle key — so both seeds are the operator key.
  const [oraclePermission] = PublicKey.findProgramAddressSync(
    [Buffer.from("permission"), oracle.publicKey.toBytes(), oracle.publicKey.toBytes()],
    new PublicKey(PHOENIX_PROGRAM_ID),
  );

  function u64le(n: number): Buffer {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  }

  return {
    async publish(): Promise<string | null> {
      const symbol = Buffer.alloc(16);
      Buffer.from("SOL", "ascii").copy(symbol);
      // The pusher keeps the cloned mark constant and only advances the
      // publish slot — the "pusher resumed" leg, not a price feed.
      const data = Buffer.concat([
        UPDATE_ORACLE_PRICES_DISCRIMINANT,
        u64le(Date.now()), // update_timestamp: milliseconds, production semantics
        Buffer.from([1, 0, 0, 0]), // one update
        symbol,
        Buffer.from([1]), // perp price present
        u64le(perpTicks),
        Buffer.from([PRICE_EXPO]),
        u64le(spotTicks),
        Buffer.from([PRICE_EXPO]),
        Buffer.from([0]), // flags, as the fixture harness and production both send
      ]);
      const ix = new TransactionInstruction({
        programId: new PublicKey(PHOENIX_PROGRAM_ID),
        keys: [
          { pubkey: new PublicKey(PHOENIX_PROGRAM_ID), isSigner: false, isWritable: false },
          { pubkey: new PublicKey(LOG_AUTHORITY), isSigner: false, isWritable: false },
          { pubkey: new PublicKey(GLOBAL_CONFIGURATION), isSigner: false, isWritable: false },
          { pubkey: oracle.publicKey, isSigner: true, isWritable: false },
          { pubkey: oraclePermission, isSigner: false, isWritable: true },
          { pubkey: new PublicKey(PERP_ASSET_MAP), isSigner: false, isWritable: true },
        ],
        data,
      });
      const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 })).add(ix);
      tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
      tx.feePayer = oracle.publicKey;
      tx.sign(oracle);
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
      const latest = await conn.confirmTransaction(sig, "confirmed");
      if (latest.value.err) {
        throw new Error(`updateOraclePrices failed: ${JSON.stringify(latest.value.err)} (${sig})`);
      }
      const info = await conn.getAccountInfo(new PublicKey(PERP_ASSET_MAP), {
        dataSlice: { offset: SOL_PUBLISH_SLOT_OFFSET, length: 8 },
        commitment: "confirmed",
      });
      if (!info) return null;
      const raw = info.data as Buffer | [string, "base64"];
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw[0], "base64");
      return buf.readBigUInt64LE(0).toString();
    },
  };
}
