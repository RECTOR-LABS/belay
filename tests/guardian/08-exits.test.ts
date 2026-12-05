// Task 8: permissionless exits (S-2) — `reduce_only_close` (§3.10) and
// `cancel_all` (§3.11). Callable by ANY signer while the delegation is in
// place; refused with `NotDelegated` after revoke (§6 misuse abort); never
// gated on trip state (kill first, then a stranger still closes — de-risking
// is always available). Checks deliberately omit caps/leverage/band/oracle/
// baseline/daily-loss (§7: closing risk is always permitted); the close is
// slippage-bounded by the policy's `max_slippage_bp`. Receipt rules follow the
// Task 5 ruling: the fill receipt is honest `unknown` until Task 10's S-4
// auth; the cancel receipt is §3.11's own `risk_class: cancel, outcome:
// filled` (the venue aborts on failure, so CPI success is the cancel's
// evidence).
//
// Position source: an order-path fill (the 05/07 pattern — the fixture seeds
// no positions; `order` fills to `OrderSettled`). Venue-API reality measured
// in this task (recorded in the report): Phoenix `CancelAllPlusConditional`
// requires the trader's conditional-orders PDA to exist (96-byte header), so
// the setup creates it (`create_conditional_orders_account`, capacity 8 —
// payer-signed, the trader wallet is readonly on that ix).
import { createHash } from "node:crypto";
import { strictEqual, rejects } from "node:assert";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { BorshCoder, BN } from "@coral-xyz/anchor";
import { buildDepositFundsIx } from "@ellipsis-labs/rise";
import { Keypair, PublicKey } from "@solana/web3.js";

import {
  authorityPda,
  delegateAndArm,
  DEMO_ROPE,
  decodedEvents,
  expectAbort,
  HAWKEYE_PROGRAM_ID,
  loadFixture,
  logsOf,
  PHOENIX_GLOBAL_CONFIGURATION,
  PHOENIX_LOG_AUTHORITY,
  PHOENIX_PROGRAM_ID,
  policyPda,
  registerTraderAccount,
  revokeDelegation,
  sendSnapshotEquity,
  sendTx,
  setClock,
  SOL_PERP_MARKET,
  traderAccountPda,
} from "./harness.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const idl = JSON.parse(readFileSync(path.join(repoRoot, "program", "target", "idl", "guardian.json"), "utf8"));
const coder = new BorshCoder(idl);

const require = createRequire(import.meta.url);
const FIXTURE_JSON = JSON.parse(
  readFileSync(
    path.join(path.dirname(require.resolve("@ellipsis-labs/rise/package.json")), "test-fixtures", "default-localnet.json"),
    "utf8",
  ),
);
const PERP_ASSET_MAP = FIXTURE_JSON.addresses.perpAssetMap;
const GLOBAL_VAULT = FIXTURE_JSON.addresses.globalVault;
const GLOBAL_TRADER_INDEX = FIXTURE_JSON.addresses.globalTraderIndex;
const ACTIVE_TRADER_BUFFER = FIXTURE_JSON.addresses.activeTraderBuffer;
const SPLINE = FIXTURE_JSON.markets.find((m) => m.symbol === "SOL").spline;
const COLLATERAL_MINT = FIXTURE_JSON.mints.find((m) => m.name === "phoenixCollateral").pubkey;
const SPL_TOKEN_PROGRAM = FIXTURE_JSON.programs.splToken;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

const GUARDIAN_PROGRAM_ID = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";

// The fixture's deterministic "payer" — the collateral mint authority set by
// harness seedCollateralMint (same derivation as harness fixtureSigner).
async function fixtureMintAuthority() {
  const seedBytes = createHash("sha256").update(`${FIXTURE_JSON.keypairBaseSeed}-payer`).digest();
  return await createKeyPairSignerFromBytes(Keypair.fromSeed(seedBytes).secretKey);
}

// $10,000.00 deposited collateral; 6-decimal atoms (1 atom = $0.000001).
const DEPOSIT_ATOMS = 10_000_000_000n;

function publicKey(address) {
  return address instanceof PublicKey ? address : new PublicKey(address);
}

// Varies every transaction message so LiteSVM never rejects a repeated shape
// as a duplicate (LiteSvmDuplicateMessage case in harness sendTx); payer-signed.
function nonceInstruction(fixture) {
  const nonce = fixture.nonce === undefined ? (fixture.nonce = 1) : ++fixture.nonce;
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: fixture.payer.address, role: 3 },
      { address: fixture.stranger.address, role: 1 },
    ],
    data: Buffer.from((() => {
      const d = Buffer.alloc(12);
      d.writeUInt32LE(2, 0); // system transfer
      d.writeBigUInt64LE(BigInt(nonce), 4);
      return d;
    })()),
  };
}

