// G-3: the Flight builder fee accrues — around ONE landed gated auto-close
// (the same §3.13 `trip_close` as g2), a TOP-LEVEL Hawkeye `view_margin` on
// the BUILDER trader account (BUILDER_AUTHORITY's Phoenix trader account,
// NOT an SPL ATA — measured Task 9: the fee lands in the builder trader
// collateral) shows a collateral delta > 0.
//
// BASELINE-GATED — timed session only; assertStagedPolicy enforces the §B.1
// staging (trip-close.ts header). If the builder trader seat is missing the
// gate fails closed: register_trader requires the BUILDER_AUTHORITY
// signature, which the gate does not hold — clone the production builder
// trader account instead (see §B.1 staging contract).
// Env: GATE_OWNER=<owner pubkey>.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { TransactionInstruction } from "@solana/web3.js";
import {
  ATB,
  BUILDER_AUTHORITY,
  conn,
  freshWallet,
  GTI,
  HAWKEYE,
  GLOBAL_CONFIGURATION,
  PERP_ASSET_MAP,
  PHOENIX,
  pk,
  preflight,
  runGate,
  sendAndConfirm,
  traderAccountPda,
} from "./common.ts";
import { assertStagedPolicy, tripCloseIx } from "./trip-close.ts";

const BUILDER_TRADER = traderAccountPda(BUILDER_AUTHORITY);

// Top-level Hawkeye `view_margin` on the builder trader account; the return
// payload is the plain ViewMarginReturn layout,
// effective_collateral_quote_lots i64 @24.
async function builderCollateralQuoteLots(payer) {
  const disc = createHash("sha256").update("global:view_margin").digest().subarray(0, 8);
  const rec = await sendAndConfirm(
    [
      new TransactionInstruction({
        programId: pk(HAWKEYE),
        keys: [
          { pubkey: pk(PHOENIX), isSigner: false, isWritable: false },
          { pubkey: pk(GLOBAL_CONFIGURATION), isSigner: false, isWritable: true },
          { pubkey: pk(GTI), isSigner: false, isWritable: true },
          { pubkey: pk(ATB), isSigner: false, isWritable: true },
          { pubkey: pk(PERP_ASSET_MAP), isSigner: false, isWritable: true },
          { pubkey: pk(BUILDER_TRADER), isSigner: false, isWritable: true },
        ],
        data: disc,
      }),
    ],
    [payer],
    "hawkeye view_margin (builder)",
  );
  const line = rec.logs.find((l) => l.startsWith(`Program return: ${HAWKEYE}`));
  assert(line, "hawkeye view_margin returned no data");
  const payload = Buffer.from(line.slice(`Program return: ${HAWKEYE} `.length), "base64");
  return Number(payload.readBigInt64LE(24));
}

await runGate("G-3", async () => {
  await preflight();

  const ownerEnv = process.env.GATE_OWNER || "";
  assert(ownerEnv, "GATE_OWNER unset — the timed session must stage the pre-armed policy and pass the owner wallet");
  const owner = pk(ownerEnv);
  await assertStagedPolicy(owner);

  const payer = await freshWallet(0.5);
  if (!(await conn.getAccountInfo(pk(BUILDER_TRADER)))) {
    throw new Error(
      "builder trader seat missing — register_trader requires the BUILDER_AUTHORITY signature, which the gate does not hold; clone the production builder trader account instead",
    );
  }

  const before = await builderCollateralQuoteLots(payer);
  const close = await sendAndConfirm([tripCloseIx(payer.publicKey, owner)], [payer], "trip_close (g3 leg)");
  const after = await builderCollateralQuoteLots(payer);
  assert(after > before, `builder fee did not accrue: ${before} → ${after} quote lots around the landed close ${close.sig}`);

  return {
    signature: close.sig,
    slot: close.slot,
    measured: `builder trader collateral ${before} → ${after} quote lots across the landed trip_close (delta ${after - before} > 0)`,
  };
});
