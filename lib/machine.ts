// lib/machine.ts — the §3 UI state machine as a pure reducer (SPEC-FE §3).
// Driven ONLY by taxonomy state received over the wire — a parsed §8.2
// receipt, a ledger event (LedgerEvent), or a parsed GET /api/state snapshot
// (StateResponse) — never by wall-clock input of any kind (§3 hard
// constraint; the fixed 700 s stream reconnect lives in the SSE client, a
// later task, never here). Illegal transitions are logged no-ops: the UI
// must never crash from a bad event.
//
// Types are the shared Plan 2 schemas (shared/schemas) reused verbatim —
// the machine never restates a SPEC-BE enum.
import type { z } from "zod";
import type { Receipt, StateResponse } from "../shared/schemas/api.ts";
import type { LedgerEvent } from "../shared/schemas/events.ts";
import { TripState } from "../shared/schemas/enums.ts";

/** The §4 `trip_state` union, derived from the shared schema — never
 * restated. */
type TripStateValue = z.infer<typeof TripState>;

/** §3 states: taxonomy values (`wallet_authority`, `armed`, `reduce_only`,
 * `killed`, `revoked`) plus the local receipt-driven states (`arming`,
 * `failed`) and the transient entry (`discovering`). */
export type MachineState =
  | "discovering"
  | "wallet_authority"
  | "arming"
  | "armed"
  | "reduce_only"
  | "killed"
  | "failed"
  | "revoked";

export const INITIAL_STATE: MachineState = "discovering";

/** Everything the machine accepts: parsed shapes only, per SPEC-FE §1
 * ("unparsed transport payloads are unwrapped and parsed before they enter
 * state"). */
export type MachineInput = Receipt | LedgerEvent | StateResponse;

// --- payload readers ---------------------------------------------------------
// Wire shapes are services/venue/guardian-events.ts's fan-out payloads:
// Tripped is flat {event, tripState, …}; PolicyTransition passes the Anchor
// decode through as {event, data: {action, …}, …}. Anything unparsable is
// null — surfaced as a logged no-op, never coerced (§7.3).

/** Anchor decodes borsh enums as { Variant: payload } (or a plain string for
 * some coder versions) — unwrap to the variant name. */
function unwrapEnum(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value);
    if (keys.length === 1) return keys[0]!;
  }
  return null;
}

// Named wire shapes, asserted at the boundary; unknown fields stay unknown.
interface TrippedPayload {
  tripState?: unknown;
}
interface PolicyTransitionPayload {
  data?: { action?: unknown };
}

function trippedState(payload: unknown): TripStateValue | null {
  const tripState = (payload as TrippedPayload | null)?.tripState;
  return tripState === "armed" || tripState === "reduce_only" || tripState === "killed"
    ? tripState
    : null;
}

function policyAction(payload: unknown): string | null {
  const data = (payload as PolicyTransitionPayload | null)?.data;
  return unwrapEnum(data?.action);
}

// --- §3 transition table -----------------------------------------------------
// Each helper returns the next state, the same state for a benign no-op
// (input that changes nothing by design, including same-target convergence —
// see `row`), or null for an illegal transition (the input could move other
// states but not this one — logged, never thrown). Receipt `kind` values are
// the submission labels of SPEC-BE §8's submit endpoints (delegate/revoke
// land via /api/orders/submit, rearm via /api/policy, kill via /api/kill);
// unknown kinds are data rows.

const ARMING_ENTRY_STATES = ["discovering", "wallet_authority", "failed"] as const;

/** One §3 table row: `to` when the current state matches the row's from-state
 * (one or several), silent convergence when the machine is already at the
 * target, illegal (null → logged) otherwise. Convergence is real wire
 * traffic, not an error: a kill lands as TWO distinct ledger events
 * (PolicyTransition Kill + Tripped Killed — co-tx, ingest id appends the
 * kind), confirmations follow the events that beat them, and at-least-once
 * redelivery can arrive under a fresh event_id. The second input of such a
 * pair must not spam the illegal-transition log. */
function row(
  from: MachineState,
  rowFrom: MachineState | readonly MachineState[],
  to: MachineState,
): MachineState | null {
  const enters = Array.isArray(rowFrom)
    ? (rowFrom as readonly MachineState[]).includes(from)
    : from === rowFrom;
  if (enters) return to;
  return from === to ? from : null;
}

