// Task 10: CPI response authentication (S-4) — the security keystone over the
// real Phoenix binaries. After the delegated order CPI, the program decodes
// the matching-engine response (`decode_matching_engine_cpi_response`,
// phoenix-rise) and verifies the return-data program id against the pinned
// id of the program that authors the order CPI's response — Phoenix eternal,
// the matching engine (the Hawkeye VIEW CPIs verify the pinned Hawkeye id the
// same way, in `decode_return`). A decode failure or a wrong program id is
// the §6 domain refusal `BadReturnData`: the order is treated as NOT PLACED —
// successful transaction, `Refusal` event, NO `OrderSettled`, state re-read
// consistent from the trader account (§7, Review Focus #3). A decoded,
// authenticated response whose executed lots are non-zero is the fill
// evidence that upgrades the Task-5 honesty receipt from `Unknown` to
// `Filled`; a zero-fill IOC (the auth data shows no fill) stays `Unknown` —
// never a guessed `filled` (§5, §7).
import { createHash } from "node:crypto";
import { strictEqual } from "node:assert";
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
  expectRefusal,
  HAWKEYE_PROGRAM_ID,
  loadFixture,
  logsOf,
  PHOENIX_GLOBAL_CONFIGURATION,
  PHOENIX_LOG_AUTHORITY,
  PHOENIX_PROGRAM_ID,
  policyPda,
  registerTraderAccount,
  sendSnapshotEquity,
  sendTx,
  setClock,
  SOL_PERP_MARKET,
  traderAccountPda,
  traderSeats,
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

// The forged-venue binary (tests/guardian/forger/): deployed AT the pinned
// Phoenix program id, it succeeds and answers with hostile bytes under the
// pinned program id — a CPI response no decoder accepts.
const FORGER_SO = path.join(repoRoot, "tests", "guardian", "fixtures", "forger.so");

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

// Builds the §3.9 `order` instruction over the harness PDAs and the fixture's
// market tails (one gti arena, one active-trader arena, spline — the layout
// the instruction pins for this slice). The 05 pattern.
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
      { address: policyPda(ownerAddress), role: 1 }, // policy (mut)
      { address: authorityPda(ownerAddress), role: 1 },
      { address: traderAccountPda(ownerAddress), role: 1 },
      { address: publicKey(args.market).toBase58(), role: 1 }, // orderbook (mut)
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

// Sends an `order` as `signer`, padded with a nonce transfer. Throws on abort.
async function orderTx(fixture, signer, args) {
  const rec = await sendTx(
    fixture.litesvm,
    [nonceInstruction(fixture), orderIx(fixture, signer.address, args)],
    [fixture.payer, signer],
  );
  if (!rec.ok) {
    const err = new Error(`order failed: ${rec.errName}`);
    err.sig = rec.sig;
    throw err;
  }
  return rec.sig;
}

// Creates the owner's SPL token account (raw create + InitializeAccount3, the
// 05 pattern) so the Phoenix deposit has tokens to pull.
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

// Mints fresh collateral and deposits it into Phoenix as the trader wallet
// (the 05 pattern — the deposit stays wallet-signed).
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

// Armed policy + funded trader (the 05 pattern): snapshot pre-midnight, cross
// the UTC midnight (the promotion fires), then freeze the clock inside the
// 60-minute freshness window so risk-increasing orders below pass check 4.
const BASELINE_TAKEN_AT = 1_735_689_600n - 1800n; // 2024-12-31T23:30:00Z

async function armedAndFunded(ropeOverrides = {}) {
  const fixture = await loadFixture();
  fixture.nonce = 0;
  const traderAccount = await registerTraderAccount(fixture, fixture.owner);
  await delegateAndArm({ fixture, traderAccount, rope: { ...DEMO_ROPE, ...ropeOverrides } });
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
  notional_usd_cents: 200_000,
};

// Byte offset of `Policy.trip_state` in the serialized account (borsh, no
// padding): 8-byte discriminator + owner_wallet 32 + delegate_state 1 +
// max_leverage 2 + max_notional_per_market_bp 4 + max_notional_total_bp 4 +
// daily_loss_limit_usd_cents 8 + max_slippage_bp 2 + auto_close_enabled 1.
const POLICY_TRIP_STATE_OFFSET = 62;
const TRIP_STATE_ARMED = 0; // TripState::Armed variant index

function delegationSeatIntact(fixture) {
  const seats = traderSeats(fixture.litesvm, traderAccountPda(fixture.owner.address));
  const authority = publicKey(authorityPda(fixture.owner.address));
  return Buffer.from(seats.positionAuthority).equals(Buffer.from(authority.toBytes()));
}

