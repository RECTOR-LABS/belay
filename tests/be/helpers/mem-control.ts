// tests/be/helpers/mem-control.ts — the in-memory Redis control-plane seam
// (one seam, reused: leader lease, trip_close dedupe keys, pusher control
// state). Same contract as the production Upstash client in
// daemon/leader.ts — SET NX EX acquire, owner-checked renew/release, plain
// KV with optional EX TTL. TTL expiry follows the INJECTED clock so tests
// drive lease/dedupe expiry through the SimClock, never wall time.
import type { ControlClient } from "../../../daemon/leader.ts";
import type { Clock } from "../../../daemon/clock.ts";

export interface MemControl extends ControlClient {
  /** Test introspection: the raw value stored under `key` (or null). */
  store(key: string): string | null;
}

interface Entry {
  value: string;
  expiresAt: number | null;
}

export function memControl(clock?: Clock): MemControl {
  const map = new Map<string, Entry>();
  const alive = (key: string): Entry | null => {
    const e = map.get(key);
    if (!e) return null;
    if (e.expiresAt !== null && (clock ? clock.now() : Date.now()) >= e.expiresAt) {
      map.delete(key);
      return null;
    }
    return e;
  };
  const client: MemControl = {
    async setIfAbsent(key, value, ttlSeconds) {
      if (alive(key) !== null) return false;
      map.set(key, { value, expiresAt: ttlSeconds > 0 ? (clock ? clock.now() : Date.now()) + ttlSeconds * 1000 : null });
      return true;
    },
    async renewIfOwner(key, value, ttlSeconds) {
      const e = alive(key);
      if (e === null || e.value !== value) return false;
      e.expiresAt = ttlSeconds > 0 ? (clock ? clock.now() : Date.now()) + ttlSeconds * 1000 : null;
      return true;
    },
    async releaseIfOwner(key, value) {
      const e = alive(key);
      if (e === null || e.value !== value) return false;
      map.delete(key);
      return true;
    },
    async get(key) {
      const e = alive(key);
      return e === null ? null : e.value;
    },
    async set(key, value, opts) {
      map.set(key, {
        value,
        expiresAt: opts?.ttlSeconds ? (clock ? clock.now() : Date.now()) + opts.ttlSeconds * 1000 : null,
      });
    },
    store(key) {
      const e = alive(key);
      return e === null ? null : e.value;
    },
  };
  return client;
}