// The trader's conditional-orders PDA (Phoenix program, seeds
// ["conditional_orders", trader_account] — the venue's own derivation).
function conditionalOrdersPda(traderAccount) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("conditional_orders"), new PublicKey(traderAccount).toBytes()],
    new PublicKey(PHOENIX_PROGRAM_ID),
  )[0].toBase58();
}

// Creates the trader's conditional-orders PDA (phoenix-rise-ix seeds
// ["conditional_orders", trader_account]). The payer signs; the trader wallet
// is readonly on create_conditional_orders_account, so this works before or
// after delegation. CancelAllPlusConditional aborts venue-side without it.
async function createConditionalOrdersAccount(fixture, ownerAddress) {
  const traderAccount = traderAccountPda(ownerAddress);
  const cond = conditionalOrdersPda(traderAccount);
  const data = Buffer.concat([
    Buffer.from(createHash("sha256").update("global:create_conditional_orders_account").digest().subarray(0, 8)),
    Buffer.from([8]), // capacity
  ]);
  const rec = await sendTx(
    fixture.litesvm,
    [
      {
        programAddress: PHOENIX_PROGRAM_ID,
        accounts: [
          { address: PHOENIX_PROGRAM_ID, role: 0 },
          { address: PHOENIX_LOG_AUTHORITY, role: 0 },
          { address: PHOENIX_GLOBAL_CONFIGURATION, role: 0 },
          { address: fixture.payer.address, role: 3 }, // payer signs
          { address: ownerAddress, role: 0 }, // trader_wallet, readonly
          { address: traderAccount, role: 0 },
          { address: cond, role: 1 },
          { address: SYSTEM_PROGRAM, role: 0 },
        ],
        data,
      },
    ],
    [fixture.payer],
  );
  if (!rec.ok) {
    throw new Error(`create_conditional_orders_account failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return cond;
}

// §3.10 `reduce_only_close`: caller (any signer), policy, authority_pda,
// trader_account, market, perp_asset_map (the fixture's oracle surface —
// order.rs's recorded finding), log_authority, global_configuration,
// hawkeye_program, phoenix_program, then the order-CPI index tails
// (gti, atb, spline).
function closeIx(fixture, callerAddress, args = {}) {
  const ownerAddress = fixture.owner.address;
  const data = coder.instruction.encode("reduce_only_close", {
    market: publicKey(args.market ?? SOL_PERP_MARKET),
    max_slippage_bp_override: args.max_slippage_bp_override ?? null,
  });
  return {
    programAddress: GUARDIAN_PROGRAM_ID,
    accounts: [
      { address: callerAddress, role: 2 }, // permissionless signer
      { address: policyPda(ownerAddress), role: 1 }, // policy (mut)
      { address: authorityPda(ownerAddress), role: 1 }, // signs the CPI (writable)
      { address: traderAccountPda(ownerAddress), role: 1 },
      { address: publicKey(args.market ?? SOL_PERP_MARKET).toBase58(), role: 1 }, // orderbook (mut)
      { address: PERP_ASSET_MAP, role: 1 },
      { address: PHOENIX_LOG_AUTHORITY, role: 0 },
      { address: PHOENIX_GLOBAL_CONFIGURATION, role: 1 },
      { address: HAWKEYE_PROGRAM_ID, role: 0 },
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: GLOBAL_TRADER_INDEX[0], role: 1 },
      { address: ACTIVE_TRADER_BUFFER[0], role: 1 },
      { address: SPLINE, role: 1 },
    ],
    data,
  };
}

// Sends `reduce_only_close` expecting SUCCESS; returns the receipt signature.
async function closeTxOk(fixture, caller, args = {}) {
  const rec = await sendTx(
    fixture.litesvm,
    [nonceInstruction(fixture), closeIx(fixture, caller.address, args)],
    [fixture.payer, caller],
  );
  if (!rec.ok) {
    throw new Error(`reduce_only_close failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec.sig;
}

// §3.11 `cancel_all`: caller (any signer), policy, authority_pda,
// trader_account, market, perp_asset_map, log_authority, global_configuration,
// phoenix_program, then the CancelAllPlusConditional tails
// (gti, atb, spline, trader_conditional_orders).
function cancelIx(fixture, callerAddress) {
  const ownerAddress = fixture.owner.address;
  const traderAccount = traderAccountPda(ownerAddress);
  const data = coder.instruction.encode("cancel_all", {});
  return {
    programAddress: GUARDIAN_PROGRAM_ID,
    accounts: [
      { address: callerAddress, role: 2 }, // permissionless signer
      { address: policyPda(ownerAddress), role: 1 }, // policy (mut)
      { address: authorityPda(ownerAddress), role: 1 }, // signs the CPI (writable)
      { address: traderAccount, role: 1 },
      { address: publicKey(SOL_PERP_MARKET).toBase58(), role: 1 }, // orderbook (mut)
      { address: PERP_ASSET_MAP, role: 1 },
      { address: PHOENIX_LOG_AUTHORITY, role: 0 },
      { address: PHOENIX_GLOBAL_CONFIGURATION, role: 1 },
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: GLOBAL_TRADER_INDEX[0], role: 1 },
      { address: ACTIVE_TRADER_BUFFER[0], role: 1 },
      { address: SPLINE, role: 1 },
      { address: conditionalOrdersPda(traderAccount), role: 1 },
    ],
    data,
  };
}

// Sends `cancel_all` expecting SUCCESS; returns the receipt signature.
async function cancelTxOk(fixture, caller) {
  const rec = await sendTx(
    fixture.litesvm,
    [nonceInstruction(fixture), cancelIx(fixture, caller.address)],
    [fixture.payer, caller],
  );
  if (!rec.ok) {
    throw new Error(`cancel_all failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec.sig;
}

// Builds the §3.9 `order` instruction (the 05 pattern) — the position source
// for the close tests and the owner's reduce-only path in the killed-state test.
function orderIx(fixture, signerAddress, args) {
  const ownerAddress = fixture.owner.address;
  const data = coder.instruction.encode("order", {
    o: {
      market: publicKey(args.market),
      side: args.side,
      notional_usd_cents: new BN(args.notional_usd_cents),
      risk_class: args.risk_class,
      kind: args.kind ?? { Market: {} },
      limit_price_q64: args.limit_price_q64 === null || args.limit_price_q64 === undefined ? null : new BN(args.limit_price_q64),
    },
  });
  return {
    programAddress: GUARDIAN_PROGRAM_ID,
    accounts: [
      { address: signerAddress, role: 2 },
      { address: policyPda(ownerAddress), role: 1 },
      { address: authorityPda(ownerAddress), role: 1 },
      { address: traderAccountPda(ownerAddress), role: 1 },
      { address: publicKey(args.market).toBase58(), role: 1 },
      { address: PERP_ASSET_MAP, role: 1 },
      { address: PHOENIX_LOG_AUTHORITY, role: 0 },
      { address: PHOENIX_GLOBAL_CONFIGURATION, role: 1 },
      { address: HAWKEYE_PROGRAM_ID, role: 0 },
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: GLOBAL_TRADER_INDEX[0], role: 1 },
      { address: ACTIVE_TRADER_BUFFER[0], role: 1 },
      { address: SPLINE, role: 1 },
    ],
    data,
  };
}

async function orderTx(fixture, signer, args) {
  const rec = await sendTx(
    fixture.litesvm,
    [nonceInstruction(fixture), orderIx(fixture, signer.address, args)],
    [fixture.payer, signer],
  );
  if (!rec.ok) {
    const err = new Error(`order failed: ${rec.errName}\n${rec.logs.join("\n")}`);
    err.sig = rec.sig;
    throw err;
  }
  return rec.sig;
}

// Creates the owner's SPL token account (raw create + InitializeAccount3).
async function createOwnerTokenAccount(fixture, owner) {
  const { litesvm } = fixture;
  const tokenAccountKeypair = Keypair.generate();
  const tokenSigner = await createKeyPairSignerFromBytes(tokenAccountKeypair.secretKey);
  const tokenAccount = tokenSigner.address;
  const accountLen = 165n;
  const lamports = litesvm.minimumBalanceForRentExemption(accountLen);
  const createData = Buffer.alloc(52);
  createData.writeBigUInt64LE(lamports, 4);
  createData.writeBigUInt64LE(accountLen, 12);
  createData.set(new PublicKey(SPL_TOKEN_PROGRAM).toBytes(), 20);
  const initializeData = Buffer.alloc(1 + 32 + 32);
  initializeData[0] = 18; // SPL InitializeAccount3
  initializeData.set(new PublicKey(owner.address).toBytes(), 1);
  initializeData.set(new PublicKey(COLLATERAL_MINT).toBytes(), 33);
  const rec = await sendTx(
    litesvm,
    [
      {
        programAddress: SYSTEM_PROGRAM,
        accounts: [
          { address: fixture.payer.address, role: 3 },
          { address: tokenAccount, role: 3 },
        ],
        data: createData,
      },
      {
        programAddress: SPL_TOKEN_PROGRAM,
        accounts: [
          { address: tokenAccount, role: 1 },
          { address: COLLATERAL_MINT, role: 0 },
          { address: owner.address, role: 0 },
        ],
        data: Buffer.from(initializeData),
      },
    ],
    [fixture.payer, tokenSigner],
  );
  if (!rec.ok) {
    throw new Error(`create token account failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return tokenAccount;
}

// Mints fresh collateral and deposits it into Phoenix as the trader wallet.
async function depositCollateral(fixture, owner, usdAtoms) {
  const mintAuthority = await fixtureMintAuthority();
  const tokenAccount = await createOwnerTokenAccount(fixture, owner);
  const mintToData = Buffer.alloc(9);
  mintToData[0] = 7; // SPL MintTo
  mintToData.writeBigUInt64LE(usdAtoms, 1);
  const mintTo = {
    programAddress: SPL_TOKEN_PROGRAM,
    accounts: [
      { address: COLLATERAL_MINT, role: 1 },
      { address: tokenAccount, role: 1 },
      { address: mintAuthority.address, role: 2 },
    ],
    data: mintToData,
  };
  const mintRec = await sendTx(fixture.litesvm, [mintTo], [fixture.payer, mintAuthority]);
  if (!mintRec.ok) {
    throw new Error(`mintTo failed: ${mintRec.errName}\n${mintRec.logs.join("\n")}`);
  }
  const deposit = buildDepositFundsIx({
    trader: owner.address,
    mint: COLLATERAL_MINT,
    traderAccount: traderAccountPda(owner.address),
    traderTokenAccount: tokenAccount,
    globalVault: GLOBAL_VAULT,
    globalTraderIndex: GLOBAL_TRADER_INDEX,
    activeTraderBuffer: ACTIVE_TRADER_BUFFER,
    amount: usdAtoms,
  });
  const depositRec = await sendTx(fixture.litesvm, [deposit], [fixture.payer, owner]);
  if (!depositRec.ok) {
    throw new Error(`deposit failed: ${depositRec.errName}\n${depositRec.logs.join("\n")}`);
  }
}

// UTC baseline for the S-11 promotion (the 05/06/07 pattern): snapshot at
// 23:30 pre-midnight, promote at 00:10.
const BASELINE_TAKEN_AT = 1_735_689_600n - 1800n;

// Armed + funded fixture (the 05 pattern) with a valid promoted baseline (the
// risk-increasing OPEN needs it — the exits deliberately do not) and the
// conditional-orders account the cancel surface needs.
async function armedAndFunded(ropeOverrides = {}) {
  const fixture = await loadFixture();
  fixture.nonce = 0;
  const traderAccount = await registerTraderAccount(fixture, fixture.owner);
  await delegateAndArm({ fixture, traderAccount, rope: { ...DEMO_ROPE, ...ropeOverrides } });
  await createConditionalOrdersAccount(fixture, fixture.owner.address);
  await depositCollateral(fixture, fixture.owner, DEPOSIT_ATOMS);
  setClock(fixture, BASELINE_TAKEN_AT);
  await sendSnapshotEquity(fixture, fixture.stranger);
  setClock(fixture, BASELINE_TAKEN_AT + 2400n); // 00:10 — promotion fires
  await sendSnapshotEquity(fixture, fixture.stranger);
  return fixture;
}

const BUY_RISK_INCREASING = {
  market: SOL_PERP_MARKET,
  side: { Long: {} },
  risk_class: { RiskIncreasing: {} },
};

const REDUCE_ONLY_SELL = {
  market: SOL_PERP_MARKET,
  side: { Short: {} },
  risk_class: { ReduceOnly: {} },
};

// Owner-signed transition helper (the 04/05 pattern): kill.
async function killPolicy(fixture) {
  const data = coder.instruction.encode("kill", {});
  const rec = await sendTx(
    fixture.litesvm,
    [
      nonceInstruction(fixture),
      {
        programAddress: GUARDIAN_PROGRAM_ID,
        accounts: [
          { address: fixture.owner.address, role: 3 },
          { address: policyPda(fixture.owner.address), role: 1 },
        ],
        data,
      },
    ],
    [fixture.payer, fixture.owner],
  );
  if (!rec.ok) {
    throw new Error(`kill failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec;
}

// OrderSettled events of a receipt (lockstep across all four tests).
function settledEvents(sig) {
  return decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled");
}

// --- tests ------------------------------------------------------------------------

test("stranger_can_reduce_only_close — open order-path position, stranger close lands ReduceOnly", async () => {
  const fixture = await armedAndFunded();

  // Position source: an order-path fill (the 05/07 pattern).
  const open = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 200_000 });
  strictEqual(settledEvents(open).length, 1);

  // ANY signer — the fixture stranger, never the owner or an agent — closes.
  const sig = await closeTxOk(fixture, fixture.stranger);
  const settled = settledEvents(sig);
  strictEqual(settled.length, 1);
  // S-4 (Task 10, third site per the fix-round ruling): the close filled and
  // the authenticated response evidences executed lots — `filled`.
  strictEqual(settled[0].data.outcome.Filled !== undefined, true);
  strictEqual(settled[0].data.risk_class.ReduceOnly !== undefined, true);
  // The long position closes with a sell-side order.
  strictEqual(settled[0].data.side.Short !== undefined, true);
  strictEqual(settled[0].data.market.toBase58(), SOL_PERP_MARKET);
  strictEqual(settled[0].data.agent_key.toBase58(), fixture.stranger.address);
  strictEqual(settled[0].data.notional_usd_cents.toNumber() > 0, true);
});

test("stranger_can_cancel_all — permissionless CancelAllPlusConditional lands the cancel receipt", async () => {
  const fixture = await armedAndFunded();

  const sig = await cancelTxOk(fixture, fixture.stranger);
  const settled = settledEvents(sig);
  strictEqual(settled.length, 1);
  // §3.11's own receipt: risk_class cancel, outcome filled — the venue aborts
  // on failure, so CPI success is the cancel's evidence.
  strictEqual(settled[0].data.risk_class.Cancel !== undefined, true);
  strictEqual(settled[0].data.outcome.Filled !== undefined, true);
  strictEqual(settled[0].data.agent_key.toBase58(), fixture.stranger.address);
  // The venue CPI ran and which instruction it ran (log evidence).
  strictEqual(
    logsOf(sig).some((line) => line.includes("Cancel All Plus Conditional")),
    true,
  );
});

test("exits_pass_in_killed_state — kill first, then stranger close passes and the owner reduce-only path is unaffected", async () => {
  const fixture = await armedAndFunded({ max_leverage: 1 });

  const open = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 200_000 });
  strictEqual(settledEvents(open).length, 1);
  await killPolicy(fixture);

  // The OWNER's reduce-only order still passes under the kill (§5.5 carve-out).
  const ownerSig = await orderTx(fixture, fixture.owner, { ...REDUCE_ONLY_SELL, notional_usd_cents: 100_000 });
  const ownerSettled = settledEvents(ownerSig);
  strictEqual(ownerSettled.length, 1);
  strictEqual(ownerSettled[0].data.risk_class.ReduceOnly !== undefined, true);

  // And a STRANGER's permissionless close passes too — de-risking is never
  // gated on trip state (S-2). S-4 (Task 10, third site): the fill is
  // authenticated — `filled`.
  const sig = await closeTxOk(fixture, fixture.stranger);
  const settled = settledEvents(sig);
  strictEqual(settled.length, 1);
  strictEqual(settled[0].data.risk_class.ReduceOnly !== undefined, true);
  strictEqual(settled[0].data.outcome.Filled !== undefined, true);
});

test("exits_refused_after_revoke — NotDelegated misuse aborts on both exits (§6 landing split)", async () => {
  const fixture = await loadFixture();
  fixture.nonce = 0;
  const traderAccount = await registerTraderAccount(fixture, fixture.owner);
  await delegateAndArm({ fixture, traderAccount });
  // Minimal fixture — no deposit, no conditional account: the delegation check
  // aborts before every read and every CPI.
  await revokeDelegation({ fixture, traderAccount });

  // reduce_only_close: NotDelegated abort (§6 misuse, not a refusal landing).
  let closeSig = null;
  await rejects(async () => {
    const rec = await sendTx(
      fixture.litesvm,
      [nonceInstruction(fixture), closeIx(fixture, fixture.stranger.address)],
      [fixture.payer, fixture.stranger],
    );
    closeSig = rec.sig;
    throw new Error("reduce_only_close unexpectedly succeeded");
  });
  expectAbort(closeSig, "NotDelegated");

  // cancel_all: the same landing.
  let cancelSig = null;
  await rejects(async () => {
    const rec = await sendTx(
      fixture.litesvm,
      [nonceInstruction(fixture), cancelIx(fixture, fixture.stranger.address)],
      [fixture.payer, fixture.stranger],
    );
    cancelSig = rec.sig;
    throw new Error("cancel_all unexpectedly succeeded");
  });
  expectAbort(cancelSig, "NotDelegated");
});
