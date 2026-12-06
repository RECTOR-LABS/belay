// services/txapi.ts — the §8 transaction endpoint service (orders build/submit,
// delegate build, account GET/build, policy, rescue, kill). Pattern per Task 6:
// tested service with injected deps, thin Next routes over createTxApi().
// Every 200 body parses against its Task 2 Zod schema before it leaves; domain
// outcomes are HTTP-200 in-body refusals (§8.1) — only malformed input is 4xx;
// submit-edge infra failures are 502 UpstreamFatal (§6/§10 infra class).
//
// NOTHING in this plane signs: builds return UNSIGNED transactions; owner
// routes (policy/kill/rescue) verify the owner's ed25519 signature over a
// canonical action message (S-6 shadow), mirror the program's typed pre-checks,
// then hand the built transaction to the injected TxSubmitClient. The prod
// Helius binding forwards raw bytes and refuses unsigned ones (UpstreamFatal
// 502) — the fork-plane signing boundary (server-held lab owner key per
// rulings §B.1) or the FE two-phase flow lands before these endpoints carry
// live traffic; the contract tests stub the client exactly at that boundary.
// Secrets: env NAMES only (§1).
import { z } from "zod";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Buffer } from "node:buffer";
import { PublicKey, Transaction } from "@solana/web3.js";
import {
  authorityPda,
  decodePolicyAccount,
  GUARDIAN_PROGRAM_ID,
  heliusRpcClient,
  marketTail,
  traderAccountPda,
  traderAuthority,
  traderPositionAuthority,
  usdCents,
  buildAccountTx,
  buildCloseTx,
  buildDelegateTx,
  buildKillTx,
  buildOrderTx,
  buildPolicyActionTx,
  buildRevokeTx,
  RpcUnavailable,
  type MarketTail,
  type PolicyActionSpec,
  type PolicyRead,
  type RpcClient,
} from "./tx-build.ts";
import {
  INTENT_MAX_FUTURE_SKEW_SECONDS,
  INTENT_TTL_SECONDS,
  IntentFormatError,
  orderIntentSpec,
  ownerActionCacheKey,
  priceToBp,
  upstashReplayCache,
  verifyOrderIntent,
  type ReplayCache,
} from "./order-intent.ts";
import {
  UpstreamSubmitError,
  heliusTxSubmitClient,
  submitOrdersTx,
  submitRescueClose,
  type TxSubmitClient,
} from "./tx-submit.ts";
import { env } from "../shared/env.ts";
import { isUsd2dp } from "../shared/usd.ts";
import { Schemas, type PreflightCheck, type Receipt } from "../shared/schemas/api.ts";

export interface TxApiDeps {
  rpc: RpcClient;
  submit: TxSubmitClient;
  replay: ReplayCache;
  now(): Date;
}

/** Production binding: Helius RPC edge + Upstash replay cache, env names only. */
export function prodDeps(): TxApiDeps {
  const cfg = env();
  return {
    rpc: heliusRpcClient(cfg.SOLANA_RPC_ENDPOINT),
    submit: heliusTxSubmitClient(cfg.SOLANA_RPC_ENDPOINT),
    replay: upstashReplayCache(cfg.UPSTASH_REDIS_REST_URL, cfg.UPSTASH_REDIS_REST_TOKEN),
    now: () => new Date(),
  };
}

// --- request schemas (validation class §8.1(i); Task 2 owns response schemas) ---
const MARKET_SYMBOL = /^[A-Za-z0-9-]{1,24}$/;
// Malformed addresses must be a 400, never an unhandled PublicKey throw (500).
const PubkeyStr = z
  .string()
  .min(1)
  .refine((v) => {
    try {
      new PublicKey(v);
      return true;
    } catch {
      return false;
    }
  }, { message: "must be a valid base58 pubkey" });
const twoDecimals = (label: string) =>
  z.number().positive().refine(isUsd2dp, { message: `${label} must be a 2-decimal USD amount` });

const RopeRequest = z.object({
  // §3.2 ranges (the program's InvalidLimitArgs family): the §6 closed list has
  // no member for limit-arg violations, so range violations stay the validation
  // class and never invent a typed refusal.
  maxLeverage: z.number().int().min(1).max(20),
  markets: z.array(z.string().regex(MARKET_SYMBOL)).min(1).max(8),
  dailyLossLimitUsd: twoDecimals("dailyLossLimitUsd"),
  maxSlippageBp: z.number().int().min(0).max(500),
  autoCloseEnabled: z.boolean(),
});