test("forged_return_data_is_not_placed — hostile return data under the pinned Phoenix id is a BadReturnData refusal (Review Focus #3)", async () => {
  const fixture = await armedAndFunded();

  // The forge: replace the REAL Phoenix binary with the forger AT the pinned
  // program id — every pinned account id still matches (this is not the S-9e
  // wrong-account case), but the CPI response now carries hostile bytes the
  // decoder rejects, authored under the pinned program id. Exactly §7's
  // threat: a venue binary that answers with unauthenticated data.
  fixture.litesvm.addProgram(PHOENIX_PROGRAM_ID, new Uint8Array(readFileSync(FORGER_SO)));

  const sig = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);

  // The CPI DID fire: the forger was invoked (the refusal below is the
  // post-CPI authentication failing, not a pre-CPI check).
  strictEqual(logsOf(sig).some((line) => line.includes(`Program ${PHOENIX_PROGRAM_ID} invoke`)), true);

  // Refusal-class landing (§7): the transaction SUCCEEDS, `Refusal` carries
  // `BadReturnData` with the §7 auth step as its check_index (9 — the first
  // step past the §3.9 table), and NO `OrderSettled` exists — the order is
  // treated as NOT PLACED.
  expectRefusal(sig, "BadReturnData");
  const refusal = decodedEvents(idl, logsOf(sig)).find((e) => e.name === "Refusal");
  strictEqual(refusal.data.details.check_index, 9);
  strictEqual(
    decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled").length,
    0,
  );

  // No venue fill evidence: the forger matched nothing — the venue's own
  // order-path fill line ("Successfully added position to selected trader")
  // is absent from the logs.
  strictEqual(
    logsOf(sig).some((line) => line.includes("Successfully added position to selected trader")),
    false,
  );

  // State re-read consistent with NOT PLACED (§7): the delegation seat still
  // holds the authority PDA and the rope's trip state is still `armed` — all
  // post-order truth comes from the accounts, never the return data.
  strictEqual(delegationSeatIntact(fixture), true);
  const policyData = Buffer.from(fixture.litesvm.getAccount(policyPda(fixture.owner.address)).data);
  strictEqual(policyData[POLICY_TRIP_STATE_OFFSET], TRIP_STATE_ARMED);
});

test("correct_hawkeye_data_lands — the real CPI's authenticated response upgrades the receipt to Filled", async () => {
  const fixture = await armedAndFunded();

  const sig = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);

  const settled = decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled");
  strictEqual(settled.length, 1);
  // S-4 upgrade: the authenticated response's executed lots ARE the fill
  // evidence — `filled` is no longer a guess (§5, §7; the Task 5→10 handoff).
  strictEqual(settled[0].data.outcome.Filled !== undefined, true);
  strictEqual(settled[0].data.refusal_reason, null);
  strictEqual(settled[0].data.side.Long !== undefined, true);
  strictEqual(settled[0].data.risk_class.RiskIncreasing !== undefined, true);
  strictEqual(settled[0].data.market.toBase58(), SOL_PERP_MARKET);
  strictEqual(settled[0].data.notional_usd_cents.toNumber(), 200_000);

  // G-2 evidence unchanged: the receipt still carries where the order landed,
  // and the venue's own fill line is in the transaction logs (the order
  // path's fill evidence — the position landed venue-side).
  const landedSlot = settled[0].data.landed_slot;
  strictEqual(landedSlot !== null && landedSlot !== undefined, true);
  strictEqual(Number(landedSlot) > 0, true);
  strictEqual(
    logsOf(sig).some((line) => line.includes("Successfully added position to selected trader")),
    true,
  );

  // The fill landed on the delegated account: the seat still holds the
  // authority PDA (the venue moved the position, not the seat).
  strictEqual(delegationSeatIntact(fixture), true);
});

// Builds the §3.10 `reduce_only_close` instruction (the 08 account shape —
// permissionless caller, the order-CPI tails).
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

// Sends a `reduce_only_close` as `signer`, padded with a nonce transfer.
// Throws on abort.
async function closeTx(fixture, signer, args = {}) {
  const rec = await sendTx(
    fixture.litesvm,
    [nonceInstruction(fixture), closeIx(fixture, signer.address, args)],
    [fixture.payer, signer],
  );
  if (!rec.ok) {
    const err = new Error(`reduce_only_close failed: ${rec.errName}`);
    err.sig = rec.sig;
    throw err;
  }
  return rec.sig;
}

test("forged_close_data_is_not_placed — the same forgery at the §3.10 close site is a BadReturnData refusal (third site per the fix-round ruling)", async () => {
  const fixture = await armedAndFunded();

  // Position source first: the open rides the REAL venue (a fill), so the
  // forged close below has a real position to "close" — and its not-placed
  // verdict means that position must still be there afterwards.
  const open = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);
  strictEqual(decodedEvents(idl, logsOf(open)).filter((e) => e.name === "OrderSettled").length, 1);

  // The forge, deployed exactly as at the order site: the forger binary AT
  // the pinned Phoenix program id answers the close CPI with hostile bytes.
  fixture.litesvm.addProgram(PHOENIX_PROGRAM_ID, new Uint8Array(readFileSync(FORGER_SO)));

  const sig = await closeTx(fixture, fixture.stranger);

  // The CPI DID fire — the refusal below is the post-CPI authentication
  // failing, not a pre-CPI check.
  strictEqual(logsOf(sig).some((line) => line.includes(`Program ${PHOENIX_PROGRAM_ID} invoke`)), true);

  // Refusal-class landing (§7, the ruling): the transaction SUCCEEDS,
  // `Refusal` carries `BadReturnData` with the §7 auth step as its
  // check_index, and NO `OrderSettled` exists — the close is treated as NOT
  // PLACED (the old landing for a foreign pid here was an `AccountMismatch`
  // ABORT — misuse class, the wrong split for forged data).
  expectRefusal(sig, "BadReturnData");
  const refusal = decodedEvents(idl, logsOf(sig)).find((e) => e.name === "Refusal");
  strictEqual(refusal.data.details.check_index, 9);
  strictEqual(
    decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled").length,
    0,
  );

  // The position survived: a real venue close would move it (the venue's own
  // fill line is absent — the forger matched nothing).
  strictEqual(
    logsOf(sig).some((line) => line.includes("Successfully added position to selected trader")),
    false,
  );

  // State re-read consistent with NOT PLACED (§7): the delegation seat still
  // holds the authority PDA and the rope's trip state is still `armed`.
  strictEqual(delegationSeatIntact(fixture), true);
  const policyData = Buffer.from(fixture.litesvm.getAccount(policyPda(fixture.owner.address)).data);
  strictEqual(policyData[POLICY_TRIP_STATE_OFFSET], TRIP_STATE_ARMED);
});
