// daemon/leader.ts — the Redis control-plane seam + leader election
// (SPEC-BE §9 Scheduling/Durability: every scheduled job is leader-elected
// via Redis SET NX EX; Redis holds streams, dedupe locks, price snapshots).
// Production targets the Upstash REST surface (same flat-command form as the
// StreamClient seam); tests run against tests/be/helpers/mem-control.ts.
//
// Lease discipline (§9; §10 "Daemon killed mid-keeper-job → leader
// re-election"): lease TTL 30 s, renewal every TTL/3, acquire retry every
// 5 s. The lease value is the instance identity, so renewal and release are
// owner-checked — a kill -9 never releases, and election re-forms from the
// TTL expiring. No credentials are read at import time.
import type { Clock } from "./clock.ts";

export interface ControlClient {
  /** SET key value NX EX ttlSeconds → true iff acquired. */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  /** Owner-checked TTL refresh (atomic compare-and-expire in production). */
  renewIfOwner(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  /** DEL guarded by the owner value — never steal another instance's key. */
  releaseIfOwner(key: string, value: string): Promise<boolean>;
  get(key: string): Promise<string | null>;
  /** Plain KV write with optional EX TTL (dedupe keys, job control state). */
  set(key: string, value: string, opts?: { ttlSeconds?: number }): Promise<void>;
}

// Atomic owner-checked mutations (Upstash EVAL runs Lua atomically).
const RENEW_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

async function evalScript<T>(url: string, token: string, script: string, keys: string[], args: string[]): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(["EVAL", script, String(keys.length), ...keys, ...args]),
  });
  if (!res.ok) throw new Error(`Upstash EVAL failed: ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: string };
  if (body.error) throw new Error(`Upstash EVAL error: ${body.error}`);
  return body.result as T;
}

export function upstashControlClient(
  url = process.env.UPSTASH_REDIS_REST_URL,
  token = process.env.UPSTASH_REDIS_REST_TOKEN,
): ControlClient {
  if (!url || !token) throw new Error("Missing UPSTASH_REDIS_REST_URL/TOKEN (daemon/leader.ts)");
  return {
    async setIfAbsent(key, value, ttlSeconds) {
      // ttlSeconds ≤ 0 = no expiry (mem-control semantics): state-bearing
      // keys initialize without TTL (§9 — eviction off); leases always pass
      // a positive TTL.
      const cmd = ["SET", key, value, "NX"];
      if (ttlSeconds > 0) cmd.push("EX", String(ttlSeconds));
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(cmd),
      });
      if (!res.ok) throw new Error(`Upstash SET failed: ${res.status}`);
      const body = (await res.json()) as { result?: string | null; error?: string };
      if (body.error) throw new Error(`Upstash SET error: ${body.error}`);
      return body.result === "OK"; // null = key held by someone else
    },
    async renewIfOwner(key, value, ttlSeconds) {
      const result = await evalScript<number>(url, token, RENEW_SCRIPT, [key], [value, String(ttlSeconds * 1000)]);
      return result === 1;
    },
    async releaseIfOwner(key, value) {
      const result = await evalScript<number>(url, token, RELEASE_SCRIPT, [key], [value]);
      return result === 1;
    },
    async get(key) {
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(["GET", key]),
      });
      if (!res.ok) throw new Error(`Upstash GET failed: ${res.status}`);
      const body = (await res.json()) as { result?: string | null; error?: string };
      if (body.error) throw new Error(`Upstash GET error: ${body.error}`);
      return body.result ?? null;
    },
    async set(key, value, opts) {
      const cmd = ["SET", key, value];
      if (opts?.ttlSeconds) cmd.push("EX", String(opts.ttlSeconds));
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(cmd),
      });
      if (!res.ok) throw new Error(`Upstash SET failed: ${res.status}`);
      const body = (await res.json()) as { error?: string };
      if (body.error) throw new Error(`Upstash SET error: ${body.error}`);
    },
  };
}

export const LEASE_TTL_MS = 30_000; // §9 lease window; kill -9 re-forms via TTL expiry
export const ACQUIRE_EVERY_MS = 5_000; // follower retry cadence
export const RENEW_EVERY_MS = 10_000; // TTL/3 — three renewal chances per lease

export interface LeaderDeps {
  control: ControlClient;
  /** Lease key — namespaced per network (belay:{network}:daemon:leader). */
  key: string;
  /** Instance identity stored as the lease value (owner-checked renewals). */
  identity: string;
  clock: Clock;
  leaseTtlMs?: number;
  acquireEveryMs?: number;
  renewEveryMs?: number;
  /** Receives lease-loop failures (acquisition/renewal/infra) — never silent. */
  onError?: (err: unknown) => void;
}

export interface LeaderHandle {
  readonly identity: string;
  isLeader(): boolean;
  /** Fires on every leadership transition (true = won, false = lost). */
  onTransition(cb: (isLeader: boolean) => void): () => void;
  /** Stops the election loop and releases the lease (clean shutdown). */
  stop(): Promise<void>;
}

export function runLeaderElection(deps: LeaderDeps): LeaderHandle {
  const leaseTtlMs = deps.leaseTtlMs ?? LEASE_TTL_MS;
  const acquireEveryMs = deps.acquireEveryMs ?? ACQUIRE_EVERY_MS;
  const renewEveryMs = deps.renewEveryMs ?? RENEW_EVERY_MS;
  const ttlSeconds = Math.max(1, Math.ceil(leaseTtlMs / 1000));
  let leader = false;
  let lastRenewAt = Number.NEGATIVE_INFINITY;
  let cancelTimer: (() => void) | null = null;
  let stopped = false;
  const listeners = new Set<(isLeader: boolean) => void>();
  const notify = () => {
    for (const cb of listeners) cb(leader);
  };

  async function step(): Promise<void> {
    try {
      if (leader) {
        if (deps.clock.now() - lastRenewAt >= renewEveryMs) {
          const renewed = await deps.control.renewIfOwner(deps.key, deps.identity, ttlSeconds);
          if (renewed) {
            lastRenewAt = deps.clock.now();
          } else {
            leader = false; // lease lost (expired/stolen) — re-acquire honestly
            notify();
          }
        }
      } else if (await deps.control.setIfAbsent(deps.key, deps.identity, ttlSeconds)) {
        leader = true;
        lastRenewAt = deps.clock.now();
        notify();
      }
    } catch (err) {
      // Infra blips never kill the election loop; the next tick retries —
      // but the failure SURFACES (I2: repeated Redis acquisition failures
      // must be observable, §7.0 paging depends on a signal existing).
      deps.onError?.(err);
    }
    if (!stopped) cancelTimer = deps.clock.setTimeout(() => step(), acquireEveryMs);
  }

  cancelTimer = deps.clock.setTimeout(() => step(), 0);

  return {
    identity: deps.identity,
    isLeader: () => leader,
    onTransition(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async stop() {
      stopped = true;
      cancelTimer?.();
      cancelTimer = null;
      try {
        await deps.control.releaseIfOwner(deps.key, deps.identity);
      } catch {
        // Shutdown must not throw on a lost lease; the TTL re-forms election.
      }
    },
  };
}
