// lib/store.ts — the per-policy client store (SPEC-FE §1 state principle:
// "a reducer, not a cache"). `dispatch(parsed input)` is the ONLY way state
// changes: receipts, ledger events and parsed snapshots in, taxonomy state
// out. No wall-clock input of any kind lives here (§3 hard constraint — the
// one permitted timer in the app is the SSE client's fixed reconnect, a
// later task). Illegal transitions are logged no-ops (lib/machine.ts), so a
// bad event can never crash the UI.
import { INITIAL_STATE, transition } from "./machine.ts";
import type { MachineInput, MachineState } from "./machine.ts";
import type { Receipt, StateResponse } from "../shared/schemas/api.ts";
import type { LedgerEvent } from "../shared/schemas/events.ts";

export type StreamEvent = LedgerEvent;
export type Snapshot = StateResponse;
export type StoreInput = MachineInput;

/** §1 store shape (stream health and selections arrive with their tasks). */
export interface PolicyStoreState {
  state: MachineState;
  snapshot: Snapshot | null;
  /** Deduped by event_id before entering state (§4: at-least-once upstream
   * ⇒ rendering idempotent). Append-only. */
  events: StreamEvent[];
}

export interface PolicyStore {
  /** Selector for render and useSyncExternalStore: stable reference between
   * changes. */
  readonly state: PolicyStoreState;
  dispatch(input: StoreInput): void;
  subscribe(listener: () => void): () => void;
}

export function createPolicyStore(initial: MachineState = INITIAL_STATE): PolicyStore {
  let machine: MachineState = initial;
  let snapshot: Snapshot | null = null;
  const events: StreamEvent[] = [];
  const seen = new Set<string>();
  const listeners = new Set<() => void>();
  let view: PolicyStoreState = { state: machine, snapshot, events: [] };

  function publish() {
    view = { state: machine, snapshot, events: [...events] };
    for (const listener of listeners) listener();
  }

  return {
    get state() {
      return view;
    },
    dispatch(input) {
      if ("eventId" in input) {
        // Dedupe BEFORE entering state (§4): a replayed event neither
        // re-transitions nor duplicates a row.
        if (seen.has(input.eventId)) return;
        seen.add(input.eventId);
        machine = transition(machine, input);
        events.push(input);
        publish();
        return;
      }
      if ("outcome" in input) {
        // Receipts render from their call site (§4 rows 7–10); they carry no
        // retained state of their own, so a no-op receipt is silent.
        const next = transition(machine, input);
        if (next !== machine) {
          machine = next;
          publish();
        }
        return;
      }
      snapshot = input as Snapshot;
      machine = transition(machine, input);
      publish();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
