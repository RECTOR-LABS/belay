// tests/be/10-pusher.test.ts — Task 10 contract tests: the fork-only Pyth
// pusher Daemon job (SPEC-BE §9 Fork-RPC targeting, §10 "Oracle pusher
// stopped" row). The job refuses to load off `mainnet-fork` (a mainnet
// config must never publish fork prices), publishes only through the
// injected FORK_RPC_URL seam, and keeps its stop/resume control state in
// Redis (`belay:{network}:pusher`, JSON `{state, last_slot}`) — the truthful
// surface the G-7 exercise display reads: while stopped the job publishes
// nothing and `last_slot` freezes; `status()` reports exactly what is
// stored. Ported semantics from Plan 1's live pusher
// (infra/fork/pyth-pusher): the flipper is the sole writer of `state`, the
// job writes telemetry (`last_slot`) only after a CONFIRMED publish, and a
// failed publish backs off instead of burning the fee payer.
// HERMETIC: injected publisher stubs + memControl + SimClock — no live
// process, no fork contact, no Redis, no sockets (controller wall).
import test from "node:test";
import assert from "node:assert/strict";

import { memControl, type MemControl } from "./helpers/mem-control.ts";
import { simClock, type SimClock } from "../../daemon/clock.ts";
import {
  createPythPusher,
  pusherStateKey,
  readPusherStatus,
  setPusherState,
  type PusherPublisher,
  type PythPusherDeps,
} from "../../daemon/pyth-pusher.ts";

const NETWORK = "mainnet-fork";
// A value only — the stub publisher never dials it; no socket is opened.
const FORK_RPC_URL = "http://127.0.0.1:8899";

