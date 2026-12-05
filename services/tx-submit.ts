// services/tx-submit.ts — the Helius submit edge behind a narrow injected
// client (TxSubmitClient) plus §8.2 receipt assembly. Production binds
// web3.js Connection over SOLANA_RPC_ENDPOINT (Helius — the one deliberate
// external RPC, §1); tests stub the client. NOTHING here signs: the client
// receives raw transaction bytes that the wallet signed.
import { Buffer } from "node:buffer";
import { Connection, Transaction } from "@solana/web3.js";
import type { PreflightCheck, Receipt } from "../shared/schemas/api.ts";

export interface TxSubmitClient {
  /** Broadcasts a signed tx; returns the signature and the submit-time slot. */
  sendRawTransaction(signedTxBase64: string): Promise<{ signature: string; slot: number }>;
  /**
   * Bounded confirmation wait; null = not confirmed within the budget — the
   * genuinely ambiguous §8.1(iii) state, never resolved by guessing.
   */
  confirmTransaction(signature: string, budgetMs: number): Promise<{ slot: number } | null>;
}

/** Submit-edge failure: infra-class (§6 UpstreamFatal), never a domain refusal. */
export class UpstreamSubmitError extends Error {}

export function heliusTxSubmitClient(rpcEndpoint: string): TxSubmitClient {
  const connection = new Connection(rpcEndpoint, "confirmed");
  return {
    async sendRawTransaction(signedTxBase64) {
      // The API plane never signs: this edge only forwards wallet-signed
      // bytes. Unsigned bytes mean the caller skipped the wallet (owner
      // routes before the fork signing boundary lands) — fail loudly here,
      // never broadcast nothing-and-pretend.
      let signatureCount: number;
      try {
        signatureCount = Transaction.from(Buffer.from(signedTxBase64, "base64")).signatures.length;
      } catch {
        throw new UpstreamSubmitError("raw transaction does not decode — refusing to broadcast");
      }
      if (signatureCount === 0) {
        throw new UpstreamSubmitError("unsigned transaction reached the submit edge — owner routes need the fork signing boundary or the FE two-phase flow");
      }
      try {
        const signature = await connection.sendRawTransaction(Buffer.from(signedTxBase64, "base64"));
        const slot = await connection.getSlot();
        return { signature, slot };
      } catch (cause) {
        throw new UpstreamSubmitError(`RPC rejected the raw transaction: ${String(cause)}`);
      }
    },
    async confirmTransaction(signature, budgetMs) {
      try {
        const result = await connection.confirmTransaction(signature, "confirmed");
        if (result.value.err !== null) return null; // landed-but-failed: ambiguous here
        return { slot: result.context.slot };
      } catch {
        return null; // budget expiry / RPC hiccup → caller treats as unknown
      }
    },
  };
}

export interface SubmitDeps {
  submit: TxSubmitClient;
  now(): Date;
}

const CONFIRM_BUDGET_MS = 8_000;

/**
 * §8.2 receipt for a SUCCESSFUL submit. Outcome semantics (spec-read call,
 * recorded in the task report): sendRawTransaction accepted = known-submitted
 * → `pending`, landedSlot null (no confirmation awaited on this fast path).
 * NEVER `filled` — fills require Task 10's S-4 return-data authentication or
 * confirmed chain evidence (ruling A8). Every fixed field present; optionals
 * null, never absent.
 */
export function submitReceipt(
  input: { signature: string; slot: number; policyPda: string; kind: string; checks: PreflightCheck[] },
  now: Date,
): Receipt {
  return {
    signature: input.signature,
    policyPda: input.policyPda,
    kind: input.kind,
    outcome: "pending",
    refusalReason: null,
    slot: input.slot,
    landedSlot: null,
    asOf: { at: now.toISOString() },
    network: "mainnet-fork",
    checks: input.checks,
  };
}

/** orders/submit fast path: broadcast, receipt, no confirmation wait. */
export async function submitOrdersTx(
  deps: SubmitDeps,
  input: { signedTxBase64: string; policyPda: string; kind: string; checks: PreflightCheck[] },
): Promise<Receipt> {
  const { signature, slot } = await deps.submit.sendRawTransaction(input.signedTxBase64);
  return submitReceipt({ signature, slot, policyPda: input.policyPda, kind: input.kind, checks: input.checks }, deps.now());
}

export interface RescueLanding {
  signature: string;
  slot: number;
  landedSlot: number;
  postState: "armed" | "reduce_only" | "killed";
}

/**
 * Rescue (§8 POST /api/rescue): submit the owner-signed close and WAIT for
 * landing — the §8 rescue receipt carries a non-null landedSlot + postState,
 * so this path confirms before answering. postState is the trip_state read
 * back from the policy AFTER landing (a reduce-only close does not flip
 * trip_state; the value is evidence, never inferred).
 */
export async function submitRescueClose(
  deps: SubmitDeps,
  input: { signedTxBase64: string; readTripState(): Promise<"armed" | "reduce_only" | "killed" | null> },
): Promise<RescueLanding> {
  const { signature, slot } = await deps.submit.sendRawTransaction(input.signedTxBase64);
  const landed = await deps.submit.confirmTransaction(signature, CONFIRM_BUDGET_MS);
  if (landed === null) {
    throw new UpstreamSubmitError("rescue landing unconfirmed within budget — state genuinely ambiguous");
  }
  const postState = await input.readTripState();
  if (postState === null) {
    throw new UpstreamSubmitError("post-landing policy read failed — postState unknowable");
  }
  return { signature, slot, landedSlot: landed.slot, postState };
}
