// services/order-intent.ts — the API-side signed order-intent gate (S-1
// shadow, RECTOR gate decision 2026-12-05): the agent signs a CANONICAL intent
// message with its allowlisted key; the API re-derives the canonical bytes,
// verifies the ed25519 signature, checks the 60 s freshness window, and
// consumes the intent hash in the replay cache before any build happens.
// Nothing here touches the chain — the allowlist read arrives through the
// injected readPolicy callback (RPC edge mocked in tests).
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { PublicKey } from "@solana/web3.js";
import { centsOf } from "../shared/usd.ts";
import type { PolicyRead } from "./tx-build.ts";

export const INTENT_DOMAIN = "belay-order-intent-v1";
export const INTENT_TTL_SECONDS = 60;
export const INTENT_MAX_FUTURE_SKEW_SECONDS = 5;
const MARKET_SYMBOL = /^[A-Za-z0-9-]{1,24}$/;

// Thrown when the request cannot yield a well-formed canonical intent —
// malformed input, so the §8.1(i) validation class, never a domain refusal.
export class IntentFormatError extends Error {}

export interface OrderIntentRequest {
  policy: string;
  agentKey: string;
  order: {
    market: string;
    side: "Long" | "Short";
    notionalUsd: number;
    kind: string;
    limitPrice?: number;
  };
  issuedAt: number;
}

export interface OrderIntentSpec {
  policy: string;
  agentKey: string;
  market: string;
  side: "Long" | "Short";
  notionalUsdCents: number;
  kind: "market" | "limit";
  /** Chain-level u64 decimal actually placed in the instruction (or null). */
  limitPriceBp: string | null; // chain-level price-bp (the IDL field is misleadingly named)
  issuedAt: number; // unix seconds, carried in the signed bytes
  network: "mainnet-fork";
}

/** USD with at most 2 decimals → integer cents (deterministic, float-exact). */
export function usdToCents(usd: number, field: string): number {
  try {
    return centsOf(usd);
  } catch {
    throw new IntentFormatError(`${field} must be a 2-decimal USD amount, got ${usd}`);
  }
}

// The chain contract for the IDL's misleadingly-named `limit_price_q64` field
// is PRICE-BP (program source: order.rs uses the value directly as
// `expected_bp` and `limit_price_q64_to_ticks(limit_bp, …)`; IDL doc: "$0.0001,
// so SOL at $150.00 is 1_500_000"). 4-decimal USD price → price × 10⁴.
const PRICE_BP_SCALE = 10_000;
const BP_EPSILON = 1e-6;

/** 4-decimal USD price → chain-level price-bp (u64 decimal string). */
export function priceToBp(price: number, field: string): string {
  const scaled = price * PRICE_BP_SCALE;
  const bp = Math.round(scaled);
  if (!Number.isFinite(bp) || Math.abs(scaled - bp) > BP_EPSILON) {
    throw new IntentFormatError(`${field} must be a 4-decimal price, got ${price}`);
  }
  return bp.toString();
}

/**
 * Derives the intent spec from a validated request body. This is the exact
 * derivation the canonical message signs — callers (API and tests) MUST go
 * through it so what is signed is what is sent on-chain.
 */
export function orderIntentSpec(req: OrderIntentRequest): OrderIntentSpec {
  if (req.order.kind !== "market" && req.order.kind !== "limit") {
    // post_only and any other kind are rejected upstream (A1 mapping lives in
    // services/txapi.ts); this is the last-resort guard for canonicalization.
    throw new IntentFormatError(`kind must be market|limit, got ${String(req.order.kind)}`);
  }
  if (!MARKET_SYMBOL.test(req.order.market)) {
    throw new IntentFormatError(`market must be a symbol like SOL-PERP, got ${req.order.market}`);
  }
  let limitPriceBp: string | null = null;
  if (req.order.kind === "limit") {
    if (req.order.limitPrice === undefined) throw new IntentFormatError("limit order requires limitPrice");
    limitPriceBp = priceToBp(req.order.limitPrice, "order.limitPrice");
  }
  if (!Number.isInteger(req.issuedAt)) throw new IntentFormatError("issuedAt must be unix seconds");
  return {
    policy: req.policy,
    agentKey: req.agentKey,
    market: req.order.market,
    side: req.order.side,
    notionalUsdCents: usdToCents(req.order.notionalUsd, "order.notionalUsd"),
    kind: req.order.kind,
    limitPriceBp,
    issuedAt: req.issuedAt,
    network: "mainnet-fork",
  };
}

