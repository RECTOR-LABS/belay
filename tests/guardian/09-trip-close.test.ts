// Task 9: §3.13 `trip_close` — the permissionless, condition-gated auto-close
// (FR-09, S-2, ADR-6) with REAL CPI landing (G-2) and Flight builder fee
// accrual (G-3). Both gates read on-chain in THAT transaction: the policy's
// `auto_close_enabled` and `D = baseline − E_now ≥ daily_loss_limit_usd_cents`
// with E_now via Hawkeye ViewMargin; either false is a `ConditionNotMet`
// misuse abort (§6: a caller probing the gate — no on-chain landing). The
// close is reduce-only by construction, bounded by the policy's
// `max_slippage_bp`, and makes ONE attempt per transaction (keeper retry is
// SPEC-BE §9's job, never the program's). The CPI routes through Flight's
// `proxy_instruction` with the program's builder code (the fixture's taker1
// registered via the `try_setup_flight_builder` legs), so the builder fee
// accrues in the fill transaction (G-3 evidence: fee account delta > 0).
//
// Band reality (the Task 8 reviewer's ruling carried here): §3.13's band
// bound has no client price to compare — the close's expected price IS the
// Hawkeye mark, so the §3.9 check-8 deviation is 0 by construction and
// `SlippageBandExceeded` cannot fire program-side on this path. The band's
// only enforceable form is the venue packet bound (`price_in_ticks` =
// mark ∓ band); `band_breach_refused_once` pins that closest real landing —
// a zero-band rope bounds the IOC packet at the mark exactly, the venue
// fills nothing, and the program never retries inside the transaction.
import { createHash } from "node:crypto";
import { deepStrictEqual, strictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { BorshCoder, BN } from "@coral-xyz/anchor";
import { buildDepositFundsIx, buildWithdrawFundsIx } from "@ellipsis-labs/rise";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ComputeBudget } from "litesvm";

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
  pusherResumed,
  registerTraderAccount,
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
const WITHDRAW_QUEUE = FIXTURE_JSON.addresses.withdrawQueue;
const GLOBAL_TRADER_INDEX = FIXTURE_JSON.addresses.globalTraderIndex;
const ACTIVE_TRADER_BUFFER = FIXTURE_JSON.addresses.activeTraderBuffer;
const SPLINE = FIXTURE_JSON.markets.find((m) => m.symbol === "SOL").spline;
const COLLATERAL_MINT = FIXTURE_JSON.mints.find((m) => m.name === "phoenixCollateral").pubkey;
const SPL_TOKEN_PROGRAM = FIXTURE_JSON.programs.splToken;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

const GUARDIAN_PROGRAM_ID = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";
const FLIGHT_PROGRAM_ID = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";
const MAINNET_RPC = "https://api.mainnet-beta.solana.com";
const BINARIES_DIR = path.join(repoRoot, ".cache", "binaries");
const FLIGHT_SO = path.join(BINARIES_DIR, "phoenix_flight.so");

// The program's builder code stand-in: a fixture actor with a real Phoenix
// trader account (register_builder requires one), registered through the
// `try_setup_flight_builder` legs — flight init, the collateral-transfer
// permission, builder registration. G-3's fee lands in the builder's PHOENIX
// TRADER ACCOUNT collateral (vault-tracked; the measured `collected fee`
// accrues there with a zero SPL-ATA delta), read via a top-level Hawkeye
// view_margin in the fee test.
const BUILDER_ACTOR = FIXTURE_JSON.actors.find((a) => a.name === "taker1");
const BUILDER_FEE_BPS = 100n; // 1% builder fee; flight init caps the exchange-wide fee at 100 bps (the LiteSVM default)

// $10,000.00 deposited; $600 withdrawn overnight (the 06 pattern).
const DEPOSIT_ATOMS = 10_000_000_000n;
const OVERNIGHT_WITHDRAW_ATOMS = 600_000_000n;

// UTC baseline promotion (the 05/06/08 pattern): snapshot 23:30 pre-midnight,
// promote at 00:10.
const BASELINE_TAKEN_AT = 1_735_689_600n - 1800n;
const T_PRE = BASELINE_TAKEN_AT;
const T_POST = BASELINE_TAKEN_AT + 2400n;

