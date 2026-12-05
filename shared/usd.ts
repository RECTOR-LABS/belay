// shared/usd.ts — exact USD→cents conversion for the §8 API plane (§4 units:
// USD to the cent as integer cents in code). `usd * 100` is inexact in IEEE
// floats (19.99 → 1998.9999999999998), so integrality is judged with
// Math.round + an absolute epsilon sized far above float noise at the API's
// realistic magnitudes (≤ ~$1e9) and far below the 1-cent step.
const CENT_EPSILON = 1e-6;

/** Returns integer cents; throws when `usd` is not a 2-decimal USD amount. */
export function centsOf(usd: number): number {
  const scaled = usd * 100;
  const cents = Math.round(scaled);
  if (!Number.isFinite(cents) || Math.abs(scaled - cents) > CENT_EPSILON) {
    throw new Error(`must be a 2-decimal USD amount, got ${usd}`);
  }
  return cents;
}

/** True when `usd` is a valid 2-decimal USD amount (Zod-refine friendly). */
export function isUsd2dp(usd: number): boolean {
  const scaled = usd * 100;
  return Number.isFinite(scaled) && Math.abs(scaled - Math.round(scaled)) <= CENT_EPSILON;
}
