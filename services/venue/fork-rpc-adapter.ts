// services/venue/fork-rpc-adapter.ts — fork mode of the VenueAdapter
// (SPEC-BE §7): Solana WS logs/account subscription decoding Guardian
// program events (Refusal/Tripped per PROGRAM-SPEC §5–§6 names) plus
// Phoenix activity, with margin/positions via Hawkeye view reads over RPC
// — there is no Phoenix WS/REST on the fork. The logs/WS and RPC surfaces
// are injected so tests replay recorded transcripts; zero live fork contact
// (§B: the live fork is owned by the timed gate run).
import { defaultLadderSleep, retryingFeed } from "./retry.ts";
import { z } from "zod";
import { RefusalReason } from "../../shared/schemas/enums.ts";
import {
  CHAIN_READ_TTL_MS,
  VenueReadStale,
  classifyAge,
  type AdapterNetwork,
  type MarginView,
  type SubscriptionPolicy,
  type VenueAdapter,
  type VenueFreshness,
  type VenueSnapshot,
  type VenueUpdate,
} from "./types.ts";

// PROGRAM-SPEC §5–§6 event names are fixed (A11 append-only): the Guardian
// program logs `Guardian Refusal reason=<reason> …` and
// `Guardian Tripped trip_state=<state> …`.
const GUARDIAN_EVENT = /Guardian (Refusal|Tripped)((?:\s+\w+=[^\s]+)*)/;

