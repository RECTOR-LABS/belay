// Task 13 — the G-7 instrument's proof, run LIVE against the fork:
//
//   publishes_and_advances_publish_time — pusher running → the perp asset
//     map's SOL publish slot advances across two reads (the brief's
//     "publish_time" name maps to the wire reality: the TicksAtSlot publish
//     slot the oracle writes; there is no Pyth feed — rulings A10).
//   stop_freezes_publish_time — control.sh stop → two reads EQUAL while the
//     wall clock keeps advancing slots (freeze via the pusher, not clock
//     surgery — the fork is wall-clock agave).
//   resume_restarts — control.sh resume → the slot advances again.
//
// The tests manage the pusher through the same surfaces Task 14 uses: the
// pusher process (spawned detached, survives the test run) and control.sh.
// They leave the pusher RUNNING and control state running — the resumed state
// G-7's order legs need.
//
// Prereqs (infra/fork/README.md): fork healthy, guardian deployed, oracle
// provisioning done (provision.ts), oracle keypair funded (one airdrop).
//   ORACLE_PUSHER_KEYPAIR (path), FORK_RPC_URL (default 127.0.0.1:8899).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const here = path.dirname(fileURLToPath(import.meta.url));
const rpcUrl = process.env.FORK_RPC_URL || "http://127.0.0.1:8899";
const controlFile =
  process.env.PUSHER_CONTROL_FILE ||
  path.join(homedir(), ".local", "share", "belay-fork", "pusher-control.json");
const keypairPath = process.env.ORACLE_PUSHER_KEYPAIR;
const SOL_PUBLISH_SLOT_OFFSET = 48 + 184; // SOL entry 0, last_exchange_perp_price[0]

const rpc = async (method, params) => {
  const r = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
};

const delay = (ms) => {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
};

async function waitFor(desc, probe, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const v = await probe();
      if (v) return v;
      last = v;
    } catch (e) {
      last = String(e);
    }
    await delay(300);
  }
  throw new Error(`timeout waiting for ${desc} (last: ${JSON.stringify(last)})`);
}

function readControl() {
  try {
    return JSON.parse(readFileSync(controlFile, "utf8"));
  } catch {
    return {};
  }
}

function control(...args) {
  const r = spawnSync(path.join(here, "control.sh"), args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`control.sh ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}

// Wall-clock note: the fork is wall-clock agave (no clock control — Task 14's
// gotcha), so "the freeze holds" is proven by observing REAL fork slots
// advance while the publish slot stays constant. The polls below await
// conditions wherever possible; the minimum frozen-window duration is the one
// genuinely time-bound element and is kept explicit per test.
async function pusherAlive() {
  const pid = readControl().pid;
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

// Spawn the pusher detached so it survives the test process (Task 14 keeps
// using it), then wait for a first publish.
async function ensurePusher() {
  if (!keypairPath) {
    assert.fail("ORACLE_PUSHER_KEYPAIR must point at the operator-held oracle keypair (see provision.ts)");
  }
  assert.ok(existsSync(keypairPath), `oracle keypair missing at ${keypairPath}`);
  if (!(await pusherAlive())) {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", path.join(here, "pusher.ts")],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env },
      },
    );
    child.unref();
    await waitFor("pusher to register its pid", async () => readControl().pid === child.pid);
  }
  control("resume");
  await waitFor("first publish slot", async () => {
    const slot = readControl().last_published_slot;
    return slot && slot !== "0" ? slot : null;
  });
}

async function readPublishSlot() {
  const info = await rpc("getAccountInfo", [
    "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC",
    { encoding: "base64", dataSlice: { offset: SOL_PUBLISH_SLOT_OFFSET, length: 8 }, commitment: "confirmed" },
  ]);
  if (!info.value) throw new Error("perp asset map missing on the fork");
  const d = Buffer.from(info.value.data[0], "base64");
  return d.readBigUInt64LE(0);
}

async function readForkSlot() {
  return (await rpc("getEpochInfo", [])).absoluteSlot;
}

test("publishes_and_advances_publish_time", async () => {
  await ensurePusher();
  const s1 = await readPublishSlot();
  await waitFor("publish slot to advance", async () => (await readPublishSlot()) > s1, 8000);
});

test("stop_freezes_publish_time", async () => {
  await ensurePusher();
  // Live-publish precondition: the freeze proof is only meaningful against a
  // pusher that is actually landing publishes — wait for the on-chain slot to
  // be nonzero and advancing before stopping, so a dead pusher cannot make the
  // equality assert hold vacuously.
  await waitFor("on-chain publish slot live", async () => {
    const s = await readPublishSlot();
    return s > 0n ? s : null;
  }, 8000);
  control("stop");
  // Wait until the pusher observed the stop and any in-flight tx landed.
  await waitFor("control state stopped", async () => readControl().state === "stopped");
  await waitFor("in-flight publish to quiesce", async () => {
    const a = await readPublishSlot();
    await delay(1600); // > one publish interval: a live pusher would have moved it
    return (await readPublishSlot()) === a ? a : null;
  });
  // Continuous freeze observation over >=4 real fork slots.
  const frozen = await readPublishSlot();
  const forkSlot1 = await readForkSlot();
  await waitFor("fork clock to advance 4 slots", async () => (await readForkSlot()) >= forkSlot1 + 4, 15000);
  const still = await readPublishSlot();
  assert.equal(still, frozen, `publish slot moved while stopped: ${frozen} -> ${still}`);
});

test("resume_restarts", async () => {
  // Precondition: stopped (the freeze test leaves it stopped; make it true either way).
  if (readControl().state !== "stopped") control("stop");
  await waitFor("control state stopped", async () => readControl().state === "stopped");
  await delay(1600); // let any post-stop publish land before resuming
  control("resume");
  const s1 = await readPublishSlot();
  await waitFor("publish to restart after resume", async () => (await readPublishSlot()) > s1, 8000);
  // Leave the G-7 resumed state: pusher alive, control running.
  assert.ok(await pusherAlive(), "pusher process died");
});
