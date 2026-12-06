// Task 3 (Plan 3): the client store + §3 state machine — SPEC-FE §3, driven
// ONLY by taxonomy state (receipts, ledger events, parsed snapshots), never
// by timers (§3 hard constraint; the 700 s stream reconnect belongs to the
// SSE client task, never this store). Illegal transitions are no-ops that
// log — the UI never crashes from a bad event.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { INITIAL_STATE, transition } from "../../lib/machine.ts";
import { createPolicyStore } from "../../lib/store.ts";
import type { Receipt, StateResponse } from "../../shared/schemas/api.ts";
import type { LedgerEvent } from "../../shared/schemas/events.ts";

// --- input builders (parsed shapes only — the store never sees raw wire) ---

let seq = 0;

function snapshot(
  delegate_state: "wallet_authority" | "policy_pda",
  tripState: "armed" | "reduce_only" | "killed",
): StateResponse {
  return {
    policy: { delegate_state, trip_state: tripState },
    rope: {},
    tripState,
    freshness: "live",
    ownerStatusLine: "program ok",
  };
}

function receipt(over: Partial<Receipt> = {}): Receipt {
  return {
    signature: `sig-${++seq}`,
    policyPda: "pda-1",
    kind: "delegate",
    outcome: "pending",
    refusalReason: null,
    slot: 100,
    landedSlot: null,
    asOf: { slot: 100 },
    network: "mainnet-fork",
    checks: [],
    ...over,
  };
}

function ledgerEvent(
  kind: LedgerEvent["kind"],
  payload: unknown,
  over: Partial<LedgerEvent> = {},
): LedgerEvent {
  return {
    eventId: `ev-${++seq}`,
    slot: 100,
    kind,
    payload,
    digestSha256: `digest-${seq}`,
    receivedAt: "2026-12-06T00:00:00Z",
    ...over,
  };
}

// Event payloads exactly as services/venue/guardian-events.ts emits them:
// Tripped flat {event, tripState, …}; PolicyTransition passthrough
// {event, data: {action, …}, …} with the Anchor enum as variant name.
const tripped = (tripState: "reduce_only" | "killed") =>
  ledgerEvent("Tripped", { event: "Tripped", tripState, conditionSnapshot: null, policyPda: "pda-1", signature: `sig-${++seq}` });

const policyTransition = (action: string) =>
  ledgerEvent("PolicyTransition", { event: "PolicyTransition", data: { action, previous: null, new: {}, owner: "owner-1" }, policyPda: "pda-1", signature: `sig-${++seq}` });

// --- §3 transition table, row by row (pure reducer) ------------------------

test("machine starts at discovering", () => {
  expect(INITIAL_STATE).toBe("discovering");
});

test("discovering resolves to wallet_authority when delegate_state says so", () => {
  expect(transition("discovering", snapshot("wallet_authority", "armed"))).toBe("wallet_authority");
});

test("discovering resolves to the snapshot's trip state when delegated", () => {
  expect(transition("discovering", snapshot("policy_pda", "armed"))).toBe("armed");
  expect(transition("discovering", snapshot("policy_pda", "reduce_only"))).toBe("reduce_only");
  expect(transition("discovering", snapshot("policy_pda", "killed"))).toBe("killed");
});

test("discovering → arming on the pending delegate submit receipt", () => {
  expect(transition("discovering", receipt({ kind: "delegate", outcome: "pending" }))).toBe("arming");
});

test("wallet_authority → arming on the pending delegate submit receipt", () => {
  expect(transition("wallet_authority", receipt({ kind: "delegate", outcome: "pending" }))).toBe("arming");
});

test("arming → armed when the delegation event lands", () => {
  expect(transition("arming", policyTransition("CreatePolicyAndDelegate"))).toBe("armed");
});

test("arming → failed when the delegate receipt resolves refused or unknown", () => {
  expect(transition("arming", receipt({ kind: "delegate", outcome: "refused" }))).toBe("failed");
  expect(transition("arming", receipt({ kind: "delegate", outcome: "unknown" }))).toBe("failed");
});

test("armed → reduce_only on the tripwire event", () => {
  expect(transition("armed", tripped("reduce_only"))).toBe("reduce_only");
});

test("armed → killed on the killed trip event", () => {
  expect(transition("armed", tripped("killed"))).toBe("killed");
});

test("armed → killed on a kill receipt saying trip_state = killed", () => {
  expect(transition("armed", receipt({ kind: "kill", outcome: "filled" }))).toBe("killed");
});

test("reduce_only → armed when the tripwire-clear event is received", () => {
  expect(transition("reduce_only", policyTransition("Rearm"))).toBe("armed");
});

test("killed → armed on the Owner-signed rearm receipt (POST /api/policy)", () => {
  expect(transition("killed", receipt({ kind: "rearm", outcome: "filled" }))).toBe("armed");
});