const OrderBody = z.object({
  market: z.string().regex(MARKET_SYMBOL),
  side: z.enum(["Long", "Short"]),
  notionalUsd: twoDecimals("notionalUsd"),
  kind: z.enum(["market", "limit"]),
  limitPrice: z.number().positive().optional(),
});

const OrdersBuildRequest = z.object({
  policy: PubkeyStr,
  agentKey: PubkeyStr.optional(),
  owner: PubkeyStr.optional(),
  order: OrderBody,
  issuedAt: z.number().int().optional(),
  signature: z.string().min(1).optional(),
});

const DelegateBuildRequest = z.object({
  mode: z.enum(["delegate", "revoke"]),
  owner: PubkeyStr,
  rope: RopeRequest.optional(),
});

const AccountBuildRequest = z.object({ owner: PubkeyStr });

const PolicyRequest = z.object({
  action: z.enum(["addAgent", "revokeAgent", "setLimits", "setAutoClose", "rearm"]),
  policy: PubkeyStr,
  owner: PubkeyStr,
  ownerSignature: z.string().min(1),
  issuedAt: z.number().int(),
  agent: PubkeyStr.optional(),
  limits: RopeRequest.optional(),
  autoClose: z.boolean().optional(),
});

const RescueRequest = z.object({
  policy: PubkeyStr,
  kind: z.string().min(1), // only "close" passes the service gate (§8.1(i) otherwise)
  params: z.object({
    market: z.string().regex(MARKET_SYMBOL),
    maxSlippageBpOverride: z.number().int().min(0).max(500).optional(),
  }),
  owner: PubkeyStr,
  ownerSignature: z.string().min(1),
  issuedAt: z.number().int(),
});

const KillRequest = z.object({
  policy: PubkeyStr,
  owner: PubkeyStr,
  ownerSignature: z.string().min(1),
  issuedAt: z.number().int(),
});

// Exported for test discrimination (BERevokeFix Minor 1): the malformed-input
// classes must be assertable by Zod issue path+code, not just a bare 400.
// External behavior is unchanged — the handler's 400 contract stays as-is.
export const OrdersSubmitRequest = z.object({
  signedTxBase64: z.string().min(1),
  // §8.2's fixed receipt requires policyPda + kind, but §8's pinned submit
  // body is just {signedTxBase64} and the FE has no PDA source (StateResponse
  // carries none). So policyPda is optional here: empty/absent = the service
  // derives it server-side from the signed tx; a non-empty value must still
  // be a valid base58 pubkey and is asserted against the derived PDA in the
  // handler (mismatch → typed refusal, never a bare 400).
  policyPda: z
    .string()
    .optional()
    .refine((v) => {
      if (v === undefined || v === "") return true;
      try {
        new PublicKey(v);
        return true;
      } catch {
        return false;
      }
    }, { message: "must be a valid base58 pubkey" }),
  kind: z.string().min(1),
});

// --- canonical owner-action messages (S-6 shadow: the owner signs these in
// the wallet; the API verifies against the policy's ON-CHAIN owner_wallet,
// then enforces the same 60 s freshness + single-use replay discipline as
// order intents — a captured signature must not verify forever) ---------------
export function canonicalKillMessage(input: { policy: string; owner: string; issuedAt: number }): string {
  return `belay-kill-v1\npolicy:${input.policy}\nowner:${input.owner}\nissued_at:${input.issuedAt}\nnetwork:mainnet-fork`;
}

export function canonicalRescueMessage(input: { policy: string; owner: string; market: string; issuedAt: number }): string {
  return `belay-rescue-v1\nkind:close\npolicy:${input.policy}\nowner:${input.owner}\nmarket:${input.market}\nissued_at:${input.issuedAt}\nnetwork:mainnet-fork`;
}