function parseAttrs(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const pair of raw.trim().split(/\s+/)) {
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

export interface HawkeyeMarginRead {
  equityUsdCents: number;
  slot?: number;
}

// Solana WS logs message boundary (recorded shape).
const ForkLogPayload = z.object({
  signature: z.string(),
  programId: z.string(),
  logs: z.array(z.string()),
});

export interface ForkRpcAdapterOptions {
  guardianProgramId: string;
  /** Recorded transcript or live WS logs subscription. */
  logs: () => AsyncIterable<Record<string, unknown>>;
  /** Hawkeye ViewMargin read over RPC (Rise SDK surface, injected). */
  viewMargin: (authority: string) => Promise<HawkeyeMarginRead>;
  nowMs?: () => number;
  /** §7.0 retry-ladder plumbing (injectable in tests; real defaults otherwise). */
  sleep?: (ms: number) => Promise<void>;
  shouldStop?: () => boolean;
  /** §7.0 page-operations seam — fired at 5 consecutive connection failures. */
  pageOperations?: () => void;
}

// Hawkeye view body boundary.
const HawkeyeMargin = z.object({
  equityUsdCents: z.number(),
  slot: z.number().int().optional(),
});

export class ForkRpcAdapter implements VenueAdapter {
  readonly network: AdapterNetwork = "mainnet-fork";

  private readonly guardianProgramId: string;
  private readonly logs: () => AsyncIterable<Record<string, unknown>>;
  private readonly viewMargin: (authority: string) => Promise<HawkeyeMarginRead>;
  private readonly now: () => number;

  private freshnessState: VenueFreshness = "live";
  private marginCache: { at: number; equityUsdCents: number; slot: number } | null = null;
  private lastSlot: number | null = null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly shouldStop?: () => boolean;
  private readonly pageOperations?: () => void;

  constructor(options: ForkRpcAdapterOptions) {
    this.guardianProgramId = options.guardianProgramId;
    this.logs = options.logs;
    this.viewMargin = options.viewMargin;
    this.now = options.nowMs ?? Date.now;
    this.sleep = options.sleep ?? defaultLadderSleep;
    this.shouldStop = options.shouldStop;
    this.pageOperations = options.pageOperations;
  }

  freshness(): VenueFreshness {
    return this.freshnessState;
  }

  /**
   * Fork-side resync: re-read margin/positions state over RPC (there is no
   * Phoenix WS/REST on the fork). Chain-derived reads cache 2 s (§7.2).
   */
  async resync(policy: SubscriptionPolicy): Promise<VenueSnapshot> {
    const view = await this.marginView(policy);
    return {
      network: this.network,
      slot: view.slot,
      freshness: view.freshness,
      at: view.at,
      payload: { policy: policy.policyPda, equityUsdCents: view.equityUsdCents },
    };
  }

  /**
   * Equity via hawkeye::ViewMargin over RPC (§5.0, §7.3); chain-derived
   * reads cache 2 s (§7.2). A read without a slot is stale — flagged with
   * VenueReadStale, never fabricated.
   */
  async marginView(policy: SubscriptionPolicy): Promise<MarginView> {
    const now = this.now();
    if (!this.marginCache || now - this.marginCache.at >= CHAIN_READ_TTL_MS) {
      const read = HawkeyeMargin.parse(await this.viewMargin(policy.authority));
      if (read.slot === undefined) {
        this.freshnessState = "stale";
        throw new VenueReadStale("hawkeye view read carried no slot; refusing to fabricate");
      }
      this.marginCache = { at: now, equityUsdCents: read.equityUsdCents, slot: read.slot };
    }
    this.freshnessState = "live";
    return {
      equityUsdCents: this.marginCache.equityUsdCents,
      slot: this.marginCache.slot,
      network: this.network,
      freshness: "live",
      source: "hawkeye_view_margin",
      at: new Date(now).toISOString(),
    };
  }

  async *subscribe(policy: SubscriptionPolicy): AsyncGenerator<VenueUpdate> {
    for await (const message of retryingFeed(this.logs, {
      sleep: this.sleep,
      shouldStop: this.shouldStop,
      onPersistentFailure: () => {
        // §7.0: 5 consecutive connection failures park the account stale
        // and page operations (seam is injectable; no-op in tests).
        this.freshnessState = "stale";
        this.pageOperations?.();
      },
    })) {
      const payload = ForkLogPayload.safeParse(message.payload);
      const rawSlot = message.slot;
      const slot =
        rawSlot !== undefined && Number.isInteger(Number(rawSlot))
          ? Number(rawSlot)
          : undefined;
      const observedAt = Number(message.observedAt ?? 0);
      const at = new Date(observedAt).toISOString();

      // §7.1 mirrored on the fork: a missing or rolled-back slot parks the
      // account stale and triggers a re-subscribe/resync before fan-out —
      // never a fabricated slot or a hardcoded live label.
      const slotViolation =
        slot === undefined || (this.lastSlot !== null && slot <= this.lastSlot);
      if (slot === undefined) {
        this.freshnessState = "stale";
        yield {
          channel: "resync",
          network: this.network,
          freshness: "stale",
          at,
          payload: { reason: "missing_slot" },
        };
        await this.resync(policy);
        continue;
      }
      if (slotViolation) {
        this.freshnessState = "stale";
        await this.resync(policy);
        continue;
      }
      this.lastSlot = slot;
      const freshness = classifyAge(this.now() - observedAt);
      this.freshnessState = freshness;

      if (!payload.success) continue;
      if (payload.data.programId !== this.guardianProgramId) {
        // Non-Guardian program activity (e.g. Phoenix) passes through raw so
        // decoders can be re-run (§7.3 payload_json discipline).
        yield {
          channel: "traderState",
          network: this.network,
          freshness,
          slot,
          at,
          payload: payload.data,
        };
        continue;
      }
      for (const log of payload.data.logs) {
        const match = GUARDIAN_EVENT.exec(log);
        if (!match) continue;
        const attrs = parseAttrs(match[2]);
        const event = match[1];
        // A11: refusal reasons are a closed enum — an unrecognized reason is
        // surfaced raw with event "Unparsed", never coerced into a guess.
        const reason = attrs.reason ? RefusalReason.safeParse(attrs.reason) : null;
        const update: VenueUpdate = {
          channel: "guardian_event",
          network: this.network,
          // Age-derived, never hardcoded: a replayed Guardian log carries the
          // same honest live|delayed|stale label as any other channel.
          freshness,
          slot,
          at,
          payload:
            event === "Refusal" && reason?.success
              ? {
                  event,
                  reason: reason.data,
                  policyPda: attrs.policy ?? policy.policyPda,
                  agentKey: attrs.agent ?? null,
                  signature: payload.data.signature,
                }
              : event === "Tripped" && attrs.trip_state
                ? {
                    event,
                    tripState: attrs.trip_state,
                    policyPda: attrs.policy ?? policy.policyPda,
                    signature: payload.data.signature,
                  }
                : { event: "Unparsed", raw: log, reason: null },
        };
        yield update;
      }
    }
  }
}