function receiptTransition(from: MachineState, receipt: Receipt): MachineState | null {
  if (receipt.outcome === "pending") {
    // Known-submitted, not landed: only the arming signature enters a local
    // state (§3 state table — `arming` entered on submit receipt); every
    // other pending receipt renders as a row and moves nothing.
    if (receipt.kind !== "delegate") return from;
    if ((ARMING_ENTRY_STATES as readonly string[]).includes(from) || from === "arming") {
      return "arming";
    }
    return null;
  }
  if (receipt.outcome === "refused" || receipt.outcome === "unknown") {
    // §3: receipt refused·unknown resolves `failed` — scoped to the arming
    // signature; order refusals are product data, never machine transitions.
    return receipt.kind === "delegate" && from === "arming" ? "failed" : from;
  }
  // outcome "filled" — the transition landed on-chain.
  switch (receipt.kind) {
    case "delegate":
      return row(from, "arming", "armed");
    case "kill":
      return row(from, "armed", "killed");
    case "rearm":
      return row(from, "killed", "armed");
    case "revoke":
      return row(from, "armed", "revoked");
    default:
      return from;
  }
}

function eventTransition(from: MachineState, event: LedgerEvent): MachineState | null {
  if (event.kind === "Tripped") {
    const trip = trippedState(event.payload);
    if (trip === null) return null; // unparsable — never coerced
    if (trip === "reduce_only") return row(from, "armed", "reduce_only");
    if (trip === "killed") return row(from, "armed", "killed");
    return from; // trip_state "armed" is not a §3 trip transition
  }
  if (event.kind === "PolicyTransition") {
    const action = policyAction(event.payload);
    switch (action) {
      case "CreatePolicyAndDelegate":
        return row(from, "arming", "armed");
      case "Kill":
        return row(from, "armed", "killed");
      case "Rearm":
        // killed → armed (owner re-arm) and reduce_only → armed (§3:
        // tripwire clears on-chain — event received)
        return row(from, ["killed", "reduce_only"], "armed");
      case "RevokeDelegation":
        return row(from, "armed", "revoked");
      case "SetLimits":
      case "AddAgent":
      case "RevokeAgent":
      case "SetAutoClose":
        return from; // allowlist/limit toggles are policy data
      default:
        return null; // unparsable action — surfaced raw, never coerced (§7.3)
    }
  }
  // Refusal / OrderSettled / SnapshotWritten rows are product data — they
  // never attempt a machine transition (silent, so the log never spams).
  return from;
}

function snapshotTransition(from: MachineState, snapshot: StateResponse): MachineState | null {
  // §4 row 1 obligation: drive the machine from tripState / delegate_state.
  // `delegate_state = wallet_authority` is the higher-order truth — from a
  // delegated state it IS the revoke; trip truth re-syncs delegated states
  // in place. `arming`/`failed` exit only by an event or a receipt (§3
  // state table); `revoked` is terminal.
  if (snapshot.policy.delegate_state === "wallet_authority") {
    if (from === "discovering" || from === "wallet_authority") return "wallet_authority";
    if (from === "armed" || from === "reduce_only" || from === "killed") return "revoked";
    return null;
  }
  if (
    from === "discovering" ||
    from === "wallet_authority" ||
    from === "armed" ||
    from === "reduce_only" ||
    from === "killed"
  ) {
    return snapshot.tripState;
  }
  return null;
}

/**
 * The §3 reducer: pure `(state, input) → state`. No clock, no scheduling, no
 * throw — an illegal transition logs and returns the current state.
 */
export function transition(from: MachineState, input: MachineInput): MachineState {
  let next: MachineState | null;
  let label: string;
  if ("outcome" in input) {
    next = receiptTransition(from, input);
    label = `receipt(${input.kind} ${input.outcome})`;
  } else if ("eventId" in input) {
    next = eventTransition(from, input);
    label = `event(${input.kind})`;
  } else {
    next = snapshotTransition(from, input);
    label = "snapshot";
  }
  if (next === null) {
    console.warn(`[belay:machine] illegal transition ignored: ${label} at ${from}`);
    return from;
  }
  return next;
}
