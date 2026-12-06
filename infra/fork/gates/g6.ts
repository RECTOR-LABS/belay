// G-6: unauthenticated risk-increasing REFUSED while the allowlisted agent
// PASSES — `order` legs on the fork. The refusal arm (UnauthorizedAgent, a
// §7 successful refusal tx) is baseline-independent; the PASS arm needs the
// §B.1 staged fresh baseline, so it fails closed with the exact missing
// staging item when the timed session has not run yet.
//
// BASELINE-GATED — timed session only. Env: GATE_OWNER=<owner pubkey>;
// GATE_AGENT_KEYPAIR=<path> (the demo agent wallet the timed session created
// fork-side, per the add_pda_trader/add_agent pattern).
import { strict as assert } from "node:assert";
import { Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import {
  freshWallet,
  guardianEvents,
  orderIx,
  pk,
  preflight,
  runGate,
  sendAndConfirm,
  sendExpectingOutcome,
  assertOracleBinding,
  enumVariantName,
} from "./common.ts";
import { assertStagedPolicy } from "./trip-close.ts";

// A §7 refusal is a SUCCESSFUL transaction carrying the typed Refusal event.
function expectRefusal(rec, reason) {
  assert(!rec.failed, `expected a successful refusal tx, it aborted: ${rec.logs.join("\n")}`);
  const refusal = guardianEvents(rec.logs).find((e) => e.name === "Refusal");
  assert(refusal, `Refusal event missing: ${rec.logs.filter((l) => l.startsWith("Program data")).join("\n")}`);
  assert(
    enumVariantName(refusal.data.reason) === "UnauthorizedAgent",
    `wrong refusal reason variant ${JSON.stringify(refusal.data.reason)}, expected UnauthorizedAgent`,
  );
  assert(!guardianEvents(rec.logs).some((e) => e.name === "OrderSettled"), "OrderSettled present in a refused tx — §7 violation");
}

await runGate("G-6", async () => {
  await preflight();

  const ownerEnv = process.env.GATE_OWNER || "";
  assert(ownerEnv, "GATE_OWNER unset — the timed session must stage the pre-armed policy and pass the owner wallet");
  // §C oracle-binding duty: the order path passes the perp asset map as the
  // oracle_price_account; assert the configured feed and record it.
  const binding = await assertOracleBinding();
  const owner = pk(ownerEnv);
  await assertStagedPolicy(owner);

  // REFUSAL arm: a stranger's risk-increasing order lands as a typed refusal.
  const stranger = await freshWallet(0.5);
  const refused = await sendExpectingOutcome([orderIx(stranger.publicKey, owner)], [stranger], "order (stranger)");
  expectRefusal(refused, "UnauthorizedAgent");

  // PASS arm: the allowlisted agent's order must LAND (OrderSettled).
  assert(process.env.GATE_AGENT_KEYPAIR, "GATE_AGENT_KEYPAIR unset — the timed session creates the demo agent wallet and passes its keypair path");
  const agent = Keypair.fromSecretKey(new Uint8Array(JSON.parse(readFileSync(process.env.GATE_AGENT_KEYPAIR, "utf8"))));
  const landed = await sendAndConfirm([orderIx(agent.publicKey, owner)], [agent], "order (agent)");
  const settled = guardianEvents(landed.logs).filter((e) => e.name === "OrderSettled");
  assert(settled.length === 1, `expected exactly one OrderSettled for the allowlisted agent, got ${settled.length}`);

  return {
    signature: landed.sig,
    slot: landed.slot,
    measured: `stranger order refused (UnauthorizedAgent, successful refusal tx ${refused.sig}); allowlisted agent order landed (OrderSettled); oracle binding ${binding.field} == ${binding.feed}`,
  };
});
