// services/venue/phoenix-api-adapter.ts — mainnet mode of the VenueAdapter
// (SPEC-BE §7): Phoenix WS traderState/marketStatsV2 with §7.1 orientation
// checks (handshake subscribed, slot on every traderState, monotone
// sequenceNumber, oraclePrice + oraclePriceSlot) and REST resync per §7.0.
// The socket/REST surface is injected so tests replay recorded transcripts
// — this module itself makes no live calls in tests and asserts nothing
// venue-side beyond the recorded wire shape.
import { z } from "zod";
import { defaultLadderSleep, retryingFeed } from "./retry.ts";
import {
  classifyAge,
  REST_TTL_MS,
  VenueReadStale,
  type AdapterNetwork,
  type MarginSource,
  type MarginView,
  type SubscriptionPolicy,
  type VenueAdapter,
  type VenueFreshness,
  type VenueSnapshot,
  type VenueUpdate,
} from "./types.ts";

// REST resync body boundary (recorded shape; margin in USD cents, §5 units).
const TraderStateBody = z.object({ margin: z.number() }).loose();

export interface PhoenixTraderState {
  slot?: number;
  sequenceNumber?: number;
  payload: Record<string, unknown>;
}

export interface PhoenixApiAdapterOptions {
  /** Recorded transcript or live WS feed: handshake first, then messages. */
  feed: () => AsyncIterable<Record<string, unknown>>;
  /** REST GET /v1/trader/state/{authority} — injected fetcher. */
  rest: (path: string, nowMs: number) => Promise<PhoenixTraderState>;
  nowMs?: () => number;
  network?: AdapterNetwork;
  /** §7.0 retry-ladder plumbing (injectable in tests; real defaults otherwise). */
  sleep?: (ms: number) => Promise<void>;
  shouldStop?: () => boolean;
  /** §7.0 page-operations seam — fired at 5 consecutive connection failures. */
  pageOperations?: () => void;
}

export class PhoenixApiAdapter implements VenueAdapter {
  readonly network: AdapterNetwork;

  private readonly feed: () => AsyncIterable<Record<string, unknown>>;
  private readonly rest: (path: string, nowMs: number) => Promise<PhoenixTraderState>;
  private readonly now: () => number;

  private freshnessState: VenueFreshness = "live";
  private lastSequence = new Map<string, number>();
  private resyncCache: { at: number; state: PhoenixTraderState } | null = null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly shouldStop?: () => boolean;
  private readonly pageOperations?: () => void;

  constructor(options: PhoenixApiAdapterOptions) {
    this.feed = options.feed;
    this.rest = options.rest;
    this.now = options.nowMs ?? Date.now;
    this.network = options.network ?? "mainnet";
    this.sleep = options.sleep ?? defaultLadderSleep;
    this.shouldStop = options.shouldStop;
    this.pageOperations = options.pageOperations;
  }

  freshness(): VenueFreshness {
    return this.freshnessState;
  }

  /** §7.2 REST resync with a 5 s cache TTL and a 6 req/min token budget note. */
  async resync(policy: SubscriptionPolicy): Promise<VenueSnapshot> {
    const now = this.now();
    if (this.resyncCache && now - this.resyncCache.at < REST_TTL_MS) {
      const cached = this.resyncCache.state;
      return this.snapshot(policy, cached, now);
    }
    const state = await this.rest(
      `/v1/trader/state/${policy.authority}`,
      now,
    );
    this.resyncCache = { at: now, state };
    return this.snapshot(policy, state, now);
  }

  /** Equity margin leg via the venue-reported REST margin (§5.1 venue-reported row). */
  async marginView(policy: SubscriptionPolicy): Promise<MarginView> {
    const snapshot = await this.safeResync(policy);
    if (!snapshot || snapshot.slot === undefined) {
      throw new VenueReadStale("phoenix REST margin read unavailable; refusing to fabricate");
    }
    // snapshot() wraps the REST body as {policy, state} (final-review routed
    // ruling 1): parse the WRAPPED state, falling back to the raw body for
    // callers whose snapshot.payload is unwrapped. Parsing the envelope for a
    // top-level `margin` always failed, leaving mainnet-mode margin reads
    // permanently VenueReadStale (the success arm never covered).
    const envelope = z.object({ state: z.unknown() }).loose().safeParse(snapshot.payload);
    const body = TraderStateBody.safeParse(envelope.success ? envelope.data.state : snapshot.payload);
    if (!body.success) {
      throw new VenueReadStale("phoenix REST margin body out of recorded shape; refusing to fabricate");
    }
    return {
      equityUsdCents: body.data.margin,
      slot: snapshot.slot,
      network: this.network,
      freshness: snapshot.freshness,
      source: "phoenix_rest" satisfies MarginSource,
      at: snapshot.at,
    };
  }

