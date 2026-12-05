// G-5: agreement within 10 bp — FORK LEG (rulings/plan): the policy's
// on-chain/Hawkeye margin read (a permissionless `snapshot_equity`, which
// CPIs Hawkeye `ViewMargin` and records equity_usd_cents in the policy) vs
// the SDK venue-modelled calc (`computeTraderMarginFromInputs`, SPEC-BE §5.1
// trust class venue-modelled). The mainnet leg (vs the Phoenix REST API) is
// the RECTOR stretch — NOT this session.
//
// Measured state scope: a fresh fork trader holds zero collateral and zero
// positions — the fork has no PhUSD source, and collateral acquisition is an
// open fork-state decision. Both legs therefore carry the zero-state margin;
// the agreement arithmetic is identical and a non-trivial equity pair only
// widens the measured gap. The gate FAILS CLOSED if the trader unexpectedly
// holds state (the SDK leg would need the fork's SOL-PERP market params),
// and the measured field records both values verbatim.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { decodeTrader, createMarginCalculator } from "@ellipsis-labs/rise";
import { TransactionInstruction } from "@solana/web3.js";
import {
  ATB,
  conn,
  delegateIx,
  freshWallet,
  GUARDIAN,
  GTI,
  guardianEvents,
  HAWKEYE,
  PERP_ASSET_MAP,
  GLOBAL_CONFIGURATION,
  PHOENIX,
  pk,
  policyPda,
  preflight,
  registerTraderChecked,
  runGate,
  sendAndConfirm,
  traderAccountPda,
} from "./common.ts";

// `snapshot_equity`: caller, policy, trader_account, hawkeye_program,
// phoenix_program, global_configuration, perp_asset_map, then the remaining
// Hawkeye view tails (GTI, ATB) — the harness snapshotEquityIx shape.
function snapshotEquityIx(caller, owner) {
  return new TransactionInstruction({
    programId: pk(GUARDIAN),
    keys: [
      { pubkey: pk(caller), isSigner: true, isWritable: false },
      { pubkey: pk(policyPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(traderAccountPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(HAWKEYE), isSigner: false, isWritable: false },
      { pubkey: pk(PHOENIX), isSigner: false, isWritable: false },
      { pubkey: pk(GLOBAL_CONFIGURATION), isSigner: false, isWritable: true },
      { pubkey: pk(PERP_ASSET_MAP), isSigner: false, isWritable: true },
      { pubkey: pk(GTI), isSigner: false, isWritable: true },
      { pubkey: pk(ATB), isSigner: false, isWritable: true },
    ],
    data: createHash("sha256").update("global:snapshot_equity").digest().subarray(0, 8),
  });
}

await runGate("G-5", async () => {
  await preflight();

  const owner = await freshWallet();
  const caller = await freshWallet(0.5);
  await registerTraderChecked(owner.publicKey, owner);
  await sendAndConfirm([delegateIx(owner.publicKey)], [owner], "create_policy_and_delegate");

  // On-chain leg: the policy's own Hawkeye read, written into the policy.
  const snap = await sendAndConfirm([snapshotEquityIx(caller.publicKey, owner.publicKey)], [caller], "snapshot_equity");
  const written = guardianEvents(snap.logs).find((e) => e.name === "SnapshotWritten");
  assert(written, "SnapshotWritten event missing from the snapshot_equity logs");
  const onChainEquityCents = Number(written.data.equity_usd_cents);

  // SDK leg: the venue-modelled calc over the SAME on-chain trader state.
  const traderInfo = await conn.getAccountInfo(pk(traderAccountPda(owner.publicKey)));
  const trader = decodeTrader(Buffer.from(traderInfo.data));
  // decodeTrader reports `nativeSolCollateral: 0` on a fresh trader when the
  // venue's native-SOL feature is on — that is NO state, not collateral.
  const hasState =
    (trader.positions?.len ?? 0) > 0 ||
    trader.spotCollaterals.length > 0 ||
    Number(trader.nativeSolCollateral ?? 0) !== 0 ||
    (trader.lockedDeposit !== undefined && trader.lockedDeposit !== null);
  assert(!hasState, "fresh fork trader unexpectedly holds collateral/positions — extend g5 with the fork's SOL-PERP market params before measuring a nonzero-state agreement");

  const calculator = createMarginCalculator([], []);
  const result = calculator.computeTraderMarginFromInputs({
    authority: owner.publicKey.toBase58(),
    traderPdaIndex: 0,
    subaccounts: [{ subaccountIndex: 0, collateralBalanceQuoteLots: "0", markets: [] }],
  });
  const sdkQuoteLots = BigInt(result.subaccounts[0].margin.effectiveCollateralQuoteLots);
  // Quote lots are micro-USD (1e6 per USD); the policy stores USD cents (100 per USD).
  const sdkEquityCents = Number(sdkQuoteLots) / 10_000;

  const scale = Math.max(1, Math.abs(onChainEquityCents), Math.abs(sdkEquityCents));
  const deviationBp = (Math.abs(onChainEquityCents - sdkEquityCents) / scale) * 10_000;
  assert(deviationBp <= 10, `agreement breach: on-chain ${onChainEquityCents} vs SDK ${sdkEquityCents} cents = ${deviationBp.toFixed(2)} bp`);

  return {
    signature: snap.sig,
    slot: snap.slot,
    measured: `on-chain Hawkeye equity ${onChainEquityCents} cents vs SDK venue-modelled ${sdkEquityCents} cents (deviation ${deviationBp.toFixed(2)} bp ≤ 10); zero-state fresh fork trader (no PhUSD source on the fork — collateral acquisition is an open fork-state decision)`,
  };
});
