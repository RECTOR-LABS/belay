// services/venue/types.ts — the VenueAdapter interface both modes implement
// (SPEC-BE §7). Tasks 5/6/9 consume THIS interface, never the mode (§C
// Plan-2 fan-out): subscribe → async-iterable typed updates with slot +
// sequenceNumber; resync; marginView; freshness classification
// live|delayed|stale with VenueReadStale per §6 (stale reads are FLAGGED,
// never fabricated).
import { z } from "zod";
import { Freshness } from "../../shared/schemas/enums.ts";

// Adapter-level freshness is the live|delayed|stale arm of the §4 enum; the
// `disagrees` arm belongs to the G-5 agreement check, not the socket path.
export const VenueFreshness = Freshness.exclude(["disagrees"]);
export type VenueFreshness = z.infer<typeof VenueFreshness>;

// Per-row network marker (§9 fork-RPC targeting): mainnet and fork data
// never mix.
export const AdapterNetwork = z.enum(["mainnet", "mainnet-fork"]);
export type AdapterNetwork = z.infer<typeof AdapterNetwork>;

export type VenueChannel =
  | "handshake"
  | "traderState"
  | "marketStatsV2"
  | "guardian_event"
  | "resync";

export interface SubscriptionPolicy {
  authority: string;
  pdaIndex: number;
  markets: string[];
  policyPda: string;
}

export interface VenueUpdate {
  channel: VenueChannel;
  network: AdapterNetwork;
  freshness: VenueFreshness;
  /** Venue slot; a missing slot parks freshness=stale (§7.1). */
  slot?: number;
  /** Monotone per-channel sequence number on traderState deltas (§7.0). */
  sequenceNumber?: number;
  at: string;
  /** Raw payload — stored values keep their raw payload for re-decode (§7.3). */
  payload: unknown;
}

export type MarginSource = "hawkeye_view_margin" | "phoenix_rest";

export interface MarginView {
  equityUsdCents: number;
  slot: number;
  network: AdapterNetwork;
  freshness: VenueFreshness;
  source: MarginSource;
  at: string;
}

export interface VenueSnapshot {
  network: AdapterNetwork;
  slot?: number;
  sequenceNumber?: number;
  freshness: VenueFreshness;
  at: string;
  payload: unknown;
}

/** Stale/failed read — always thrown, never answered with an invented value (§6). */
export class VenueReadStale extends Error {
  readonly freshness: VenueFreshness;
  constructor(message: string, freshness: VenueFreshness = "stale") {
    super(message);
    this.name = "VenueReadStale";
    this.freshness = freshness;
  }
}

export interface VenueAdapter {
  readonly network: AdapterNetwork;
  /** Typed update stream for the tracked account (one shared subscription per account, §7.2). */
  subscribe(policy: SubscriptionPolicy): AsyncIterable<VenueUpdate>;
  /** REST resync (mainnet) / re-subscribe + state re-read (fork) before further fan-out. */
  resync(policy: SubscriptionPolicy): Promise<VenueSnapshot>;
  /** Equity via Hawkeye ViewMargin (fork) or the Phoenix REST margin leg (mainnet). */
  marginView(policy: SubscriptionPolicy): Promise<MarginView>;
  /** Current account freshness classification. */
  freshness(): VenueFreshness;
}

// §7.2 cache TTLs: REST 5 s, chain-derived reads 2 s.
export const REST_TTL_MS = 5_000;
export const CHAIN_READ_TTL_MS = 2_000;
// §6/§7.1 staleness bounds: WS message age ≤ 10 s = live; ≤ 30 s = delayed;
// older = stale (message flagged, never dropped or replaced by a guess).
export const LIVE_MAX_AGE_MS = 10_000;
export const DELAYED_MAX_AGE_MS = 30_000;

export function classifyAge(ageMs: number): VenueFreshness {
  if (ageMs <= LIVE_MAX_AGE_MS) return "live";
  if (ageMs <= DELAYED_MAX_AGE_MS) return "delayed";
  return "stale";
}
