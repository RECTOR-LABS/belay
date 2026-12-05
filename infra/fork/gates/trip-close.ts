// Shared `trip_close` shape + on-chain staging preconditions for the
// baseline-gated gates (g2 landing, g3 fee accrual, g7 resumed leg).
// BASELINE-GATED staging contract (timed session): see g2.ts header.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Keypair, SystemProgram, TransactionInstruction } from "@solana/web3.js";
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
  conn,
  registerTraderIx,
  sendAndConfirm,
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

function disc(name) {
  // Flight's discriminants are sha256(<full name>)[..8] — callers pass the
  // full anchor-style name ("global:init", "global:register_builder").
  return createHash("sha256").update(name).digest().subarray(0, 8);
}

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
}

// The builder authority is the FIXTURE's deterministic actor (default-localnet
// taker-0001 — the same derivation trip_close.rs's BUILDER_AUTHORITY comment
// names), so the gate holds its keypair; it is a public test constant, not a
// secret.
export function builderKeypair() {
  const FIXTURE = JSON.parse(
    readFileSync(
      path.join(path.dirname(createRequire(import.meta.url).resolve("@ellipsis-labs/rise/package.json")), "test-fixtures", "default-localnet.json"),
      "utf8",
    ),
  );
  const actor = FIXTURE.actors.find((a) => a.name === "taker1");
  const kp = Keypair.fromSeed(createHash("sha256").update(`${FIXTURE.keypairBaseSeed}-${actor.seed}`).digest());
  assert(kp.publicKey.toBase58() === BUILDER_AUTHORITY, `derived builder keypair ${kp.publicKey.toBase58()} ≠ BUILDER_AUTHORITY`);
  return kp;
}

// Idempotent Flight staging for the §3.13 CPI legs (g2/g3/g7): the cloned
// permission account rides in with the clone list, but flight global:init and
// register_builder are FORK-created — a fresh ledger has neither, and every
// landed close would abort inside the Flight CPI on a missing
// global_state/builder_state. Runs the missing legs; fails closed with the
// exact missing item when something it cannot create is absent.
export async function ensureFlightStaged(payer) {
  // The collateral-transfer permission must be the CLONED production account.
  const permission = flightPermissionPda(EXCHANGE_ROOT);
  assert(
    await conn.getAccountInfo(pk(permission)),
    `Flight collateral-transfer permission ${permission} missing — it must ride in via infra/fork/clone-accounts.sh (J1sGrEMLTyvRHjqcYTJ6jscpvN2J4hc6t9HXZW4LVZhb)`,
  );

  const staged = [];
  const globalState = flightGlobalState();
  if (!(await conn.getAccountInfo(pk(globalState)))) {
    await sendAndConfirm(
      [
        new TransactionInstruction({
          programId: pk(FLIGHT),
          keys: [
            { pubkey: pk(globalState), isSigner: false, isWritable: true },
            { pubkey: pk(PHOENIX), isSigner: false, isWritable: false },
            { pubkey: payer.publicKey, isSigner: true, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          data: Buffer.concat([disc("global:init"), u64le(100)]), // 100 bps exchange-wide builder-fee cap (the LiteSVM default)
        }),
      ],
      [payer],
      "flight global:init",
    );
    staged.push("global:init");
  }

  const builder = builderKeypair();
  const builderTrader = traderAccountPda(BUILDER_AUTHORITY);
  const builderState = flightBuilderState(BUILDER_AUTHORITY);
  if (!(await conn.getAccountInfo(pk(builderState)))) {
    // register_builder requires the builder's Phoenix trader seat; the gate
    // holds the builder keypair, so it can create both the seat (funded from
    // the fork faucet — the keypair is a public test constant) and the state.
    if (!(await conn.getAccountInfo(pk(builderTrader)))) {
      if ((await conn.getBalance(pk(BUILDER_AUTHORITY))) === 0) {
        const airdrop = await conn.requestAirdrop(pk(BUILDER_AUTHORITY), 2_000_000_000);
        await conn.confirmTransaction(airdrop, "confirmed");
        staged.push("builder wallet funded");
      }
      await sendAndConfirm([registerTraderIx(pk(BUILDER_AUTHORITY))], [builder], "register builder trader");
      staged.push("builder trader seat");
    }
    await sendAndConfirm(
      [
        new TransactionInstruction({
          programId: pk(FLIGHT),
          keys: [
            { pubkey: pk(globalState), isSigner: false, isWritable: false },
            { pubkey: pk(PHOENIX), isSigner: false, isWritable: false },
            { pubkey: pk(BUILDER_AUTHORITY), isSigner: true, isWritable: true },
            { pubkey: pk(builderTrader), isSigner: false, isWritable: true },
            { pubkey: pk(builderState), isSigner: false, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          ],
          data: Buffer.concat([disc("global:register_builder"), Buffer.from([0, 0]), u64le(100)]), // builder fee 100 bps
        }),
      ],
      [payer, builder],
      "flight register_builder",
    );
    staged.push("register_builder");
  }
  return staged;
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
