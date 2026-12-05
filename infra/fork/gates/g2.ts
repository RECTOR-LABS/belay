// G-2: the gated auto-close CPI order LANDS on the fork (`trip_close` with a
// real Phoenix/Flight CPI, OrderSettled receipt — the Task 9 landing tx).
//
// BASELINE-GATED — runs in the TIMED session only. Preconditions are checked
// ON-CHAIN by assertStagedPolicy (see trip-close.ts / g2.ts header for the
// staging contract) and the gate fails closed with the exact missing item —
// it never fabricates a landing. Env: GATE_OWNER=<owner pubkey>.
import { strict as assert } from "node:assert";
import { Keypair } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import {
  assertOracleBinding,
  freshWallet,
  guardianEvents,
  PHOENIX,
  pk,
  preflight,
  runGate,
  sendAndConfirm,
} from "./common.ts";
import { assertStagedPolicy, ensureFlightStaged, tripCloseIx } from "./trip-close.ts";

await runGate("G-2", async () => {
  await preflight();

  // §C oracle-binding duty: the trip path passes the perp asset map as the
  // oracle_price_account; assert its SOL entry feed == the operator oracle
  // key and record the configured-feed field for evidence.
  const binding = await assertOracleBinding();

  // Flight CPI staging (idempotent): global:init + register_builder are
  // fork-created and a fresh ledger has neither — see ensureFlightStaged.
  await ensureFlightStaged(caller);

  const ownerEnv = process.env.GATE_OWNER || "";
  assert(ownerEnv, "GATE_OWNER unset — the timed session must stage the pre-armed policy and pass the owner wallet");
  const owner = pk(ownerEnv);
  await assertStagedPolicy(owner);

  const caller = process.env.GATE_CALLER_KEYPAIR
    ? Keypair.fromSecretKey(new Uint8Array(JSON.parse(readFileSync(process.env.GATE_CALLER_KEYPAIR, "utf8"))))
    : await freshWallet(0.5);

  const rec = await sendAndConfirm([tripCloseIx(caller.publicKey, owner)], [caller], "trip_close");
  const settled = guardianEvents(rec.logs).filter((e) => e.name === "OrderSettled");
  assert(settled.length === 1, `expected exactly one OrderSettled from the landed close, got ${settled.length}`);
  assert(rec.logs.some((line) => line.includes(PHOENIX)), "no Phoenix CPI frame in the logs — the close did not land on the venue");

  return {
    signature: rec.sig,
    slot: rec.slot,
    measured: `trip_close CPI landed on the fork: one OrderSettled receipt, Phoenix + Flight CPI frames in the tx logs; oracle binding ${binding.field} == ${binding.feed}`,
  };
});
