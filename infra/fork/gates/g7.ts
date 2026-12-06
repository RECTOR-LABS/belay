// G-7: venue tripwire BOTH WAYS on the fork. Stopped leg: control.sh stop →
// the oracle pusher freezes publish slots → a fresh order attempt trips the
// venue tripwire — a TYPED VenueTripwire refusal in a SUCCESSFUL tx, and the
// policy transitions to trip_state ReduceOnly (Tripped event). Resumed leg:
// control.sh resume → fresh publish slots → the order lands (G-2 class).
//
// BASELINE-GATED — timed session only: §3.9 check 4 (baseline) PRECEDES
// check 5 (tripwire), so the stopped leg needs a PROMOTED fresh baseline
// (§B.1 pre-seed) or every order refuses StaleBaseline before the tripwire
// can fire. assertStagedPolicy enforces that; this script only calls the
// gate. Env: GATE_OWNER=<owner pubkey>; GATE_AGENT_KEYPAIR=<path> (the
// agent the orders are signed with — add_pda_trader pattern, fork-created).
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  freshWallet,
  guardianEvents,
  orderIx,
  PHOENIX,
  pk,
  preflight,
  runGate,
  sendAndConfirm,
  sendExpectingOutcome,
  sleep,
  loadPolicy,
  enumVariantName,
  assertOracleBinding,
} from "./common.ts";
import { assertStagedPolicy, ensureFlightStaged } from "./trip-close.ts";

function control(action) {
  execFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "pyth-pusher", "control.sh"), [action], { stdio: "inherit" });
}

// A §7 refusal is a SUCCESSFUL transaction carrying the typed Refusal event.
function assertVenueTripwire(rec) {
  assert(!rec.failed, `expected the tripwire refusal tx to succeed, it aborted: ${rec.logs.join("\n")}`);
  const refusal = guardianEvents(rec.logs).find((e) => e.name === "Refusal");
  assert(refusal, "Refusal event missing from the tripwire leg");
  assert(
    enumVariantName(refusal.data.reason) === "VenueTripwire",
    `wrong refusal variant ${JSON.stringify(refusal.data.reason)}, expected VenueTripwire`,
  );
  const tripped = guardianEvents(rec.logs).find((e) => e.name === "Tripped");
  assert(tripped, "Tripped event missing from the tripwire leg");
}

await runGate("G-7", async () => {
  await preflight();

  const ownerEnv = process.env.GATE_OWNER || "";
  assert(ownerEnv, "GATE_OWNER unset — the timed session must stage the pre-armed policy and pass the owner wallet");
  const owner = pk(ownerEnv);
  await assertStagedPolicy(owner);
  assert(process.env.GATE_AGENT_KEYPAIR, "GATE_AGENT_KEYPAIR unset — pass the fork-created demo agent keypair path");
  const agent = Keypair.fromSecretKey(new Uint8Array(JSON.parse(readFileSync(process.env.GATE_AGENT_KEYPAIR, "utf8"))));

  // §C oracle-binding duty (trip path): same helper as g2.
  const binding = await assertOracleBinding();

  // Flight CPI staging (idempotent) — see ensureFlightStaged; both legs'
  // orders CPI through Flight's proxy wrap.
  await ensureFlightStaged(await freshWallet(1));

  // STOPPED leg: freeze publish slots, then prove the tripwire fires.
  control("stop");
  let trippedRec;
  try {
    // Give the frozen slot time to go stale against the advancing Clock slot.
    await sleep(5000);
    trippedRec = await sendExpectingOutcome([orderIx(agent.publicKey, owner)], [agent], "order (stopped leg)");
    assertVenueTripwire(trippedRec);
    const policy = await loadPolicy(owner);
    assert(
      JSON.stringify(policy.trip_state) === JSON.stringify({ ReduceOnly: {} }),
      `policy did not transition to reduce_only: ${JSON.stringify(policy.trip_state)}`,
    );
  } finally {
    control("resume");
  }

  // RESUMED leg: fresh publish slots → the order lands (G-2 evidence class).
  let landed;
  for (let attempt = 1; attempt <= 5; attempt++) {
    await sleep(2000); // let the pusher publish a fresh slot
    try {
      landed = await sendAndConfirm([orderIx(agent.publicKey, owner)], [agent], "order (resumed leg)");
      break;
    } catch (e) {
      if (attempt === 5) throw new Error(`resumed leg never landed: ${e.message}`);
    }
  }
  const settled = guardianEvents(landed.logs).filter((e) => e.name === "OrderSettled");
  assert(settled.length === 1, `expected one OrderSettled on the resumed leg, got ${settled.length}`);

  // §C duty (c): the refusal tx's Phoenix log lines ARE the venue-side
  // stale-oracle acceptance evidence — carry them verbatim.
  const oracleLines = trippedRec.logs.filter((l) => l.includes(PHOENIX) || /oracle|Oracle/.test(l));
  return {
    signature: landed.sig,
    slot: landed.slot,
    measured: [
      `stopped leg: VenueTripwire refusal in successful tx ${trippedRec.sig}, trip_state → reduce_only; resumed leg: order landed ${landed.sig} after control.sh resume`,
      `oracle binding ${binding.field} == ${binding.feed}`,
      "stale-oracle acceptance rows (refusal tx logs):",
      ...oracleLines,
    ].join("\n"),
  };
});
