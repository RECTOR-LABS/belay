// Shared `trip_close` shape + on-chain staging preconditions for the
// baseline-gated gates (g2 landing, g3 fee accrual, g7 resumed leg).
// BASELINE-GATED staging contract (timed session): see g2.ts header.
import { strict as assert } from "node:assert";
import { TransactionInstruction } from "@solana/web3.js";
import {
  ATB,
  authorityPda,
  BUILDER_AUTHORITY,
  encodeInstruction,
  EXCHANGE_ROOT,
  flightBuilderState,
  flightCollateralTransferAuthority,
  flightGlobalState,
  flightPermissionPda,
  FLIGHT,
  GTI,
  GUARDIAN,
  HAWKEYE,
  loadPolicy,
  LOG_AUTHORITY,
  GLOBAL_CONFIGURATION,
  PERP_ASSET_MAP,
  PHOENIX,
  pk,
  policyPda,
  SOL_PERP_MARKET,
  SPLINE,
  traderAccountPda,
} from "./common.ts";

// §3.13 `trip_close(market)`: caller (permissionless), policy, authority_pda
// (writable — the Task 5 I5 finding), trader_account, market orderbook,
// oracle_price_account (the perp asset map), flight_program, phoenix_program,
// log_authority, global_configuration, hawkeye_program, then the order-CPI
// tails (gti, atb, spline) and the Flight builder legs — the tripCloseIx shape.
export function tripCloseIx(caller, owner) {
  return new TransactionInstruction({
    programId: pk(GUARDIAN),
    keys: [
      { pubkey: pk(caller), isSigner: true, isWritable: false },
      { pubkey: pk(policyPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(authorityPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(traderAccountPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(SOL_PERP_MARKET), isSigner: false, isWritable: true },
      { pubkey: pk(PERP_ASSET_MAP), isSigner: false, isWritable: true },
      { pubkey: pk(FLIGHT), isSigner: false, isWritable: false },
      { pubkey: pk(PHOENIX), isSigner: false, isWritable: false },
      { pubkey: pk(LOG_AUTHORITY), isSigner: false, isWritable: false },
      { pubkey: pk(GLOBAL_CONFIGURATION), isSigner: false, isWritable: true },
      { pubkey: pk(HAWKEYE), isSigner: false, isWritable: false },
      { pubkey: pk(GTI), isSigner: false, isWritable: true },
      { pubkey: pk(ATB), isSigner: false, isWritable: true },
      { pubkey: pk(SPLINE), isSigner: false, isWritable: true },
      { pubkey: pk(BUILDER_AUTHORITY), isSigner: false, isWritable: false },
      { pubkey: pk(traderAccountPda(BUILDER_AUTHORITY)), isSigner: false, isWritable: true },
      { pubkey: pk(flightGlobalState()), isSigner: false, isWritable: false },
      { pubkey: pk(flightBuilderState(BUILDER_AUTHORITY)), isSigner: false, isWritable: false },
      { pubkey: pk(flightCollateralTransferAuthority()), isSigner: false, isWritable: false },
      { pubkey: pk(EXCHANGE_ROOT), isSigner: false, isWritable: false },
      { pubkey: pk(flightPermissionPda(EXCHANGE_ROOT)), isSigner: false, isWritable: true },
    ],
    data: encodeInstruction("trip_close", { market: pk(SOL_PERP_MARKET) }),
  });
}

// The §B.1 staged-state preconditions g2/g3/g7 share, checked ON-CHAIN and
// fail-closed with the exact missing staging item.
export async function assertStagedPolicy(owner) {
  const policy = await loadPolicy(owner);
  assert(policy, `no policy at ${policyPda(owner)} — stage the §B.1 pre-seed (arm + snapshot pre-midnight) first`);
  assert(policy.delegate_state !== undefined, "policy not delegated — the authority PDA holds no seat");
  assert(policy.auto_close_enabled === true, "auto_close_enabled false — run set_auto_close(true) in the timed session");
  assert(policy.trip_state !== undefined, "trip_state unreadable");
  assert(policy.baseline !== undefined, "no baseline — arm + snapshot BEFORE UTC midnight so the rollover promotes (§B.1)");
  return policy;
}