function publicKey(address) {
  return address instanceof PublicKey ? address : new PublicKey(address);
}

function disc(name) {
  return Buffer.from(createHash("sha256").update(name).digest().subarray(0, 8));
}

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

// Deterministic fixture signer (same derivation the harness uses for fixture
// signers; actors carry their own seed — BUILDER_ACTOR.seed).
async function fixtureSignerBySeed(seed) {
  const seedBytes = createHash("sha256").update(`${FIXTURE_JSON.keypairBaseSeed}-${seed}`).digest();
  return await createKeyPairSignerFromBytes(Keypair.fromSeed(seedBytes).secretKey);
}

function phoenixSeeds(seeds) {
  return PublicKey.findProgramAddressSync(seeds, publicKey(PHOENIX_PROGRAM_ID))[0].toBase58();
}

function flightSeeds(seeds) {
  return PublicKey.findProgramAddressSync(seeds, publicKey(FLIGHT_PROGRAM_ID))[0].toBase58();
}

// Flight PDA legs (phoenix-rise-ix flight/constants.rs seeds, mirrored).
function flightGlobalState() {
  return flightSeeds([publicKey(PHOENIX_PROGRAM_ID).toBytes(), Buffer.from("global_state")]);
}

function flightCollateralTransferAuthority() {
  return flightSeeds([Buffer.from("collateral_transfer_authority"), publicKey(PHOENIX_PROGRAM_ID).toBytes()]);
}

// `["phoenix_program", builder_authority, "builder_state"]` on Flight.
function flightBuilderState(builderAuthority) {
  return flightSeeds([publicKey(PHOENIX_PROGRAM_ID).toBytes(), publicKey(builderAuthority).toBytes(), Buffer.from("builder_state")]);
}

// `["permission", root_authority, flight_collateral_transfer_authority]` on
// Phoenix — the account that lets Flight collect builder fees for delegated
// orders (the Rust fixture grants it permission bit 15: AuthorizedTransferCollateral).
function flightPermissionPda(rootAuthority) {
  return phoenixSeeds([Buffer.from("permission"), publicKey(rootAuthority).toBytes(), publicKey(flightCollateralTransferAuthority()).toBytes()]);
}

// Dumps the real Flight binary from mainnet and registers it on the test's
// LiteSVM instance (same pattern the harness uses for Phoenix/Hawkeye).
function loadFlightBinary(svm) {
  const { spawnSync } = require("node:child_process");
  const { existsSync, mkdirSync } = require("node:fs");
  if (!existsSync(FLIGHT_SO)) {
    mkdirSync(BINARIES_DIR, { recursive: true });
    const res = spawnSync("solana", ["-u", MAINNET_RPC, "program", "dump", FLIGHT_PROGRAM_ID, FLIGHT_SO], { encoding: "utf8" });
    if (res.status !== 0 || !existsSync(FLIGHT_SO)) {
      throw new Error(`solana program dump ${FLIGHT_PROGRAM_ID} failed: ${res.stderr || res.stdout}`);
    }
  }
  svm.addProgramFromFile(FLIGHT_PROGRAM_ID, FLIGHT_SO);
}