test("armed → revoked when the revoke event lands", () => {
  expect(transition("armed", policyTransition("RevokeDelegation"))).toBe("revoked");
});

test("armed → revoked when a snapshot says delegate_state = wallet_authority", () => {
  expect(transition("armed", snapshot("wallet_authority", "killed"))).toBe("revoked");
});

test("failed → arming when the owner retries the signature", () => {
  expect(transition("failed", receipt({ kind: "delegate", outcome: "pending" }))).toBe("arming");
});

test("snapshots re-sync taxonomy states in place (stream patch, §4 row 1)", () => {
  expect(transition("armed", snapshot("policy_pda", "reduce_only"))).toBe("reduce_only");
  expect(transition("reduce_only", snapshot("policy_pda", "armed"))).toBe("armed");
  expect(transition("killed", snapshot("policy_pda", "armed"))).toBe("armed");
  expect(transition("armed", snapshot("policy_pda", "killed"))).toBe("killed");
});

test("arming exits only by an event or a receipt — snapshots never exit it", () => {
  const { restore } = captureWarn();
  try {
    expect(transition("arming", snapshot("policy_pda", "armed"))).toBe("arming");
    expect(transition("arming", snapshot("wallet_authority", "armed"))).toBe("arming");
  } finally {
    restore();
  }
});

test("revoked is terminal — no input moves it", () => {
  const { restore } = captureWarn();
  try {
    expect(transition("revoked", receipt({ kind: "delegate", outcome: "pending" }))).toBe("revoked");
    expect(transition("revoked", policyTransition("CreatePolicyAndDelegate"))).toBe("revoked");
    expect(transition("revoked", snapshot("policy_pda", "armed"))).toBe("revoked");
  } finally {
    restore();
  }
});

// --- illegal transitions: no-ops that log (never throw) --------------------

function captureWarn(): { warnings: string[]; restore: () => void } {
  const warnings: string[] = [];
  const real = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.join(" "));
  };
  return { warnings, restore: () => { console.warn = real; } };
}

test("illegal_transition_is_noop: off-table transitions are logged no-ops that never throw", () => {
  const { warnings, restore } = captureWarn();
  try {
    // a refused order receipt is product data — it renders as a row and
    // moves nothing, silently (§7: refusals are log rows, not machine noise)
    expect(transition("armed", receipt({ kind: "order", outcome: "refused", refusalReason: "LeverageCapExceeded" }))).toBe("armed");
    // a trip event with no delegation context cannot trip anything — logged
    expect(transition("discovering", tripped("reduce_only"))).toBe("discovering");
    // a kill while reduce_only is off-table (§3 rows run armed → killed) — logged
    expect(transition("reduce_only", receipt({ kind: "kill", outcome: "filled" }))).toBe("reduce_only");
    // a pending order receipt is not a state transition (submitted ≠ landed)
    expect(transition("armed", receipt({ kind: "order", outcome: "pending" }))).toBe("armed");
    expect(warnings.length).toBe(2);
    expect(warnings.every((w) => w.includes("illegal"))).toBe(true);
  } finally {
    restore();
  }
});

test("kill co-tx: PolicyTransition(Kill) and Tripped(Killed) land as two events — the second converges silently", () => {
  const { warnings, restore } = captureWarn();
  try {
    // either stream order; the second event of the pair arrives at `killed`
    expect(transition("armed", tripped("killed"))).toBe("killed");
    expect(transition("killed", policyTransition("Kill"))).toBe("killed");
    expect(transition("armed", policyTransition("Kill"))).toBe("killed");
    expect(transition("killed", tripped("killed"))).toBe("killed");
    expect(warnings.length).toBe(0);
  } finally {
    restore();
  }
});

test("same-target convergence is silent for receipts and trips (confirmations, redeliveries)", () => {
  const { warnings, restore } = captureWarn();
  try {
    // the delegation event beat the filled receipt to the store
    expect(transition("armed", receipt({ kind: "delegate", outcome: "filled" }))).toBe("armed");
    // the owner re-armed from another tab; the receipt confirmation follows
    expect(transition("armed", receipt({ kind: "rearm", outcome: "filled" }))).toBe("armed");
    expect(transition("revoked", receipt({ kind: "revoke", outcome: "filled" }))).toBe("revoked");
    // tripwire still stale when the store already tripped
    expect(transition("reduce_only", tripped("reduce_only"))).toBe("reduce_only");
    // off-target attempts still log
    expect(transition("reduce_only", receipt({ kind: "rearm", outcome: "filled" }))).toBe("reduce_only");
    expect(warnings.length).toBe(1);
  } finally {
    restore();
  }
});