/**
 * The canonical intent message: fixed field order, one labelled value per
 * line, domain-tagged and network-scoped. Text form (Solana off-chain message
 * convention) so wallets and agent SDKs sign plain UTF-8 bytes; every value is
 * validated newline-free above, so no field can inject a line.
 */
export function canonicalOrderIntent(spec: OrderIntentSpec): string {
  return [
    INTENT_DOMAIN,
    `policy:${spec.policy}`,
    `agent:${spec.agentKey}`,
    `market:${spec.market}`,
    `side:${spec.side}`,
    `notional_usd_cents:${spec.notionalUsdCents}`,
    `kind:${spec.kind}`,
    `limit_price_bp:${spec.limitPriceBp ?? "-"}`,
    `issued_at:${spec.issuedAt}`,
    `intent_ttl_seconds:${INTENT_TTL_SECONDS}`,
    `network:${spec.network}`,
  ].join("\n");
}

export function intentBytes(spec: OrderIntentSpec): Uint8Array {
  return new TextEncoder().encode(canonicalOrderIntent(spec));
}

/** Replay-cache key: the sha256 of the exact canonical bytes. */
export function intentCacheKey(spec: OrderIntentSpec): string {
  return `belay:intent:${createHash("sha256").update(intentBytes(spec)).digest("hex")}`;
}

/**
 * Replay-cache key for OWNER-ACTION canonical messages (kill/rescue/policy):
 * same discipline as intents — hash of the exact canonical bytes, so any
 * field difference (including issued_at) yields a distinct key.
 */
export function ownerActionCacheKey(canonicalMessage: string): string {
  return `belay:owner-action:${createHash("sha256").update(canonicalMessage, "utf8").digest("hex")}`;
}

// --- replay cache (60 s TTL; Redis SET NX EX per §9, memory fallback) ---------
export interface ReplayCache {
  /** true when the key was newly inserted; false = already seen (replay). */
  setIfAbsent(key: string, ttlSeconds: number): Promise<boolean>;
}

/** Redis down is fail-closed for risk-increasing builds (§10 Redis row). */
export class ReplayCacheUnavailable extends Error {}

/**
 * In-process cache with explicit expiry discipline: entries expire at
 * now + TTL, swept opportunistically on each call. Honest scope: per function
 * instance only — Vercel functions are multi-instance, so the production
 * binding is upstashReplayCache below; this fallback exists for tests and
 * single-instance lab runs and never claims cluster-wide replay protection.
 */
export function memoryReplayCache(now: () => number = Date.now): ReplayCache {
  const seen = new Map<string, number>();
  return {
    async setIfAbsent(key, ttlSeconds) {
      const current = now();
      for (const [k, expiresAt] of seen) {
        if (expiresAt <= current) seen.delete(k);
      }
      if (seen.has(key)) return false;
      seen.set(key, current + ttlSeconds * 1000);
      return true;
    },
  };
}

/**
 * Upstash REST binding: `SET key 1 EX ttl NX` sent in the DOCUMENTED wire
 * form — command args as path segments in Redis-protocol order
 * (/set/{key}/1/EX/{ttl}/NX; Upstash REST docs, "API Semantics"). Atomic
 * single-command insert; "OK" = first presentation, null = replayed.
 * Cache keys are `belay:<scope>:<sha256-hex>` — no `/`, no spaces — so the
 * path segments stay unambiguous without encoding.
 */