// The `try_setup_flight_builder` legs under this harness: flight `global:init`
// (100 bps fee cap — the LiteSVM default), the collateral-transfer permission
// granted to Flight's authority by the exchange root authority (the fixture
// payer), and `register_builder` for the program's builder code stand-in.
async function setupFlightBuilder(fixture) {
  const svm = fixture.litesvm;
  loadFlightBinary(svm);
  const payer = fixture.payer;
  const globalState = flightGlobalState();
  const initRec = await sendTx(svm, [{
    programAddress: FLIGHT_PROGRAM_ID,
    accounts: [
      { address: globalState, role: 1 },
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: payer.address, role: 3 },
      { address: SYSTEM_PROGRAM, role: 0 },
    ],
    data: Buffer.concat([disc("global:init"), u64le(100)]),
  }], [payer]);
  if (!initRec.ok) throw new Error(`flight init failed: ${initRec.errName}\n${initRec.logs.join("\n")}`);

  // The exchange root authority is the fixture's DETERMINISTIC payer (the
  // authority set the replayed initializeExchange wrote — decoded via the
  // SDK's GlobalConfiguration codec). Production's grant (read from mainnet,
  // Probe 0): parent = the live exchange root, user = the flight
  // collateral-transfer authority, flags = bit 15 (0x8000) — transplanted
  // here under the fixture's own root.
  const rootSigner = await fixtureSignerBySeed("payer");
  const rootAuthority = rootSigner.address;
  const cta = flightCollateralTransferAuthority();
  const permission = flightPermissionPda(rootAuthority);
  const createRec = await sendTx(svm, [{
    programAddress: PHOENIX_PROGRAM_ID,
    accounts: [
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: PHOENIX_LOG_AUTHORITY, role: 0 },
      { address: payer.address, role: 3 },
      { address: permission, role: 1 },
      { address: rootAuthority, role: 0 },
      { address: cta, role: 0 },
      { address: SYSTEM_PROGRAM, role: 0 },
    ],
    data: disc("global:create_permission"),
  }], [payer]);
  if (!createRec.ok) throw new Error(`create_permission failed: ${createRec.errName}\n${createRec.logs.join("\n")}`);
  const setRec = await sendTx(svm, [{
    programAddress: PHOENIX_PROGRAM_ID,
    accounts: [
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: PHOENIX_LOG_AUTHORITY, role: 0 },
      { address: permission, role: 1 },
      { address: rootAuthority, role: 2 },
      { address: cta, role: 0 },
    ],
    data: Buffer.concat([disc("global:set_permission"), u64le(1n << 15n), Buffer.from([0, 0])]),
  }], [payer, rootSigner]);
  if (!setRec.ok) throw new Error(`set_permission failed: ${setRec.errName}\n${setRec.logs.join("\n")}`);
  const permRaw = svm.getAccount(permission);
  const permData = Buffer.from(permRaw.data);
  const permFlags = permData.readBigUInt64LE(80);
  strictEqual(permData.length, 168);
  strictEqual(new PublicKey(permData.subarray(8, 40)).toBase58(), rootAuthority);
  strictEqual(new PublicKey(permData.subarray(40, 72)).toBase58(), flightCollateralTransferAuthority());
  strictEqual(permFlags, 1n << 15n);


  const builderAuthority = BUILDER_ACTOR.pubkey;
  const builderSigner = await fixtureSignerBySeed(BUILDER_ACTOR.seed);
  const builderState = flightSeeds([publicKey(PHOENIX_PROGRAM_ID).toBytes(), publicKey(builderAuthority).toBytes(), Buffer.from("builder_state")]);
  const regRec = await sendTx(svm, [{
    programAddress: FLIGHT_PROGRAM_ID,
    accounts: [
      { address: globalState, role: 0 },
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: builderAuthority, role: 3 },
      { address: BUILDER_ACTOR.traderAccount, role: 1 },
      { address: builderState, role: 1 },
      { address: SYSTEM_PROGRAM, role: 0 },
    ],
    data: Buffer.concat([disc("global:register_builder"), Buffer.from([0, 0]), u64le(BUILDER_FEE_BPS)]),
  }], [payer, builderSigner]);
  if (!regRec.ok) throw new Error(`register_builder failed: ${regRec.errName}\n${regRec.logs.join("\n")}`);

  return { builderAuthority, builderTraderAccount: BUILDER_ACTOR.traderAccount, builderFeeAccount: BUILDER_ACTOR.phoenixTokenAccount, rootAuthority };
}

// Varies every transaction message so LiteSVM never rejects a repeated shape
// as a duplicate (the harness sendTx note); payer-signed.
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
  createData.set(publicKey(SPL_TOKEN_PROGRAM).toBytes(), 20);
  const initializeData = Buffer.alloc(1 + 32 + 32);
  initializeData[0] = 18; // SPL InitializeAccount3
  initializeData.set(publicKey(owner.address).toBytes(), 1);
  initializeData.set(publicKey(COLLATERAL_MINT).toBytes(), 33);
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

// The fixture's deterministic collateral mint authority (the harness's
// seedCollateralMint derivation).
async function fixtureMintAuthority() {
  const seedBytes = createHash("sha256").update(`${FIXTURE_JSON.keypairBaseSeed}-payer`).digest();
  return await createKeyPairSignerFromBytes(Keypair.fromSeed(seedBytes).secretKey);
}