test("unparsable event payloads are no-ops, never coerced (§7.3)", () => {
  const { warnings, restore } = captureWarn();
  try {
    expect(transition("armed", ledgerEvent("Tripped", { event: "Tripped", tripState: "not-a-state" }))).toBe("armed");
    expect(transition("armed", ledgerEvent("PolicyTransition", { event: "PolicyTransition", data: {} }))).toBe("armed");
    // order rows are product data, never transition attempts — silent no-op
    expect(transition("armed", ledgerEvent("OrderSettled", { whatever: true }))).toBe("armed");
    expect(warnings.length).toBe(2);
  } finally {
    restore();
  }
});

// --- the hard constraint: the machine never transitions on a timer ---------

test("never_transitions_on_timer: a fake clock advanced 10 minutes moves nothing", () => {
  // Playwright's runner ships no fake-timer API, so the fake clock is a
  // capturing stub over the global scheduling surface — deterministic by
  // construction (nothing fires until the test advances it below).
  type TimerHandle = number;
  const scheduled: Array<{ fire: () => void; delay: number }> = [];
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const fakeSetTimeout = (_fn: () => void, _ms?: number): TimerHandle => {
    scheduled.push({ fire: _fn, delay: _ms ?? 0 });
    return 0;
  };
  const fakeSetInterval = (_fn: () => void, _ms?: number): TimerHandle => {
    scheduled.push({ fire: _fn, delay: _ms ?? 0 });
    return 0;
  };
  globalThis.setTimeout = fakeSetTimeout as unknown as typeof globalThis.setTimeout;
  globalThis.setInterval = fakeSetInterval as unknown as typeof globalThis.setInterval;
  try {
    const store = createPolicyStore();
    store.dispatch(receipt({ kind: "delegate", outcome: "pending" })); // → arming
    store.dispatch(policyTransition("CreatePolicyAndDelegate")); // → armed
    store.dispatch(tripped("reduce_only")); // → reduce_only
    const settled = store.state.state;
    expect(settled).toBe("reduce_only");

    // the store schedules nothing itself; advance a 10-minute fake clock
    // regardless (a timer-derived implementation would have registered work)
    expect(scheduled.length).toBe(0);
    scheduled.push({ fire: () => {}, delay: 600_000 });
    let elapsed = 0;
    while (scheduled.length > 0 && elapsed < 600_000) {
      const timer = scheduled.shift()!;
      elapsed += timer.delay;
      timer.fire();
    }
    expect(elapsed).toBeGreaterThanOrEqual(600_000);
    expect(store.state.state).toBe(settled);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.setInterval = realSetInterval;
  }
});

test("the reducer takes no clock: no scheduling surface exists in the lib sources", () => {
  for (const file of ["lib/machine.ts", "lib/store.ts"]) {
    const src = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
    expect(src.match(/\b(setTimeout|setInterval|setImmediate|Date\.now|performance\.now|new Date)\b/g), file).toBeNull();
  }
});

// --- the store: dispatch + state selector -----------------------------------

test("store dispatch drives the machine and exposes a state selector", () => {
  const { restore } = captureWarn();
  try {
    const store = createPolicyStore();
    expect(store.state.state).toBe("discovering");
    store.dispatch(snapshot("wallet_authority", "armed"));
    expect(store.state.state).toBe("wallet_authority");
    store.dispatch(receipt({ kind: "delegate", outcome: "pending" }));
    expect(store.state.state).toBe("arming");
    store.dispatch(policyTransition("CreatePolicyAndDelegate"));
    expect(store.state.state).toBe("armed");
    expect(store.state.snapshot).toEqual(snapshot("wallet_authority", "armed"));
  } finally {
    restore();
  }
});

test("store notifies subscribers only when the machine state changes", () => {
  const { restore } = captureWarn();
  try {
    const store = createPolicyStore();
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    store.dispatch(snapshot("wallet_authority", "armed")); // change → notify
    store.dispatch(receipt({ kind: "order", outcome: "refused", refusalReason: "MarketNotAllowed" })); // no-op → silent
    expect(notifications).toBe(1);
    unsubscribe();
    store.dispatch(policyTransition("CreatePolicyAndDelegate"));
    expect(notifications).toBe(1);
  } finally {
    restore();
  }
});

test("duplicate ledger events dedupe by event_id before entering state (at-least-once)", () => {
  const store = createPolicyStore();
  store.dispatch(snapshot("policy_pda", "armed"));
  const event = tripped("reduce_only");
  store.dispatch(event);
  expect(store.state.state).toBe("reduce_only");
  store.dispatch({ ...event }); // same event_id redelivered on reconnect
  expect(store.state.state).toBe("reduce_only");
  expect(store.state.events.filter((e) => e.eventId === event.eventId).length).toBe(1);
});