export function upstashReplayCache(url: string, token: string): ReplayCache {
  return {
    async setIfAbsent(key, ttlSeconds) {
      let res: Response;
      try {
        res = await fetch(`${url}/set/${key}/1/EX/${ttlSeconds}/NX`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        });
      } catch (cause) {
        throw new ReplayCacheUnavailable(`replay cache unreachable: ${String(cause)}`);
      }
      if (!res.ok) throw new ReplayCacheUnavailable(`replay cache returned ${res.status}`);
      const body = (await res.json()) as { result: string | null };
      return body.result === "OK";
    },
  };
}

// --- verification pipeline -----------------------------------------------------
export interface IntentDeps {
  /** On-chain policy read (allowlist + owner); null when absent/undecodable. */
  readPolicy(policyPda: string): Promise<PolicyRead | null>;
  now(): Date;
  replay: ReplayCache;
}

export type IntentDecision =
  | { ok: true; spec: OrderIntentSpec }
  | { ok: false; refusalReason: "UnauthorizedAgent"; details: Record<string, unknown> };

/**
 * S-1 shadow pipeline — local checks before RPC, cheapest first:
 * 1. ed25519 signature over the canonical bytes by the claimed agent key;
 * 2. agent ∈ the ON-CHAIN allowlist (Policy account decode);
 * 3. freshness: issuedAt within [now − 60 s, now + 5 s skew];
 * 4. replay: intent hash SET-NX in the 60 s TTL cache.
 * Every failure is the §6 S-1 outcome `UnauthorizedAgent` with a `stage`
 * detail distinguishing the leg.
 */
export async function verifyOrderIntent(
  deps: IntentDeps,
  spec: OrderIntentSpec,
  signatureBase64: string,
): Promise<IntentDecision> {
  // 1. Signature (local, no RPC).
  let signature: Uint8Array;
  let agentKeyBytes: Uint8Array;
  try {
    signature = new Uint8Array(Buffer.from(signatureBase64, "base64"));
    agentKeyBytes = new PublicKey(spec.agentKey).toBytes();
  } catch {
    return { ok: false, refusalReason: "UnauthorizedAgent", details: { stage: "signature", why: "malformed key or signature" } };
  }
  const valid = ed25519.verify(signature, intentBytes(spec), agentKeyBytes);
  if (!valid) {
    return { ok: false, refusalReason: "UnauthorizedAgent", details: { stage: "signature", why: "signature does not verify over the canonical intent" } };
  }

  // 2. On-chain allowlist.
  const policy = await deps.readPolicy(spec.policy);
  if (policy === null || !policy.agents.includes(spec.agentKey)) {
    return { ok: false, refusalReason: "UnauthorizedAgent", details: { stage: "allowlist", why: "agent key not in the on-chain allowlist" } };
  }

  // 3. 60 s freshness window (skew-tolerant on the future side).
  const nowSec = Math.floor(deps.now().getTime() / 1000);
  if (spec.issuedAt < nowSec - INTENT_TTL_SECONDS) {
    return { ok: false, refusalReason: "UnauthorizedAgent", details: { stage: "window", why: "intent expired outside the 60 s window" } };
  }
  if (spec.issuedAt > nowSec + INTENT_MAX_FUTURE_SKEW_SECONDS) {
    return { ok: false, refusalReason: "UnauthorizedAgent", details: { stage: "window", why: "issuedAt too far in the future" } };
  }

  // 4. Replay cache — the fresh intent's hash must be newly consumed.
  let fresh: boolean;
  try {
    fresh = await deps.replay.setIfAbsent(intentCacheKey(spec), INTENT_TTL_SECONDS);
  } catch (cause) {
    return {
      ok: false,
      refusalReason: "UnauthorizedAgent",
      details: { stage: "replay_cache", why: `fail-closed: replay cache unavailable (${String(cause)})` },
    };
  }
  if (!fresh) {
    return { ok: false, refusalReason: "UnauthorizedAgent", details: { stage: "replay", why: "intent already presented inside the window" } };
  }

  return { ok: true, spec };
}