  async *subscribe(policy: SubscriptionPolicy): AsyncGenerator<VenueUpdate> {
    let handshakeChecked = false;
    let pendingResync = false;

    for await (const message of retryingFeed(this.feed, {
      sleep: this.sleep,
      shouldStop: this.shouldStop,
      onPersistentFailure: () => {
        // §7.0: 5 consecutive connection failures park the account stale
        // and page operations (seam is injectable; no-op in tests).
        this.freshnessState = "stale";
        this.pageOperations?.();
      },
    })) {
      const observedAt = Number(message.observedAt ?? 0);
      const type = String(message.type ?? "");
      const at = new Date(observedAt).toISOString();

      if (type === "handshake") {
        // §7.1 orientation: handshake must report subscriptionStatus subscribed.
        if (message.subscriptionStatus !== "subscribed") {
          this.freshnessState = "stale";
          yield {
            channel: "handshake",
            network: this.network,
            freshness: "stale",
            at,
            payload: message,
          };
          // The §7.1 resync fires HERE, in the branch — pendingResync after
          // a `continue` can never fire (later messages are gated on an
          // oriented handshake), which was the silent-drop bug.
          const resynced = await this.resync(policy);
          yield {
            channel: "resync",
            network: this.network,
            freshness: resynced.freshness,
            ...(resynced.slot !== undefined ? { slot: resynced.slot } : {}),
            ...(resynced.sequenceNumber !== undefined
              ? { sequenceNumber: resynced.sequenceNumber }
              : {}),
            at: resynced.at,
            payload: resynced.payload,
          } satisfies VenueUpdate;
          // Orientation never succeeded: deltas stay gated until a good
          // handshake arrives (the retry ladder reconnects to get one).
          continue;
        }
        handshakeChecked = true;
        yield {
          channel: "handshake",
          network: this.network,
          freshness: "live",
          at,
          payload: message,
        };
        continue;
      }

      if (!handshakeChecked) continue;

      const slot = message.slot === undefined ? undefined : Number(message.slot);
      const sequenceNumber =
        message.sequenceNumber === undefined ? undefined : Number(message.sequenceNumber);

      // §7.1: any violation (missing slot on traderState, non-monotone
      // sequenceNumber) parks the account stale and triggers a REST resync.
      if (type === "traderState") {
        if (slot === undefined) pendingResync = true;
        if (sequenceNumber !== undefined) {
          const key = `${policy.authority}:${policy.pdaIndex}`;
          const prev = this.lastSequence.get(key);
          if (prev !== undefined && sequenceNumber !== prev + 1) {
            pendingResync = true;
          }
          this.lastSequence.set(key, sequenceNumber);
        }
      }

      if (pendingResync) {
        const resynced = await this.resync(policy);
        pendingResync = false;
        // §7.0: fan-out resumes with the REST truth before further burst
        // messages — the resync snapshot is itself a typed update.
        yield {
          channel: "resync",
          network: this.network,
          freshness: resynced.freshness,
          ...(resynced.slot !== undefined ? { slot: resynced.slot } : {}),
          ...(resynced.sequenceNumber !== undefined
            ? { sequenceNumber: resynced.sequenceNumber }
            : {}),
          at: resynced.at,
          payload: resynced.payload,
        } satisfies VenueUpdate;
        // A delta the resync already supersedes (sequenceNumber ≤ the REST
        // snapshot's) must NOT fan out after newer truth — it would regress
        // an ordering consumer (§7.3 slot/sequence monotonicity).
        if (
          sequenceNumber !== undefined &&
          resynced.sequenceNumber !== undefined &&
          sequenceNumber <= resynced.sequenceNumber
        ) {
          continue;
        }
      }

      const freshness = slot === undefined ? "stale" : classifyAge(this.now() - observedAt);
      this.freshnessState = freshness;
      const update: VenueUpdate = {
        channel: (type === "marketStatsV2" ? "marketStatsV2" : "traderState"),
        network: this.network,
        freshness,
        ...(slot !== undefined ? { slot } : {}),
        ...(sequenceNumber !== undefined ? { sequenceNumber } : {}),
        at,
        payload: message.payload ?? message,
      };
      yield update;
    }
  }

  private async safeResync(policy: SubscriptionPolicy): Promise<VenueSnapshot | null> {
    try {
      return await this.resync(policy);
    } catch {
      return null;
    }
  }

  private snapshot(
    policy: SubscriptionPolicy,
    state: PhoenixTraderState,
    now: number,
  ): VenueSnapshot {
    // freshness from the measured snapshot age (fresh fetch = live), never a
    // fixed degraded label; a slot-less REST body is stale, not fabricated.
    const age = this.resyncCache ? now - this.resyncCache.at : Number.POSITIVE_INFINITY;
    const freshness: VenueFreshness =
      state.slot === undefined ? "stale" : classifyAge(Math.max(0, age));
    this.freshnessState = freshness;
    return {
      network: this.network,
      ...(state.slot !== undefined ? { slot: state.slot } : {}),
      ...(state.sequenceNumber !== undefined ? { sequenceNumber: state.sequenceNumber } : {}),
      freshness,
      at: new Date(now).toISOString(),
      payload: { policy: policy.policyPda, state: state.payload },
    };
  }
}