// Let async microtask chains (mem control, clock-driven loop bodies) settle:
// yield macrotask TURNS, never duration timers — the SimClock owns domain
// time (same convention as 09-keeper).
async function settle(turns = 6) {
  for (let i = 0; i < turns; i++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

// The publisher seam stub: scripted confirmed-slot returns (or throws). It
// replaces the ENTIRE fork transport, so no URL is ever dialed; the job's
// fork-only URL discipline is structural — `rpcUrl` is the only URL-bearing
// dependency and it flows solely into the default publisher (the daemon
// mount passes FORK_RPC_URL, guarded in daemon/index.ts AND in the job).
type PublisherStep = string | { throws: string };
function scriptedPublisher(steps: PublisherStep[]): PusherPublisher & { calls: number; errors: string[] } {
  let i = 0;
  const stub = {
    calls: 0,
    errors: [] as string[],
    async publish(): Promise<string | null> {
      const step = steps[Math.min(i, steps.length - 1)];
      stub.calls += 1;
      i += 1;
      if (typeof step === "string") return step;
      stub.errors.push(step.throws);
      throw new Error(step.throws);
    },
  };
  return stub;
}

// Construct + start + decide the lease and the first (initializing) tick.
async function startedPusher(
  control: MemControl,
  clock: SimClock,
  publisher: PusherPublisher,
  overrides: Partial<PythPusherDeps> = {},
) {
  const pusher = createPythPusher({ control, clock, rpcUrl: FORK_RPC_URL, network: NETWORK, publisher, ...overrides });
  pusher.start();
  await clock.advance(0); // election step decides, first tick initializes the control state
  await settle();
  return pusher;
}

test("publishes_on_fork_rpc_only", async () => {
  // The key schema the G-7 display reads (network-scoped like every key).
  assert.equal(pusherStateKey(NETWORK), "belay:mainnet-fork:pusher");

  // Refuses when network != mainnet-fork — a mainnet config must NEVER
  // publish fork prices. The guard is the constructor's first statement:
  // nothing is published and no control state is written for that network.
  const refused = scriptedPublisher(["9900"]);
  const refusedClock = simClock();
  const refusedControl = memControl(refusedClock);
  assert.throws(
    () => createPythPusher({ control: refusedControl, clock: refusedClock, rpcUrl: FORK_RPC_URL, network: "mainnet", publisher: refused }),
    /fork-only/,
  );
  await refusedClock.advance(60_000);
  await settle();
  assert.equal(refused.calls, 0); // nothing was published, on any URL
  assert.equal(await readPusherStatus(refusedControl, "mainnet"), null); // no state materialized

  // On the labelled fork the job publishes on the tick through the injected
  // FORK_RPC_URL seam (stub = the fork transport) and records the confirmed
  // slot as telemetry.
  const clock = simClock();
  const control = memControl(clock);
  const fork = scriptedPublisher(["4100", "4101"]);
  const pusher = await startedPusher(control, clock, fork);

  // The first tick only materializes the control state (NX) — the display
  // never sees this job without one, and no publish precedes initialization.
  assert.equal(fork.calls, 0);
  assert.deepEqual(await readPusherStatus(control, NETWORK), { state: "running", last_slot: null });

  await clock.advance(1_000); // the default cadence is the brief's 1 s
  await settle();
  assert.equal(fork.calls, 1);
  let status = await readPusherStatus(control, NETWORK);
  assert.equal(status?.state, "running");
  assert.equal(status?.last_slot, "4100");

  await clock.advance(1_000);
  await settle();
  assert.equal(fork.calls, 2);
  status = await readPusherStatus(control, NETWORK);
  assert.equal(status?.last_slot, "4101");

  await pusher.stop();
});

test("stop_control_freezes_and_status_reports", async () => {
  const clock = simClock();
  const control = memControl(clock);
  const stub = scriptedPublisher(["5100", "5101", "5102"]);
  const pusher = await startedPusher(control, clock, stub);

  await clock.advance(1_000);
  await settle();
  assert.equal(stub.calls, 1);
  // status() reports truthfully: exactly what is stored in Redis.
  assert.deepEqual(await pusher.status(), { state: "running", last_slot: "5100" });
  assert.deepEqual(await pusher.status(), await readPusherStatus(control, NETWORK)); // same surface the display reads

  // The control plane (the flipper lane's writer) stops the pusher — the job
  // reads Redis every tick, so publishing pauses WITHOUT a daemon restart.
  await setPusherState(control, NETWORK, "stopped");
  await clock.advance(10_000); // ten ticks while stopped
  await settle();
  assert.equal(stub.calls, 1); // frozen: no further publishes
  // The freeze the tripwire leg needs: state stopped, last_slot untouched.
  assert.deepEqual(await pusher.status(), { state: "stopped", last_slot: "5100" });

  // Resume on command: the next tick publishes again and last_slot advances.
  await setPusherState(control, NETWORK, "running");
  await clock.advance(1_000);
  await settle();
  assert.equal(stub.calls, 2);
  assert.deepEqual(await pusher.status(), { state: "running", last_slot: "5101" });

  // The daemon drain (stop()) is NOT the exercise control: it releases the
  // lease and drains, never flips the state the display reads.
  await pusher.stop();
  assert.deepEqual(await pusher.status(), { state: "running", last_slot: "5101" });
});

test("pusher_state_survives_daemon_restart_without_clobber", async () => {
  const clock = simClock();
  const control = memControl(clock); // one Redis across the "restart"
  const a = scriptedPublisher(["6100"]);
  const pusherA = await startedPusher(control, clock, a);
  await clock.advance(1_000);
  await settle();
  assert.deepEqual(await readPusherStatus(control, NETWORK), { state: "running", last_slot: "6100" });

  // The exercise control stops the pusher; instance A freezes.
  await setPusherState(control, NETWORK, "stopped");
  await clock.advance(2_000);
  await settle();
  assert.equal(a.calls, 1);
  await pusherA.stop(); // the daemon re-deploys

  // A NEW job instance over the same Redis: initialization is NX-if-absent,
  // so the deliberate stop is never clobbered back to running (§9 Restart:
  // in-process state discarded; control state is Redis-borne, no TTL).
  const b = scriptedPublisher(["6101", "6102"]);
  const pusherB = await startedPusher(control, clock, b);
  await clock.advance(60_000); // a minute of ticks under the restarted daemon
  await settle();
  assert.equal(b.calls, 0); // still frozen — the stop survived the restart
  assert.deepEqual(await readPusherStatus(control, NETWORK), { state: "stopped", last_slot: "6100" });

  // The control plane resumes WITHOUT restarting the daemon: the new
  // instance picks the flip up on its next tick.
  await setPusherState(control, NETWORK, "running");
  await clock.advance(1_000);
  await settle();
  assert.equal(b.calls, 1);
  assert.deepEqual(await readPusherStatus(control, NETWORK), { state: "running", last_slot: "6101" });
  await pusherB.stop();
});

test("publish_failure_keeps_last_confirmed_slot_and_retries", async () => {
  const clock = simClock();
  const control = memControl(clock);
  const errors: Array<{ job: string; err: unknown }> = [];
  const stub = scriptedPublisher(["7100", { throws: "fork RPC 503" }, "7101"]);
  const pusher = await startedPusher(control, clock, stub, { onError: (job, err) => errors.push({ job, err }) });

  await clock.advance(1_000);
  await settle();
  assert.deepEqual(await readPusherStatus(control, NETWORK), { state: "running", last_slot: "7100" });

  // The publish throws (§10: a job failure is a retried event, never a dead
  // daemon). The control state keeps the last CONFIRMED slot — telemetry is
  // never fabricated for a publish that did not confirm — and the exercise
  // state stays running (a failure is not a stop).
  await clock.advance(1_000);
  await settle();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].job, "pyth_pusher");
  assert.match(String(errors[0].err), /fork RPC 503/);
  assert.deepEqual(await readPusherStatus(control, NETWORK), { state: "running", last_slot: "7100" });

  // The failure backoff (the fee-payer guard Plan 1 ports): the retry is not
  // the bare 1 s tick — the next attempt waits out 2^1 × interval.
  await clock.advance(1_000);
  await settle();
  assert.equal(stub.calls, 2); // still inside the backoff window
  await clock.advance(1_000);
  await settle();
  assert.equal(stub.calls, 3); // healed: the loop surfaced the failure and continued
  assert.deepEqual(await readPusherStatus(control, NETWORK), { state: "running", last_slot: "7101" });
  await pusher.stop();
});