// Mints fresh collateral and deposits it into Phoenix as the trader wallet.
// Returns the token account so the withdrawal leg can reuse it as destination.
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
  return tokenAccount;
}

// Real Phoenix withdrawal — the overnight equity move (the 06 pattern):
// collateral leaves the trader back into the owner's token account.
async function withdrawCollateral(fixture, owner, usdAtoms, destinationTokenAccount) {
  const withdraw = buildWithdrawFundsIx({
    trader: owner.address,
    traderAccount: traderAccountPda(owner.address),
    mint: COLLATERAL_MINT,
    perpAssetMap: PERP_ASSET_MAP,
    destinationTokenAccount,
    globalVault: GLOBAL_VAULT,
    withdrawQueue: WITHDRAW_QUEUE,
    globalTraderIndex: GLOBAL_TRADER_INDEX,
    activeTraderBuffer: ACTIVE_TRADER_BUFFER,
    amount: usdAtoms,
  });
  const rec = await sendTx(fixture.litesvm, [withdraw], [fixture.payer, owner]);
  if (!rec.ok) {
    throw new Error(`withdraw failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
}

// Armed + funded fixture with the promoted baseline and the Flight builder
// legs (each test drives the gate state it needs from here). The instance
// compute budget rises to 500k CU: the gated close carries three Hawkeye
// views plus the Flight proxy + Phoenix order CPIs — over the 200k default
// (measured: the packet landed but the budget expired before the receipt).
async function armedAndFunded(ropeOverrides = {}) {
  const fixture = await loadFixture();
  fixture.nonce = 0;
  loadFlightBinary(fixture.litesvm);
  const budget = new ComputeBudget();
  budget.computeUnitLimit = 500_000n;
  fixture.litesvm.withComputeBudget(budget);
  fixture.flight = await setupFlightBuilder(fixture);
  const traderAccount = await registerTraderAccount(fixture, fixture.owner);
  await delegateAndArm({ fixture, traderAccount, rope: { ...DEMO_ROPE, ...ropeOverrides } });
  fixture.depositTokenAccount = await depositCollateral(fixture, fixture.owner, DEPOSIT_ATOMS);
  setClock(fixture, T_PRE);
  await sendSnapshotEquity(fixture, fixture.stranger);
  setClock(fixture, T_POST); // 00:10 — promotion fires
  await sendSnapshotEquity(fixture, fixture.stranger);
  return fixture;
}

// Moves equity below baseline − limit with a real withdrawal (the 06
// overnight pattern): 200-slot cooldown jump first, then $600 out. The venue
// quotes a withdrawal against the OPEN position off the live mark, and the
// cooldown jump staled the oracle publish slot past its withdrawal tolerance
// (measured: WithdrawQuoteCollateral refuses a 200-slot-stale mark), so the
// pusher resumes first — the same isolation the 06 overnight test used.
async function pushBelowLimit(fixture) {
  setClock(fixture, T_POST, 200n);
  await pusherResumed(fixture, T_POST + 2n);
  await withdrawCollateral(fixture, fixture.owner, OVERNIGHT_WITHDRAW_ATOMS, fixture.depositTokenAccount);
  setClock(fixture, T_POST + 4n);
}

const BUY_RISK_INCREASING = {
  market: SOL_PERP_MARKET,
  side: { Long: {} },
  risk_class: { RiskIncreasing: {} },
  notional_usd_cents: 200_000,
};

// Builds the §3.9 `order` instruction (the 05/08 pattern) — the position
// source for the close tests.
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
    throw new Error(`order failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec.sig;
}

// Owner-only toggle (§3.5) — the gate trip_close reads on-chain.
async function setAutoClose(fixture, enabled) {
  const data = coder.instruction.encode("set_auto_close", { enabled });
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
    throw new Error(`set_auto_close failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec;
}

// Owner-only rope overwrite (§3.2) — never lifts trip state.
async function setLimits(fixture, rope) {
  const data = coder.instruction.encode("set_limits", {
    rope: {
      ...rope,
      daily_loss_limit_usd_cents: new BN(rope.daily_loss_limit_usd_cents),
      markets_allowlist: rope.markets_allowlist.map((k) => publicKey(k)),
    },
  });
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
    throw new Error(`set_limits failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec;
}

// §3.13 `trip_close(market)`: caller (any signer), policy, authority_pda,
// trader_account, market, oracle_price_account (the fixture's perp asset map
// — the delegated oracle surface, the Task 5/7 recorded finding),
// flight_program + phoenix_program (the CPI targets), log_authority,
// global_configuration, hawkeye_program, then the order-CPI index tails
// (gti, atb, spline) and the Flight builder legs (builder_authority,
// builder_trader_account, exchange root authority, collateral-transfer
// permission PDA).
function tripCloseIx(fixture, callerAddress, args = {}) {
  const ownerAddress = fixture.owner.address;
  const flight = fixture.flight;
  const data = coder.instruction.encode("trip_close", {
    market: publicKey(args.market ?? SOL_PERP_MARKET),
  });
  return {
    programAddress: GUARDIAN_PROGRAM_ID,
    accounts: [
      { address: callerAddress, role: 2 }, // permissionless signer
      { address: policyPda(ownerAddress), role: 1 }, // policy (mut)
      { address: authorityPda(ownerAddress), role: 1 }, // signs the CPI (writable)
      { address: traderAccountPda(ownerAddress), role: 1 },
      { address: publicKey(args.market ?? SOL_PERP_MARKET).toBase58(), role: 1 }, // orderbook (mut)
      { address: PERP_ASSET_MAP, role: 1 }, // oracle_price_account (mut)
      { address: FLIGHT_PROGRAM_ID, role: 0 },
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: PHOENIX_LOG_AUTHORITY, role: 0 },
      { address: PHOENIX_GLOBAL_CONFIGURATION, role: 1 },
      { address: HAWKEYE_PROGRAM_ID, role: 0 },
      { address: GLOBAL_TRADER_INDEX[0], role: 1 },
      { address: ACTIVE_TRADER_BUFFER[0], role: 1 },
      { address: SPLINE, role: 1 },
      { address: flight.builderAuthority, role: 0 },
      { address: flight.builderTraderAccount, role: 1 },
      { address: flightGlobalState(), role: 0 },
      { address: flightBuilderState(flight.builderAuthority), role: 0 },
      { address: flightCollateralTransferAuthority(), role: 0 },
      { address: flight.rootAuthority, role: 0 },
      { address: flightPermissionPda(flight.rootAuthority), role: 1 },
    ],
    data,
  };
}

// Sends `trip_close`; returns the RAW receipt (tests assert different
// landings: success, refusal, abort).
async function tripCloseTx(fixture, caller, args = {}) {
  return await sendTx(
    fixture.litesvm,
    [nonceInstruction(fixture), tripCloseIx(fixture, caller.address, args)],
    [fixture.payer, caller],
  );
}

// Sends `trip_close` expecting SUCCESS; returns the receipt signature.
async function tripCloseTxOk(fixture, caller, args = {}) {
  const rec = await tripCloseTx(fixture, caller, args);
  if (!rec.ok) {
    throw new Error(`trip_close failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec.sig;
}

function settledEvents(sig) {
  return decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled");
}

// The builder's Phoenix collateral (quote lots): a top-level Hawkeye
// `view_margin` on the builder's trader account — the fee lands IN the
// builder trader account (Phoenix collateral, vault-tracked), not its SPL
// ATA (measured: `collected fee` accrued with a zero ATA delta). The return
// payload is the plain `ViewMarginReturn` layout: magic@0, …,
// `effective_collateral_quote_lots` i64 @24.
async function builderCollateralQuoteLots(fixture) {
  const disc = Buffer.from(createHash("sha256").update("global:view_margin").digest().subarray(0, 8));
  const rec = await sendTx(
    fixture.litesvm,
    [
      nonceInstruction(fixture),
      {
        programAddress: HAWKEYE_PROGRAM_ID,
        accounts: [
          { address: PHOENIX_PROGRAM_ID, role: 0 },
          { address: PHOENIX_GLOBAL_CONFIGURATION, role: 1 },
          { address: GLOBAL_TRADER_INDEX[0], role: 1 },
          { address: ACTIVE_TRADER_BUFFER[0], role: 1 },
          { address: PERP_ASSET_MAP, role: 1 },
          { address: fixture.flight.builderTraderAccount, role: 1 },
        ],
        data: disc,
      },
    ],
    [fixture.payer],
  );
  if (!rec.ok) {
    throw new Error(`hawkeye view_margin failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  const returnLine = rec.logs.find((line) => line.startsWith("Program return: " + HAWKEYE_PROGRAM_ID));
  if (!returnLine) throw new Error("hawkeye view_margin returned no data");
  const payload = Buffer.from(returnLine.slice("Program return: ".length + HAWKEYE_PROGRAM_ID.length + 1), "base64");
  return Number(payload.readBigInt64LE(24));
}

// --- tests ------------------------------------------------------------------------

test("trip_close_refused_when_toggle_off — ConditionNotMet misuse abort (S-9k)", async () => {
  const fixture = await armedAndFunded();
  // O-3 default: the toggle was never set. The gate reads the policy on-chain
  // in THIS transaction and aborts — §6: a caller probing the gate, not a
  // domain event, so the transaction produces no on-chain landing.
  const rec = await tripCloseTx(fixture, fixture.stranger);
  expectAbort(rec.sig, "ConditionNotMet");
});

// §5.4 row (FR-04, S-12): the loss condition HOLDS but the toggle was never
// set — the gate's first leg fails even with D ≥ limit, so no close is sent.
// The refusal leg of the same row (the risk-increasing order typing
// `DailyLossLimit` once D crosses) lives in 06
// (`overnight_move_measured_from_last_snapshot`); this pins the close leg.
test("daily_loss_crossed_toggle_off_sends_no_close — D ≥ limit with the toggle off: no close is sent (FR-04)", async () => {
  const fixture = await armedAndFunded();
  const open = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);
  strictEqual(settledEvents(open).length, 1);
  await pushBelowLimit(fixture); // D ≈ 60_000 ≥ the 50_000-cent limit
  const rec = await tripCloseTx(fixture, fixture.stranger);
  expectAbort(rec.sig, "ConditionNotMet");
  // The abort is the gate reading the policy in THIS transaction — no close
  // reached the venue: no Phoenix program frame exists anywhere in the logs.
  deepStrictEqual(logsOf(rec.sig).filter((line) => line.includes(PHOENIX_PROGRAM_ID)), []);
});

test("refused_when_condition_false — toggle on, D < limit → ConditionNotMet", async () => {
  const fixture = await armedAndFunded();
  await setAutoClose(fixture, true);
  // Toggle armed but equity equals the baseline: D = 0 < the 50_000-cent
  // limit — the second gate leg fails live (E_now via Hawkeye ViewMargin).
  const rec = await tripCloseTx(fixture, fixture.stranger);
  expectAbort(rec.sig, "ConditionNotMet");
});

test("lands_when_armed_and_loss_limit_reached — G-2: the CPI close lands (slot + signature)", async () => {
  const fixture = await armedAndFunded();
  const flight = fixture.flight;

  // Position source: an order-path fill (the 05/08 pattern) while D < limit.
  const open = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);
  strictEqual(settledEvents(open).length, 1);

  // Overnight the account crosses the limit (a real Phoenix withdrawal):
  // D = 1_000_000 − ~939_930 ≈ 60_070 ≥ the 50_000-cent rope limit.
  await pushBelowLimit(fixture);
  await setAutoClose(fixture, true);

  const slotBefore = fixture.litesvm.getClock().slot;
  const sig = await tripCloseTxOk(fixture, fixture.stranger);
  const landedSlot = fixture.litesvm.getClock().slot;

  const settled = settledEvents(sig);
  strictEqual(settled.length, 1);
  strictEqual(settled[0].data.risk_class.ReduceOnly !== undefined, true);
  // S-4 honesty (Task 10): the fill receipt stays `unknown` here — the
  // Flight proxy's post-fill settlement leg consumes the inner response
  // (vendor-measured), so the fill bound genuinely cannot be confirmed from
  // return data; a PRESENT but unauthenticatable response would refuse
  // `BadReturnData` instead. Never a guessed `filled` (§7).
  strictEqual(settled[0].data.outcome.Unknown !== undefined, true);
  // The long position closes with a sell-side order.
  strictEqual(settled[0].data.side.Short !== undefined, true);
  strictEqual(settled[0].data.market.toBase58(), SOL_PERP_MARKET);
  strictEqual(settled[0].data.agent_key.toBase58(), fixture.stranger.address);
  strictEqual(settled[0].data.notional_usd_cents.toNumber() > 0, true);

  // G-2 evidence class: the CPI order LANDED on the LiteSVM chain — the
  // receipt carries the landed slot and the transaction signature is real
  // (this capture becomes evidence/g2.json's shape at Task 14).
  const g2 = {
    signature: sig,
    landed_slot: Number(settled[0].data.landed_slot ?? 0n),
    tx_slot: Number(landedSlot),
    program: GUARDIAN_PROGRAM_ID,
    market: SOL_PERP_MARKET,
    caller: fixture.stranger.address,
    builder_authority: flight.builderAuthority,
  };
  strictEqual(g2.landed_slot > 0, true);
  strictEqual(g2.landed_slot >= Number(slotBefore), true);
  // The venue processed the packet and filled it: the fill's trade-amount
  // line in the transaction logs (the venue's own fill evidence).
  strictEqual(logsOf(sig).some((line) => line.includes("Found trade amount")), true);
});

test("band_breach_refused_once — the band is the venue packet bound; ONE attempt, no retry", async () => {
  // The zero-band rope: `price_in_ticks` = the mark exactly on the sell side,
  // so the bounded IOC packet cannot cross any bid (bids sit below the mark)
  // and fills nothing. The program-side `SlippageBandExceeded` refusal cannot
  // fire on this path by construction (the close's expected price IS the
  // Hawkeye mark — no client price exists to breach; the Task 8 reviewer's
  // ruling carried here) — this test pins the band's closest real landing:
  // the venue packet bound plus ONE attempt, with no retry inside the
  // transaction (keeper retry is SPEC-BE §9's job, never the program's).
  // Open under the demo rope (a zero band would bound the OPEN at the mark
  // too — it would fill nothing), then the owner tightens the rope to zero
  // for the close (set_limits never lifts trip state, §3.2).
  const fixture = await armedAndFunded();
  const open = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);
  strictEqual(settledEvents(open).length, 1);
  await setLimits(fixture, { ...DEMO_ROPE, max_slippage_bp: 0 });
  await pushBelowLimit(fixture);
  await setAutoClose(fixture, true);

  const sig = await tripCloseTxOk(fixture, fixture.stranger);
  const settled = settledEvents(sig);
  strictEqual(settled.length, 1);
  strictEqual(settled[0].data.risk_class.ReduceOnly !== undefined, true);
  // S-4 (Task 10): the response decodes and authenticates, and its executed
  // lots are zero — the packet filled nothing, so the receipt stays honest
  // `unknown`, never a guessed `filled` (§7).
  strictEqual(settled[0].data.outcome.Unknown !== undefined, true);

  // ONE attempt: exactly one venue order packet was submitted in the whole
  // transaction — the program never re-quotes or retries a band breach.
  const logs = logsOf(sig);
  strictEqual(logs.filter((line) => line.includes("Place Market Order")).length, 1);
  // The bounded packet filled nothing (the band excluded every bid): no
  // venue trade-amount line exists.
  strictEqual(logs.some((line) => line.includes("Found trade amount")), false);
});

test("flight_fee_accrues — G-3: builder fee account delta > 0 on the landed close", async () => {
  const fixture = await armedAndFunded();
  const open = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);
  strictEqual(settledEvents(open).length, 1);
  await pushBelowLimit(fixture);
  await setAutoClose(fixture, true);

  const before = await builderCollateralQuoteLots(fixture);
  const sig = await tripCloseTxOk(fixture, fixture.stranger);
  const after = await builderCollateralQuoteLots(fixture);

  const settled = settledEvents(sig);
  strictEqual(settled.length, 1);
  // G-3 evidence: the Flight builder fee accrued to the program's builder
  // code in the fill transaction — the fee account's balance moved.
  strictEqual(after > before, true);
});
