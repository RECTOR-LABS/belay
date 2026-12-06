// daemon/clock.ts — the injected clock seam (§9 Scheduling). Production runs
// on wall-clock timers; the daemon's tests drive a SimClock so keeper
// cadences (hourly snapshot floor, trip_close ≤ 5 s, reconcile cron) are
// deterministic. Daemon loops ALWAYS schedule through this seam — never raw
// setTimeout — so simulated time advances the whole daemon.
export interface Clock {
  now(): number;
  /**
   * One-shot timer in ms; returns a cancel function. A timer callback MAY
   * return a promise — SimClock.advance awaits it (work happens AT its
   * scheduled time); systemClock ignores the return.
   */
  setTimeout(fn: () => void | PromiseLike<unknown>, ms: number): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const t = setTimeout(() => void fn(), ms);
    return () => clearTimeout(t);
  },
};

export interface SimClock extends Clock {
  /**
   * Advance simulated time: every timer due within the window fires IN
   * ORDER and, when its callback returns a promise, that work settles
   * (including DB commits and re-arms) before later timers fire — so a body
   * observes `now()` at its tick time, never at window-end.
   */
  advance(ms: number): Promise<void>;
  /** Timers not yet fired (test introspection). */
  pending(): number;
}

interface SimTimer {
  at: number;
  fn: () => void | PromiseLike<unknown>;
  cancelled: boolean;
}

export function simClock(startMs = 0): SimClock {
  let now = startMs;
  const timers = new Set<SimTimer>();
  const clock: SimClock = {
    now: () => now,
    setTimeout(fn, ms) {
      const timer: SimTimer = { at: now + Math.max(0, ms), fn, cancelled: false };
      timers.add(timer);
      return () => {
        timer.cancelled = true;
        timers.delete(timer);
      };
    },
    async advance(ms) {
      const target = now + Math.max(0, ms);
      for (;;) {
        let next: SimTimer | null = null;
        for (const timer of timers) {
          if (timer.cancelled || timer.at > target) continue;
          if (next === null || timer.at < next.at) next = timer;
        }
        if (next === null) break;
        timers.delete(next);
        next.cancelled = true; // a cancel raced inside fn still holds
        now = Math.max(now, next.at);
        await next.fn();
      }
      now = target;
    },
    pending: () => timers.size,
  };
  return clock;
}
