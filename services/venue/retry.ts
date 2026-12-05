// services/venue/retry.ts — §7.0 connection retry ladder, shared by both
// adapter modes: a feed that ends or throws is a connection loss; reconnect
// immediately, then exponential backoff capped at 30 s; 5 consecutive
// failures fire the operations-page hook (and the adapter parks
// freshness=stale). `sleep` is injectable so tests drive the ladder on the
// injected clock with no real timers.
export interface RetryLadderOptions {
  nowMs?: () => number;
  /** Injectable delay; tests pass a no-op recorder instead of real timers. */
  sleep?: (ms: number) => Promise<void>;
  /** Fired at every failure once the consecutive-failure count ≥ threshold. */
  onPersistentFailure?: (count: number) => void;
  /** Polled between attempts; returning true ends the ladder cleanly. */
  shouldStop?: () => boolean;
  maxBackoffMs?: number;
  failureThreshold?: number;
}

export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_FAILURE_THRESHOLD = 5;
// A connection counts as healthy (and resets the ladder counters) only once
// it has stayed up this long — a socket that delivers one message then dies
// must keep accumulating failures, or it would reconnect-storm the venue.
export const HEALTHY_UPTIME_MS = 30_000;

/** Real-timer delay used when the adapter's sleep is not injected. */
export function defaultLadderSleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export async function* retryingFeed<T>(
  factory: () => AsyncIterable<T>,
  options: RetryLadderOptions = {},
): AsyncGenerator<T> {
  const sleep = options.sleep ?? defaultLadderSleep;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const threshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  const now = options.nowMs ?? Date.now;
  let consecutiveFailures = 0;
  let attempts = 0;
  let connectedAt: number | null = null;

  while (!options.shouldStop?.()) {
    // A feed that ends cleanly is still a connection loss (§10: no silent
    // gap) — both end and throw fall through to the same reconnect ladder.
    try {
      for await (const item of factory()) {
        if (connectedAt === null) connectedAt = now();
        // Reset the ladder counters only when THIS connection has proven
        // healthy (uptime ≥ HEALTHY_UPTIME_MS); every item of a long-lived
        // connection re-checks on the injected clock.
        if (now() - connectedAt >= HEALTHY_UPTIME_MS) {
          consecutiveFailures = 0;
          attempts = 0;
        }
        yield item;
      }
    } catch {
      // feed threw — counted below like a clean end
    }
    if (options.shouldStop?.()) return;
    connectedAt = null;
    consecutiveFailures += 1;
    attempts += 1;
    if (consecutiveFailures >= threshold) {
      options.onPersistentFailure?.(consecutiveFailures);
    }
    // §7.0: immediate reconnect first, then exponential backoff (1 s, 2 s,
    // 4 s, …) capped at 30 s.
    if (attempts > 1) {
      const delay = Math.min(maxBackoffMs, 1000 * 2 ** (attempts - 2));
      await sleep(delay);
    }
  }
}
