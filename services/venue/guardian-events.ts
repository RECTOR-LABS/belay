// services/venue/guardian-events.ts — IDL-true Guardian event decoding for
// the fork log path. The Guardian program emits via Anchor `emit!` (8 sites
// in program/programs/guardian/src — Refusal order.rs:140, Tripped
// kill.rs:44, …; zero `msg!`), so real fork logs carry
// `Program data: <base64>` lines. Decoding uses the Anchor BorshCoder over
// program/target/idl/guardian.json — the same authority as
// tests/guardian/harness.ts (parseGuardianEvents :361-371 / decodedEvents
// :731-732). Undecodable payloads surface raw (§7.3), never coerced.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BorshCoder } from "@coral-xyz/anchor";
import { RefusalReason, TripState } from "../../shared/schemas/enums.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
// Committed copy of the program IDL (program/target/ is gitignored build
// output — a fresh clone has no target/). Regenerate this file whenever the
// program's events change (re-copy from program/target/idl/guardian.json
// after an anchor build); Tasks 5/9 carry the same pointer.
const IDL_PATH = join(HERE, "idl", "guardian.json");

// Minimal structural view of the IDL pieces this module reads.
interface RawIdl {
  events: { name: string; discriminator: number[] }[];
  types: { name: string; type: { variants?: { name: string }[] } }[];
}

let cached: {
  coder: BorshCoder;
  refusalReasons: string[];
  tripKinds: string[];
} | null = null;

function guardian(): { coder: BorshCoder; refusalReasons: string[]; tripKinds: string[] } {
  if (!cached) {
    const idl = JSON.parse(readFileSync(IDL_PATH, "utf8")) as RawIdl;
    const variantNames = (typeName: string): string[] =>
      idl.types.find((t) => t.name === typeName)?.type.variants?.map((v) => v.name) ?? [];
    cached = {
      coder: new BorshCoder(idl as never),
      // A11: the on-chain variant order is the IDL's own order (append-only,
      // lockstep with harness REFUSAL_REASONS) — NOT the §6 closed enum's
      // order, which is a wider API-plane list.
      refusalReasons: variantNames("RefusalReason"),
      tripKinds: variantNames("TripKind"),
    };
  }
  return cached;
}

export interface GuardianDecodedEvent {
  name: string;
  data: Record<string, unknown>;
}

/** Decode one `Program data: <base64>` log line; null for any other line. */
export function decodeGuardianEventLine(line: string): GuardianDecodedEvent | null {
  if (!line.startsWith("Program data: ")) return null;
  const event = guardian().coder.events.decode(line.slice("Program data: ".length));
  if (!event) return null;
  return { name: event.name, data: event.data as Record<string, unknown> };
}

// Anchor decodes borsh enums as { VariantName: payload } (or a plain string
// for some coder versions) — unwrap to the variant name. Exported for the
// §4 materializer (services/ingest/materialize.ts) so the wire-normalization
// convention stays single-sourced here.
export function unwrapEnum(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1) return keys[0];
  }
  return null;
}

export function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value && typeof value === "object") {
    const n = Number(value); // BN exposes valueOf
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Map a decoded Guardian event to its honest fan-out payload. Refusal
 * reasons validate against the §6 closed enum (an on-chain variant outside
 * it — or an unknown index — surfaces as Unparsed-raw, never coerced);
 * Tripped kind maps onto the §4 TripState enum. `policyPda` is the tracked
 * subscription's policy (the IDL Refusal event carries no policy field —
 * context, not event data).
 */
/**
 * Anchor decodes `pubkey` fields to PublicKey objects (toBase58) —
 * normalize; plain strings (e.g. hand-decoded contexts) pass through.
 * Module-level so the §4 materializer (services/ingest/materialize.ts)
 * reuses the same normalization convention.
 */
export function toBase58(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "toBase58" in value) {
    const { toBase58: fn } = value as { toBase58?: unknown };
    if (typeof fn === "function") {
      const s = (fn as (...args: unknown[]) => string).call(value);
      return typeof s === "string" ? s : null;
    }
  }
  return null;
}

export function guardianEventPayload(
  decoded: GuardianDecodedEvent,
  signature: string,
  policyPda: string,
): Record<string, unknown> {
  if (decoded.name === "Refusal") {
    const variant = unwrapEnum(decoded.data.reason);
    const onChainIndex = variant
      ? guardian().refusalReasons.indexOf(variant)
      : -1;
    const reason = onChainIndex >= 0 ? RefusalReason.safeParse(variant) : null;
    if (!reason?.success) {
      return { event: "Unparsed", raw: decoded, reason: null };
    }
    const slot = asNumber(decoded.data.slot);
    if (slot === null) {
      return { event: "Unparsed", raw: decoded, reason: null };
    }
    return {
      event: "Refusal",
      reason: reason.data,
      agentKey: toBase58(decoded.data.agent_key),
      slot,
      details: decoded.data.details ?? null,
      policyPda,
      signature,
    };
  }
  if (decoded.name === "Tripped") {
    const kind = unwrapEnum(decoded.data.kind);
    const kindIndex = kind ? guardian().tripKinds.indexOf(kind) : -1;
    // TripKind variants are PascalCase on-chain; the §4 enum is snake_case.
    const TRIP_KIND_TO_STATE: Record<string, string> = {
      ReduceOnly: "reduce_only",
      Killed: "killed",
    };
    const state =
      kind !== null && kindIndex >= 0 ? TRIP_KIND_TO_STATE[kind] : undefined;
    const tripState = state ? TripState.safeParse(state) : null;
    if (!tripState?.success) {
      return { event: "Unparsed", raw: decoded, reason: null };
    }
    const snap = decoded.data.condition_snapshot;
    const conditionSnapshot =
      snap && typeof snap === "object"
        ? {
            oracleSlot: asNumber(
              (snap as Record<string, unknown>).oracle_slot,
            ),
            oracleAgeSlots: asNumber(
              (snap as Record<string, unknown>).oracle_age_slots,
            ),
            divergenceBp: asNumber(
              (snap as Record<string, unknown>).divergence_bp,
            ),
            by: unwrapEnum((snap as Record<string, unknown>).by),
            slot: asNumber((snap as Record<string, unknown>).slot),
          }
        : null;
    return {
      event: "Tripped",
      tripState: tripState.data,
      conditionSnapshot,
      policyPda,
      signature,
    };
  }
  // OrderSettled / PolicyTransition / SnapshotWritten: pass through named
  // with their raw decoded data (§7.3 re-decode discipline).
  return { event: decoded.name, data: decoded.data, policyPda, signature };
}