/** args = stable-key canonical JSON of the action's parameters. */
export function canonicalPolicyMessage(input: {
  action: string;
  policy: string;
  owner: string;
  args: Record<string, unknown>;
  issuedAt: number;
}): string {
  return [
    "belay-policy-v1",
    `action:${input.action}`,
    `policy:${input.policy}`,
    `owner:${input.owner}`,
    `args:${canonicalJson(input.args)}`,
    `issued_at:${input.issuedAt}`,
    "network:mainnet-fork",
  ].join("\n");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** ed25519 verify against the expected owner key; malformed inputs → false. */
function verifyOwnerSignature(message: string, signatureBase64: string, ownerKey: string): boolean {
  try {
    return ed25519.verify(
      new Uint8Array(Buffer.from(signatureBase64, "base64")),
      new TextEncoder().encode(message),
      new Uint8Array(new PublicKey(ownerKey).toBytes()),
    );
  } catch {
    return false;
  }
}

type OwnerActionGate = Response | null;

/**
 * S-6 shadow auth for owner actions: signature + owner binding → 60 s
 * freshness window (same skew bound as order intents) → single-use replay
 * consumption keyed on the canonical message hash. Null = verified fresh;
 * a Response = the typed in-body refusal to return. Freshness/replay failures
 * are `OwnerOnly` (the S-6 family — the signature is not a usable
 * authorization outside the window), with the leg named in details.stage.
 */
async function ownerActionGate(
  deps: TxApiDeps,
  input: { message: string; ownerSignature: string; expectedOwner: string; claimedOwner: string; issuedAt: number },
): Promise<OwnerActionGate> {
  const valid = verifyOwnerSignature(input.message, input.ownerSignature, input.expectedOwner);
  if (!valid || input.claimedOwner !== input.expectedOwner) {
    return refusal("OwnerOnly", { stage: "signature_or_owner" });
  }
  const nowSec = Math.floor(deps.now().getTime() / 1000);
  if (input.issuedAt < nowSec - INTENT_TTL_SECONDS) {
    return refusal("OwnerOnly", { stage: "window", why: "action signature expired outside the 60 s window" });
  }
  if (input.issuedAt > nowSec + INTENT_MAX_FUTURE_SKEW_SECONDS) {
    return refusal("OwnerOnly", { stage: "window", why: "issuedAt too far in the future" });
  }
  let fresh: boolean;
  try {
    fresh = await deps.replay.setIfAbsent(ownerActionCacheKey(input.message), INTENT_TTL_SECONDS);
  } catch (cause) {
    return refusal("OwnerOnly", { stage: "replay_cache", why: `fail-closed: replay cache unavailable (${String(cause)})` });
  }
  if (!fresh) {
    return refusal("OwnerOnly", { stage: "replay", why: "action signature already presented inside the window" });
  }
  return null;
}

/** Maps infra-class RPC failures to 502 UpstreamFatal; rethrows the rest. */
function infraGuard<Arg>(handler: (arg: Arg) => Promise<Response>): (arg: Arg) => Promise<Response> {
  return async (arg) => {
    try {
      return await handler(arg);
    } catch (cause) {
      if (cause instanceof RpcUnavailable) return upstreamFatal(cause.message);
      throw cause;
    }
  };
}

// --- response helpers ----------------------------------------------------------
function jsonResponse(schema: { parse(value: unknown): unknown }, body: unknown, status = 200): Response {
  return Response.json(schema.parse(body), { status });
}

function refusal(refusalReason: string, details?: Record<string, unknown>): Response {
  return jsonResponse(Schemas.domainRefusal, {
    outcome: "refused",
    refusalReason,
    ...(details === undefined ? {} : { details }),
  });
}

function badRequest(detail: string): Response {
  return Response.json({ error: "bad_request", detail }, { status: 400 });
}

function policyNotFound(policy: string): Response {
  return Response.json({ error: "policy_not_found", detail: policy }, { status: 404 });
}

function upstreamFatal(detail: string): Response {
  // Infra class (§10), NOT §8.1(ii): an edge failure is not product data.
  return Response.json({ error: "UpstreamFatal", detail }, { status: 502 });
}

function check(checkName: string, passed: boolean, detail: string): PreflightCheck {
  return { check: checkName, passed, detail };
}

// --- chain reads through the injected RPC edge -----------------------------------
async function readPolicy(rpc: RpcClient, policy: string): Promise<PolicyRead | null> {
  const info = await rpc.getAccountInfoBase64(policy);
  if (info === null) return null;
  return decodePolicyAccount(Buffer.from(info.data, "base64"));
}

async function readTrader(
  rpc: RpcClient,
  owner: string,
): Promise<{ authority: string | null; positionAuthority: string | null }> {
  const info = await rpc.getAccountInfoBase64(traderAccountPda(owner));
  if (info === null) return { authority: null, positionAuthority: null };
  const data = Buffer.from(info.data, "base64");
  return { authority: traderAuthority(data), positionAuthority: traderPositionAuthority(data) };
}

function resolveMarkets(symbols: string[]): MarketTail[] | null {
  const tails: MarketTail[] = [];
  for (const symbol of symbols) {
    const tail = marketTail(symbol);
    if (tail === null) return null; // unknown symbol → validation class
    tails.push(tail);
  }
  return tails;
}

// --- service factory --------------------------------------------------------------
export function createTxApi(deps: TxApiDeps) {
  async function submitGuarded(pending: Promise<Receipt>): Promise<Response> {
    try {
      return jsonResponse(Schemas.receipt, await pending);
    } catch (cause) {
      if (cause instanceof UpstreamSubmitError) return upstreamFatal(cause.message);
      throw cause;
    }
  }

  /** Builder-catch helper: infra → 502 via throw; validation-shaped → 400. */
  function buildFailure(label: string, cause: unknown): Response {
    if (cause instanceof RpcUnavailable) throw cause; // infraGuard → 502 UpstreamFatal
    return badRequest(`${label} build failed: ${String(cause)}`);
  }

  const api = {
    /** GET /api/account?authority= — trader-account state by authority (§8). */
    async accountGet(authority: string): Promise<Response> {
      if (authority.length === 0) return badRequest("authority query parameter is required");
      try {
        new PublicKey(authority);
      } catch {
        return badRequest("authority must be a valid base58 pubkey");
      }
      const trader = await readTrader(deps.rpc, authority);
      if (trader.authority === null) return refusal("NoTraderAccount", { authority });
      const body = {
        authority,
        traderAccount: traderAccountPda(authority),
        positionAuthority: trader.positionAuthority,
        delegated: trader.positionAuthority === authorityPda(authority),
        asOf: { at: deps.now().toISOString() },
      };
      return jsonResponse(Schemas.account, body);
    },

    /** POST /api/account/build — unsigned Phoenix trader-account creation tx. */
    async accountBuild(body: unknown): Promise<Response> {
      const parsed = AccountBuildRequest.safeParse(body);
      if (!parsed.success) return badRequest("body must be {owner}");
      const owner = parsed.data.owner;
      const trader = await readTrader(deps.rpc, owner);
      // §6 build guard: no existing Phoenix trader account for the authority.
      if (trader.authority !== null) return refusal("TraderAccountExists", { traderAccount: traderAccountPda(owner) });
      let built;
      try {
        built = await buildAccountTx(deps.rpc, owner);
      } catch (cause) {
        return buildFailure("account", cause);
      }
      return jsonResponse(Schemas.accountBuild, {
        transactionBase64: built.transactionBase64,
        preflightChecks: [
          check("trader_account_absent", true, "no Phoenix trader account exists for this authority"),
          check("phoenix_creation_ix", true, "rise SDK CreateTraderAccount over the derived trader PDA"),
          check("blockhash_recent", true, `recent blockhash ${built.blockhash} fetched for wallet signing`),
        ],
        signers: [owner],
      });
    },

    /** POST /api/delegate/build — create_policy_and_delegate / revoke_delegation. */
    async delegateBuild(body: unknown): Promise<Response> {
      const parsed = DelegateBuildRequest.safeParse(body);
      if (!parsed.success) return badRequest(`delegate build rejected: ${parsed.error.issues[0]?.message ?? "malformed body"}`);
      const owner = parsed.data.owner;
      const trader = await readTrader(deps.rpc, owner);

      if (parsed.data.mode === "delegate") {
        const rope = parsed.data.rope;
        if (rope === undefined) return badRequest("delegate mode requires rope (contract §7B: one atomic tx)");
        const markets = resolveMarkets(rope.markets);
        if (markets === null) return badRequest(`unknown market symbol in rope: ${rope.markets.join(", ")}`);

        // §3.1 checks in program order (A2): account → authority → delegation.
        if (trader.authority === null) return refusal("NoTraderAccount", { traderAccount: traderAccountPda(owner) });
        if (trader.authority !== owner) {
          return refusal("UnauthorizedAgent", { stage: "trader_authority", why: "claimed owner is not the trader account authority (S-5)" });
        }
        if (trader.positionAuthority !== null) return refusal("AlreadyDelegated", { positionAuthority: trader.positionAuthority });

        let built;
        try {
          built = await buildDelegateTx(deps.rpc, owner, rope, markets);
        } catch (cause) {
          return buildFailure("delegate", cause);
        }
        return jsonResponse(Schemas.delegateBuild, {
          transactionBase64: built.transactionBase64,
          preflightChecks: [
            check("trader_authority_is_owner", true, "trader account authority equals the claimed owner (S-5)"),
            check("no_position_authority", true, "seat unset — no existing mandate to double (§3.1)"),
            check("rope_within_program_limits", true, "max_leverage 1..20, slippage ≤500bp, allowlist 1..8 (§3.2)"),
            check("auto_close_default", true, "program arms with auto_close off (O-3); toggle via setAutoClose"),
            check("blockhash_recent", true, `recent blockhash ${built.blockhash} fetched for wallet signing`),
          ],
          signers: [owner],
        });
      }

      // revoke (§3.8): position_authority must already be the authority PDA.
      if (trader.positionAuthority !== authorityPda(owner)) {
        return refusal("NotDelegated", { positionAuthority: trader.positionAuthority });
      }
      let built;
      try {
        built = await buildRevokeTx(deps.rpc, owner);
      } catch (cause) {
        return buildFailure("revoke", cause); // RPC outage → 502, never a 500
      }
      return jsonResponse(Schemas.delegateBuild, {
        transactionBase64: built.transactionBase64,
        preflightChecks: [
          check("delegation_present", true, "position_authority is the belt authority PDA (§3.8)"),
          check("blockhash_recent", true, `recent blockhash ${built.blockhash} fetched for wallet signing`),
        ],
        signers: [owner],
      });
    },

    /**
     * POST /api/orders/build — risk-increasing build behind the S-1 shadow:
     * agent path = signed canonical order-intent (signature → on-chain
     * allowlist → 60 s window → replay cache); owner path = wallet-session
     * context (§8 row).
     */
    async ordersBuild(body: unknown): Promise<Response> {
      // A1 gate BEFORE any schema/auth work: post_only is mapped PRE-chain to a
      // typed outcome and never reaches the program.
      if (rawOrderKind(body) === "post_only") {
        return refusal("SlippageBandExceeded", {
          mappedAbort: "InvalidLimitArgs",
          why: "post_only is not expressible on the delegated IOC-only surface (ruling A1); the program aborts InvalidLimitArgs — mapped here, no transaction built",
        });
      }
      const parsed = OrdersBuildRequest.safeParse(body);
      if (!parsed.success) return badRequest(`order build rejected: ${parsed.error.issues[0]?.message ?? "malformed body"}`);
      const { policy, order } = parsed.data;
      const owner = parsed.data.owner;
      const agentKey = parsed.data.agentKey;
      if ((owner === undefined) === (agentKey === undefined)) {
        return badRequest("provide exactly one caller: owner (wallet session) or agentKey + issuedAt + signature (signed order intent)");
      }

      let signer: string;
      let authCheck: PreflightCheck;
      if (owner !== undefined) {
        signer = owner;
        authCheck = check("caller_session_context", true, "owner build carries the wallet-session context (§8)");
      } else {
        if (parsed.data.issuedAt === undefined || parsed.data.signature === undefined) {
          return badRequest("agent builds require issuedAt and signature over the canonical order intent");
        }
        let spec;
        try {
          spec = orderIntentSpec({ policy, agentKey: agentKey as string, order, issuedAt: parsed.data.issuedAt });
        } catch (cause) {
          if (cause instanceof IntentFormatError) return badRequest(cause.message);
          throw cause;
        }
        const decision = await verifyOrderIntent(
          { readPolicy: (p) => readPolicy(deps.rpc, p), now: deps.now, replay: deps.replay },
          spec,
          parsed.data.signature,
        );
        if (!decision.ok) return refusal(decision.refusalReason, decision.details);
        signer = spec.agentKey;
        authCheck = check(
          "caller_signature_verified",
          true,
          "ed25519 intent signature verified against the on-chain allowlist with the 60 s replay window (S-1 shadow)",
        );
      }

      // §3.9 build-surfaced checks in table order (A2): delegation (3) → market
      // allowlist (7); baseline/tripwire/loss/caps/band run on-chain at order
      // time, never substituted by API reads.
      const tail = marketTail(order.market);
      if (tail === null) return badRequest(`unknown market symbol: ${order.market}`);
      const policyRead = await readPolicy(deps.rpc, policy);
      if (policyRead === null) return refusal("UnauthorizedAgent", { stage: "allowlist", why: "policy account absent" });
      const trader = await readTrader(deps.rpc, policyRead.ownerWallet);
      if (trader.positionAuthority !== authorityPda(policyRead.ownerWallet)) {
        return refusal("NotDelegated", { traderAccount: traderAccountPda(policyRead.ownerWallet) });
      }
      if (!policyRead.markets.includes(tail.orderbook)) return refusal("MarketNotAllowed", { market: order.market });

      let built;
      try {
        built = await buildOrderTx(deps.rpc, signer, {
          owner: policyRead.ownerWallet,
          market: tail,
          side: order.side,
          kind: order.kind,
          limitPriceBp: order.kind === "limit" && order.limitPrice !== undefined ? priceToBp(order.limitPrice, "order.limitPrice") : null,
          notionalUsdCents: usdCents(order.notionalUsd),
        });
      } catch (cause) {
        return buildFailure("order", cause);
      }
      return jsonResponse(Schemas.ordersBuild, {
        transactionBase64: built.transactionBase64,
        preflightChecks: [
          authCheck,
          check("delegation_present", true, "trader position_authority is the belt authority PDA (§3.9 check 3)"),
          check("market_allowlisted", true, `${order.market} is in the on-chain rope allowlist (§3.9 check 7)`),
          check("blockhash_recent", true, `recent blockhash ${built.blockhash} fetched for wallet signing`),
        ],
        signers: [signer],
      });
    },

    /** POST /api/orders/submit — Helius submit edge, §8.2 receipt (never filled). */
    async ordersSubmit(body: unknown): Promise<Response> {
      const parsed = OrdersSubmitRequest.safeParse(body);
      if (!parsed.success) return badRequest("body must be {signedTxBase64, policyPda?, kind}");
      // Local shape gate before the edge: undecodable bytes / unsigned tx are
      // malformed input (§8.1(i)), never a broadcast attempt.
      let tx: Transaction;
      let signatureCount: number;
      try {
        tx = Transaction.from(Buffer.from(parsed.data.signedTxBase64, "base64"));
        signatureCount = tx.signatures.length;
      } catch {
        return badRequest("signedTxBase64 does not decode as a Solana transaction");
      }
      if (signatureCount === 0) return badRequest("transaction carries no signatures — nothing to broadcast");

      // Server-side policy PDA (revoke-control precedent): the FE has no PDA
      // source, so empty/absent derives from the tx's own Guardian
      // instruction — the same program-side derivation the kill path applies
      // internally via policyPda(owner) — and a supplied value is asserted
      // against it. Nothing guessed reaches the receipt (§8.1).
      const derived = policyPdaFromTx(tx);
      const supplied = parsed.data.policyPda;
      let resolvedPolicyPda: string;
      if (supplied !== undefined && supplied !== "") {
        if (derived !== null && supplied !== derived) {
          return refusal("UnauthorizedAgent", {
            stage: "policy_pda_mismatch",
            supplied,
            derived,
            why: "supplied policyPda is not the policy account the signed transaction targets",
          });
        }
        resolvedPolicyPda = supplied;
      } else if (derived !== null) {
        resolvedPolicyPda = derived;
      } else {
        return badRequest("policyPda is required when the transaction carries no Guardian instruction to derive it from");
      }
      try {
        const receipt = await submitOrdersTx(deps, {
          signedTxBase64: parsed.data.signedTxBase64,
          policyPda: resolvedPolicyPda,
          kind: parsed.data.kind,
          checks: [
            check("signature_present", true, `transaction decodes with ${signatureCount} signature(s)`),
            ...(supplied !== undefined && supplied !== ""
              ? []
              : [check("policy_pda_derived", true, `policy PDA derived from the signed transaction: ${resolvedPolicyPda}`)]),
            check("rpc_accepted", true, "raw transaction accepted by the submit edge (outcome pending until confirmation)"),
          ],
        });
        return jsonResponse(Schemas.receipt, receipt);
      } catch (cause) {
        if (cause instanceof UpstreamSubmitError) return upstreamFatal(cause.message);
        throw cause;
      }
    },

    /** POST /api/policy — owner-signed transition (§8 actions; S-6 shadow). */
    async policy(body: unknown): Promise<Response> {
      const parsed = PolicyRequest.safeParse(body);
      if (!parsed.success) return badRequest(`policy request rejected: ${parsed.error.issues[0]?.message ?? "malformed body"}`);
      const { action, policy, owner, ownerSignature } = parsed.data;
      const policyRead = await readPolicy(deps.rpc, policy);
      if (policyRead === null) return policyNotFound(policy);

      const args: Record<string, unknown> =
        action === "addAgent" || action === "revokeAgent"
          ? { agent: parsed.data.agent }
          : action === "setLimits"
            ? { limits: parsed.data.limits }
            : action === "setAutoClose"
              ? { enabled: parsed.data.autoClose }
              : {};
      const message = canonicalPolicyMessage({ action, policy, owner, args, issuedAt: parsed.data.issuedAt });
      const gate = await ownerActionGate(deps, {
        message,
        ownerSignature: ownerSignature,
        expectedOwner: policyRead.ownerWallet,
        claimedOwner: owner,
        issuedAt: parsed.data.issuedAt,
      });
      if (gate !== null) return gate;

      // Per-action pre-checks mirroring the program (A11-typed outcomes only).
      let actionSpec: PolicyActionSpec;
      switch (action) {
        case "addAgent": {
          if (parsed.data.agent === undefined) return badRequest("addAgent requires agent");
          if (policyRead.agents.includes(parsed.data.agent)) {
            return refusal("AlreadyDelegated", { stage: "agent_already_recorded", agent: parsed.data.agent });
          }
          if (policyRead.agents.length >= 8) return badRequest("agents allowlist is full (MAX_AGENTS = 8)");
          actionSpec = { action, agent: parsed.data.agent };
          break;
        }
        case "revokeAgent": {
          if (parsed.data.agent === undefined) return badRequest("revokeAgent requires agent");
          if (!policyRead.agents.includes(parsed.data.agent)) {
            return refusal("UnauthorizedAgent", { stage: "agent_absent", agent: parsed.data.agent });
          }
          actionSpec = { action, agent: parsed.data.agent };
          break;
        }
        case "setLimits": {
          if (parsed.data.limits === undefined) return badRequest("setLimits requires limits");
          const markets = resolveMarkets(parsed.data.limits.markets);
          if (markets === null) return badRequest(`unknown market symbol in limits: ${parsed.data.limits.markets.join(", ")}`);
          actionSpec = { action, limits: { rope: parsed.data.limits, markets } };
          break;
        }
        case "setAutoClose": {
          if (parsed.data.autoClose === undefined) return badRequest("setAutoClose requires autoClose");
          actionSpec = { action, autoClose: parsed.data.autoClose };
          break;
        }
        case "rearm": {
          if (policyRead.tripState === "armed") return refusal("ConditionNotMet", { stage: "already_armed", tripState: policyRead.tripState });
          actionSpec = { action };
          break;
        }
      }

      let built;
      try {
        built = await buildPolicyActionTx(deps.rpc, owner, actionSpec);
      } catch (cause) {
        return buildFailure("policy action", cause);
      }
      return submitGuarded(
        submitOrdersTx(deps, {
          signedTxBase64: built.transactionBase64,
          policyPda: policy,
          kind: action,
          checks: [check("owner_verified", true, "owner signature verified against the on-chain owner_wallet (S-6 shadow)")],
        }),
      );
    },

    /** POST /api/rescue — close ONLY; top-up is never an endpoint (§8.1(i)). */
    async rescue(body: unknown): Promise<Response> {
      // §8: a position_authority cannot deposit — a top-up renders as a direct
      // owner→Phoenix transaction hint, owner-signed outside the guardian, so
      // any non-close kind is malformed input for this plane.
      if (rawKind(body) !== null && rawKind(body) !== "close") {
        return Response.json({ error: "rescue_kind_unsupported", detail: rawKind(body) }, { status: 422 });
      }
      const parsed = RescueRequest.safeParse(body);
      if (!parsed.success) return badRequest("body must be {policy, kind: close, params, owner, ownerSignature}");
      const { policy, owner, ownerSignature, params } = parsed.data;

      const policyRead = await readPolicy(deps.rpc, policy);
      if (policyRead === null) return policyNotFound(policy);
      const gate = await ownerActionGate(deps, {
        message: canonicalRescueMessage({ policy, owner, market: params.market, issuedAt: parsed.data.issuedAt }),
        ownerSignature,
        expectedOwner: policyRead.ownerWallet,
        claimedOwner: owner,
        issuedAt: parsed.data.issuedAt,
      });
      if (gate !== null) return gate;

      const tail = marketTail(params.market);
      if (tail === null) return badRequest(`unknown market symbol: ${params.market}`);
      if (!policyRead.markets.includes(tail.orderbook)) return refusal("MarketNotAllowed", { market: params.market });

      const trader = await readTrader(deps.rpc, policyRead.ownerWallet);
      if (trader.positionAuthority !== authorityPda(policyRead.ownerWallet)) {
        return refusal("NotDelegated", { traderAccount: traderAccountPda(policyRead.ownerWallet) });
      }
      // §3.10: the override is bounded by the policy's own max_slippage_bp.
      const override =
        params.maxSlippageBpOverride === undefined ? null : Math.min(params.maxSlippageBpOverride, policyRead.maxSlippageBp);
      let built;
      try {
        built = await buildCloseTx(deps.rpc, owner, policyRead.ownerWallet, { market: tail, maxSlippageBpOverride: override });
      } catch (cause) {
        return buildFailure("rescue", cause);
      }
      try {
        const landing = await submitRescueClose(deps, {
          signedTxBase64: built.transactionBase64,
          readTripState: async () => {
            const fresh = await readPolicy(deps.rpc, policy);
            return fresh === null ? null : fresh.tripState;
          },
        });
        return jsonResponse(Schemas.rescue, landing);
      } catch (cause) {
        if (cause instanceof UpstreamSubmitError) return upstreamFatal(cause.message);
        throw cause;
      }
    },

    /** POST /api/kill — Owner-only in the body (§3.7 S-2 amendment). */
    async kill(body: unknown): Promise<Response> {
      const parsed = KillRequest.safeParse(body);
      if (!parsed.success) return badRequest("body must be {policy, owner, ownerSignature}");
      const { policy, owner, ownerSignature } = parsed.data;
      const policyRead = await readPolicy(deps.rpc, policy);
      if (policyRead === null) return policyNotFound(policy);

      const gate = await ownerActionGate(deps, {
        message: canonicalKillMessage({ policy, owner, issuedAt: parsed.data.issuedAt }),
        ownerSignature,
        expectedOwner: policyRead.ownerWallet,
        claimedOwner: owner,
        issuedAt: parsed.data.issuedAt,
      });
      if (gate !== null) return gate;
      if (policyRead.tripState === "killed") return refusal("ConditionNotMet", { stage: "already_killed", tripState: policyRead.tripState });

      let built;
      try {
        built = await buildKillTx(deps.rpc, owner);
      } catch (cause) {
        return buildFailure("kill", cause);
      }
      return submitGuarded(
        submitOrdersTx(deps, {
          signedTxBase64: built.transactionBase64,
          policyPda: policy,
          kind: "kill",
          checks: [
            check("owner_verified", true, "owner signature verified against the on-chain owner_wallet (S-6 shadow)"),
            check("trip_state_alive", true, "trip_state is not killed — kill transition legal (§3.7)"),
          ],
        }),
      );
    },
  };

  // Uniform infra classification: an RPC-unavailable throw from any guard
  // read or builder becomes 502 UpstreamFatal (§10), never a 500 or a 400.
  return {
    accountGet: infraGuard(api.accountGet),
    accountBuild: infraGuard(api.accountBuild),
    delegateBuild: infraGuard(api.delegateBuild),
    ordersBuild: infraGuard(api.ordersBuild),
    ordersSubmit: infraGuard(api.ordersSubmit),
    policy: infraGuard(api.policy),
    rescue: infraGuard(api.rescue),
    kill: infraGuard(api.kill),
  };
}

/** Reads the raw order kind off an unvalidated body (pre-schema A1 gate). */
function rawOrderKind(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("order" in body)) return null;
  const order = body.order;
  if (typeof order !== "object" || order === null || !("kind" in order)) return null;
  return typeof order.kind === "string" ? order.kind : null;
}

/** Reads the raw rescue kind off an unvalidated body (pre-schema gate). */
function rawKind(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("kind" in body)) return null;
  return typeof body.kind === "string" ? body.kind : null;
}

/**
 * Canonical policy PDA for a submitted transaction: every Guardian
 * instruction pins its policy account at index 1 (the owner at 0) —
 * create_policy_and_delegate, revoke_delegation, order, kill and the policy
 * actions all build it as policyPda(owner) inside tx-build. Reading it off
 * the signed instruction is that same program-side derivation applied to the
 * bytes the client actually broadcast, so the receipt never trusts a client
 * claim. null when the tx carries no Guardian instruction.
 */
function policyPdaFromTx(tx: Transaction): string | null {
  for (const ix of tx.instructions) {
    if (ix.programId.toBase58() === GUARDIAN_PROGRAM_ID) {
      const policy = ix.keys[1];
      return policy === undefined ? null : policy.pubkey.toBase58();
    }
  }
  return null;
}
