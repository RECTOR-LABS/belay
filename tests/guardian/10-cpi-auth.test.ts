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
import { buildDepositFundsIx, buildRegisterTraderIx, buildWithdrawFundsIx } from "@ellipsis-labs/rise";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ComputeBudget } from "litesvm";

import {
  authorityPda,
  delegateAndArm,
  DEMO_ROPE,
  decodedEvents,
  expectRefusal,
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
  snapshotEquityIx,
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

// The forged-venue binaries (tests/guardian/forger|invoker|responder/):
// - forger.so: deployed AT the pinned Phoenix program id, succeeds and
//   answers with 40 undecodable bytes under the pinned pid — the
//   decode-failure arm.
// - invoker.so: deployed AT the pinned Phoenix program id, sub-invokes the
//   responder and sets NO return data of its own — the deepest-set data
//   (the responder's) propagates up carrying the RESPONDER's pid: a foreign
//   pid with a decodable, fill-evidencing payload — the wrong-pid arm the
//   S-4 pid pin exists for. With the responder NOT deployed the sub-invoke
//   fails harmlessly and nothing sets data — the strict-None arm.
// - responder.so: sets a 64-byte payload in the exact
//   MatchingEngineCPIResponse layout with num_base_lots_in = 1 (would
//   decode AND evidence a fill; under a deleted pid pin the receipt would
//   read `Filled` from foreign bytes).
const FORGER_SO = path.join(repoRoot, "tests", "guardian", "fixtures", "forger.so");
const INVOKER_SO = path.join(repoRoot, "tests", "guardian", "fixtures", "invoker.so");
const RESPONDER_SO = path.join(repoRoot, "tests", "guardian", "fixtures", "responder.so");
// silent.so: succeeds and sets NO return data — the strict-None arm's
// "venue leg that answers nothing" (the Flight post-fill-leg shape).
const SILENT_SO = path.join(repoRoot, "tests", "guardian", "fixtures", "silent.so");
// The invoker's baked sub-invoke target — the fixed owner's authority PDA
// (tests/guardian/invoker/src/lib.rs bakes the same bytes; the test deploys
// the responder binary AT this address).
const FIXED_OWNER_KEYPAIR = Keypair.fromSeed(
  createHash("sha256").update("bel4y-task10-wrong-pid-owner").digest(),
);
const RESPONDER_PID = authorityPda(FIXED_OWNER_KEYPAIR.publicKey.toBase58());

// --- Flight legs for the §3.13 lenient-path test (the 09 stack, copied) ---
const FLIGHT_PROGRAM_ID = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";
const FLIGHT_SO = path.join(repoRoot, ".cache", "binaries", "phoenix_flight.so");
const BUILDER_ACTOR = FIXTURE_JSON.actors.find((a) => a.name === "taker1");
const OVERNIGHT_WITHDRAW_ATOMS = 600_000_000n;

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
    const err = new Error(`order failed: ${rec.errName}\n${rec.logs.join("\n")}`);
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
// (the 05 pattern — the deposit stays wallet-signed). `pad` (the fixed-owner
// runs) prefixes a varying transfer so the messages stay byte-unique across
// tests (LiteSVM's duplicate rejection spans instances — see fixedNonce).
async function depositCollateral(fixture, owner, usdAtoms, pad = null) {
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
  const mintRec = await sendTx(fixture.litesvm, pad ? [pad, mintTo] : [mintTo], [fixture.payer, mintAuthority]);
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
  const depositRec = await sendTx(fixture.litesvm, pad ? [pad, deposit] : [deposit], [fixture.payer, owner]);
  if (!depositRec.ok) {
    throw new Error(`deposit failed: ${depositRec.errName}\n${depositRec.logs.join("\n")}`);
  }
  return tokenAccount;
}

// Armed policy + funded trader (the 05 pattern): snapshot pre-midnight, cross
// the UTC midnight (the promotion fires), then freeze the clock inside the
// 60-minute freshness window so risk-increasing orders below pass check 4.
const BASELINE_TAKEN_AT = 1_735_689_600n - 1800n; // 2024-12-31T23:30:00Z

async function armedAndFunded(opts = {}) {
  const fixture = await loadFixture();
  fixture.nonce = 0;
  // The wrong-pid arms run on the DETERMINISTIC owner: the invoker fixture
  // bakes THIS owner's authority PDA as its sub-invoke target, and the
  // responder binary deploys AT that address (a CPI may only reference
  // accounts its caller received, and Guardian carries the authority PDA in
  // every close CPI). Swapping fixture.owner keeps every downstream helper
  // (policy/trader/authority PDAs, seats) on the fixed identity.
  if (opts.fixedOwner) {
    fixture.owner = await createKeyPairSignerFromBytes(FIXED_OWNER_KEYPAIR.secretKey);
    fixture.nonce = fixedNonce; // process-unique pad stream (see fixedNonce)
    // loadFixture's airdrops already went to the random owner — the fixed
    // owner pays the register/delegate fees and rents.
    fixture.litesvm.airdrop(fixture.owner.address, 10_000_000_000n);
  }
  const traderAccount = opts.fixedOwner
    ? await registerFixedTraderAccount(fixture, fixture.owner)
    : await registerTraderAccount(fixture, fixture.owner);
  if (opts.fixedOwner) {
    await delegateFixedOwner(fixture, fixture.owner, { ...DEMO_ROPE, ...opts.rope });
  } else {
    await delegateAndArm({ fixture, traderAccount, rope: { ...DEMO_ROPE, ...opts.rope } });
  }
  await depositCollateral(fixture, fixture.owner, DEPOSIT_ATOMS, opts.fixedOwner ? nonceInstruction(fixture) : null).then((t) => {
    fixture.depositTokenAccount = t;
  });
  setClock(fixture, BASELINE_TAKEN_AT);
  await sendSnapshotEquity(fixture, fixture.stranger);
  setClock(fixture, BASELINE_TAKEN_AT + 2400n); // 00:10 — promotion fires
  await sendSnapshotEquity(fixture, fixture.stranger);
  if (opts.fixedOwner) {
    fixedNonce = fixture.nonce; // hand the counter to the next test
  }
  return fixture;
}

const BUY_RISK_INCREASING = {
  market: SOL_PERP_MARKET,
  side: { Long: {} },
  risk_class: { RiskIncreasing: {} },
  notional_usd_cents: 200_000,
};

// The fixed-owner tests replay byte-identical setup on a fresh LiteSVM per
// test — and LiteSVM's duplicate-message rejection spans instances in a
// process (measured: the same register message fails on a second fresh
// instance; fresh fixtures also restart the blockhash, so per-fixture nonce
// counters repeat bytes too). Every fixed-owner message therefore pads with
// a nonceInstruction drawing from THIS process-lifetime counter.
let fixedNonce = 0n;

// The harness registerTraderAccount, padded for the fixed owner.
async function registerFixedTraderAccount(fixture, owner) {
  const traderAccount = traderAccountPda(owner.address);
  const ix = buildRegisterTraderIx({
    payer: owner.address,
    trader: owner.address,
    traderAccount,
    maxPositions: 16n,
    traderPdaIndex: 0,
    traderSubaccountIndex: 0,
  });
  const rec = await sendTx(fixture.litesvm, [nonceInstruction(fixture), ix], [fixture.payer, owner]);
  if (!rec.ok) throw new Error(`register_trader failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  return traderAccount;
}

// The harness delegateAndArm, padded for the fixed owner.
async function delegateFixedOwner(fixture, owner, rope) {
  const policy = policyPda(owner.address);
  const authority = authorityPda(owner.address);
  const traderAccount = traderAccountPda(owner.address);
  const data = coder.instruction.encode("create_policy_and_delegate", {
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
          { address: owner.address, role: 3 },
          { address: policy, role: 1 },
          { address: authority, role: 0 },
          { address: traderAccount, role: 1 },
          { address: PHOENIX_PROGRAM_ID, role: 0 },
          { address: PHOENIX_LOG_AUTHORITY, role: 0 },
          { address: PHOENIX_GLOBAL_CONFIGURATION, role: 0 },
          { address: SYSTEM_PROGRAM, role: 0 },
        ],
        data,
      },
    ],
    [fixture.payer, owner],
  );
  if (!rec.ok) throw new Error(`create_policy_and_delegate failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  return { policyPda: policy, authorityPda: authority };
}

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

// --- the wrong-pid and strict-None arms (fix-round review) -----------------------
//
// The 40-byte forger above exercises only the DECODE-FAILURE arm. The
// invoker/responder pair exercises the arms the pid pin exists for: a
// foreign pid whose payload DECODES (and evidences a fill), and a CPI that
// leaves no return data at all.

test("wrong_pid_return_data_is_not_placed — foreign pid carrying a decodable fill payload is refused (the pid pin's arm)", async () => {
  const fixture = await armedAndFunded({ fixedOwner: true });

  // The swap: invoker AT the pinned Phoenix pid, responder AT the fixed
  // owner's authority PDA (the address Guardian's own CPI carries — a CPI
  // may only reference accounts its caller received). Every pinned account
  // id still matches; the CPI "succeeds"; the response Guardian reads is
  // authored by the RESPONDER — foreign — with a payload the decoder would
  // accept AND count as a fill (num_base_lots_in = 1). Under a deleted pid
  // pin this order would settle `Filled` from foreign bytes; with the pin
  // it must refuse.
  fixture.litesvm.addProgram(PHOENIX_PROGRAM_ID, new Uint8Array(readFileSync(INVOKER_SO)));
  fixture.litesvm.addProgram(authorityPda(fixture.owner.address), new Uint8Array(readFileSync(RESPONDER_SO)));

  const sig = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);

  // The mechanism ran end to end: the responder answered through the
  // invoker's sub-invoke (its own Program-return line is in the logs).
  strictEqual(logsOf(sig).some((line) => line.startsWith(`Program return: ${RESPONDER_PID}`)), true);
  strictEqual(logsOf(sig).some((line) => line.includes(`Program ${PHOENIX_PROGRAM_ID} invoke`)), true);

  // The pid pin fires before the payload is trusted: refusal class, no
  // receipt — a `Filled` receipt here would be a guessed fill from foreign
  // bytes.
  expectRefusal(sig, "BadReturnData");
  const refusal = decodedEvents(idl, logsOf(sig)).find((e) => e.name === "Refusal");
  strictEqual(refusal.data.details.check_index, 9);
  strictEqual(
    decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled").length,
    0,
  );
  strictEqual(delegationSeatIntact(fixture), true);
  const policyData = Buffer.from(fixture.litesvm.getAccount(policyPda(fixture.owner.address)).data);
  strictEqual(policyData[POLICY_TRIP_STATE_OFFSET], TRIP_STATE_ARMED);
});

test("missing_return_data_fails_closed — a close-path CPI leaving no return data refuses (strict-None arm)", async () => {
  const fixture = await armedAndFunded({ fixedOwner: true });

  // The invoker with a SILENT program at the authority PDA (it exists and
  // executes — this is not the missing-account case): the sub-invoke
  // succeeds while nothing sets return data anywhere, so the direct order
  // path is left with NO return response. Strict fail-closed (§7): nothing
  // to authenticate, nothing to trust ⇒ `BadReturnData`.
  fixture.litesvm.addProgram(PHOENIX_PROGRAM_ID, new Uint8Array(readFileSync(INVOKER_SO)));
  fixture.litesvm.addProgram(authorityPda(fixture.owner.address), new Uint8Array(readFileSync(SILENT_SO)));

  const sig = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);

  strictEqual(logsOf(sig).some((line) => line.includes(`Program ${PHOENIX_PROGRAM_ID} invoke`)), true);
  strictEqual(logsOf(sig).some((line) => line.startsWith(`Program return: ${RESPONDER_PID}`)), false);
  expectRefusal(sig, "BadReturnData");
  strictEqual(
    decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled").length,
    0,
  );
});

// §3.14's own S-4 leg: the snapshot's equity answer is authenticated too —
// a value authored by anything but the pinned Hawkeye id is a `BadReturnData`
// ABORT and the snapshot is not written (the abort rolls the whole
// transaction back atomically — no policy write survives).
test("forged_snapshot_data_aborts — a foreign answer at the pinned Hawkeye id aborts the snapshot write (§3.14)", async () => {
  const fixture = await armedAndFunded();
  // The forge, at the SNAPSHOT's CPI target: the forger succeeds and sets
  // 40 undecodable bytes under the pinned Hawkeye program id.
  fixture.litesvm.addProgram(HAWKEYE_PROGRAM_ID, new Uint8Array(readFileSync(FORGER_SO)));
  const rec = await sendTx(
    fixture.litesvm,
    [snapshotEquityIx(fixture, fixture.stranger.address)],
    [fixture.payer, fixture.stranger],
  );
  expectAbort(rec.sig, "BadReturnData");
});

// --- §3.13 lenient-path arms (the 09 flight stack, copied) ------------------------

function disc(name) {
  return Buffer.from(createHash("sha256").update(name).digest().subarray(0, 8));
}

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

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

const flightGlobalState = () =>
  flightSeeds([publicKey(PHOENIX_PROGRAM_ID).toBytes(), Buffer.from("global_state")]);
const flightCollateralTransferAuthority = () =>
  flightSeeds([Buffer.from("collateral_transfer_authority"), publicKey(PHOENIX_PROGRAM_ID).toBytes()]);
const flightBuilderState = (builderAuthority) =>
  flightSeeds([
    publicKey(PHOENIX_PROGRAM_ID).toBytes(),
    publicKey(builderAuthority).toBytes(),
    Buffer.from("builder_state"),
  ]);
const flightPermissionPda = (rootAuthority) =>
  phoenixSeeds([
    Buffer.from("permission"),
    publicKey(rootAuthority).toBytes(),
    publicKey(flightCollateralTransferAuthority()).toBytes(),
  ]);

// Dumps the real Flight binary and registers it (the 09 pattern).
function loadFlightBinary(svm) {
  const { spawnSync } = require("node:child_process");
  const { existsSync, mkdirSync } = require("node:fs");
  const binariesDir = path.join(repoRoot, ".cache", "binaries");
  if (!existsSync(FLIGHT_SO)) {
    mkdirSync(binariesDir, { recursive: true });
    const res = spawnSync(
      "solana",
      ["-u", "https://api.mainnet-beta.solana.com", "program", "dump", FLIGHT_PROGRAM_ID, FLIGHT_SO],
      { encoding: "utf8" },
    );
    if (res.status !== 0 || !existsSync(FLIGHT_SO)) {
      throw new Error(`solana program dump ${FLIGHT_PROGRAM_ID} failed: ${res.stderr || res.stdout}`);
    }
  }
  svm.addProgramFromFile(FLIGHT_PROGRAM_ID, FLIGHT_SO);
}

// The `try_setup_flight_builder` legs (the 09 pattern): flight init, the
// collateral-transfer permission, builder registration for the fixture's
// taker1 actor.
async function setupFlightBuilder(fixture) {
  const svm = fixture.litesvm;
  loadFlightBinary(svm);
  const payer = fixture.payer;
  const globalState = flightGlobalState();
  let rec = await sendTx(svm, [{
    programAddress: FLIGHT_PROGRAM_ID,
    accounts: [
      { address: globalState, role: 1 },
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: payer.address, role: 3 },
      { address: SYSTEM_PROGRAM, role: 0 },
    ],
    data: Buffer.concat([disc("global:init"), u64le(100)]),
  }], [payer]);
  if (!rec.ok) throw new Error(`flight init failed: ${rec.errName}\n${rec.logs.join("\n")}`);

  const rootSigner = await fixtureSignerBySeed("payer");
  const rootAuthority = rootSigner.address;
  const cta = flightCollateralTransferAuthority();
  const permission = flightPermissionPda(rootAuthority);
  rec = await sendTx(svm, [{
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
  if (!rec.ok) throw new Error(`create_permission failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  rec = await sendTx(svm, [{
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
  if (!rec.ok) throw new Error(`set_permission failed: ${rec.errName}\n${rec.logs.join("\n")}`);

  const builderAuthority = BUILDER_ACTOR.pubkey;
  const builderSigner = await fixtureSignerBySeed(BUILDER_ACTOR.seed);
  rec = await sendTx(svm, [{
    programAddress: FLIGHT_PROGRAM_ID,
    accounts: [
      { address: globalState, role: 0 },
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: builderAuthority, role: 3 },
      { address: BUILDER_ACTOR.traderAccount, role: 1 },
      { address: flightBuilderState(builderAuthority), role: 1 },
      { address: SYSTEM_PROGRAM, role: 0 },
    ],
    data: Buffer.concat([disc("global:register_builder"), Buffer.from([0, 0]), u64le(100)]),
  }], [payer, builderSigner]);
  if (!rec.ok) throw new Error(`register_builder failed: ${rec.errName}\n${rec.logs.join("\n")}`);

  return { builderAuthority, builderTraderAccount: BUILDER_ACTOR.traderAccount, rootAuthority };
}

// Real Phoenix withdrawal moving equity below the baseline − limit (the
// 06/09 overnight pattern), with the oracle pusher resumed for the quote.
async function pushBelowLimit(fixture) {
  setClock(fixture, BASELINE_TAKEN_AT + 2400n, 200n);
  await pusherResumed(fixture, BASELINE_TAKEN_AT + 2402n);
  const withdraw = buildWithdrawFundsIx({
    trader: fixture.owner.address,
    traderAccount: traderAccountPda(fixture.owner.address),
    mint: COLLATERAL_MINT,
    perpAssetMap: PERP_ASSET_MAP,
    destinationTokenAccount: fixture.depositTokenAccount,
    globalVault: GLOBAL_VAULT,
    withdrawQueue: FIXTURE_JSON.addresses.withdrawQueue,
    globalTraderIndex: GLOBAL_TRADER_INDEX,
    activeTraderBuffer: ACTIVE_TRADER_BUFFER,
    amount: OVERNIGHT_WITHDRAW_ATOMS,
  });
  const rec = await sendTx(fixture.litesvm, [nonceInstruction(fixture), withdraw], [fixture.payer, fixture.owner]);
  if (!rec.ok) throw new Error(`withdraw failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  setClock(fixture, BASELINE_TAKEN_AT + 2404n);
}

// Owner-only auto-close toggle (§3.5) — the gate trip_close reads on-chain.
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
  if (!rec.ok) throw new Error(`set_auto_close failed: ${rec.errName}\n${rec.logs.join("\n")}`);
}

// §3.13 `trip_close` over the Flight builder legs (the 09 account shape).
function tripCloseIx(fixture, callerAddress) {
  const ownerAddress = fixture.owner.address;
  const flight = fixture.flight;
  const data = coder.instruction.encode("trip_close", { market: publicKey(SOL_PERP_MARKET) });
  return {
    programAddress: GUARDIAN_PROGRAM_ID,
    accounts: [
      { address: callerAddress, role: 2 },
      { address: policyPda(ownerAddress), role: 1 },
      { address: authorityPda(ownerAddress), role: 1 },
      { address: traderAccountPda(ownerAddress), role: 1 },
      { address: SOL_PERP_MARKET, role: 1 },
      { address: PERP_ASSET_MAP, role: 1 },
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

async function tripCloseTx(fixture, caller) {
  const rec = await sendTx(
    fixture.litesvm,
    [nonceInstruction(fixture), tripCloseIx(fixture, caller.address)],
    [fixture.payer, caller],
  );
  if (!rec.ok) {
    throw new Error(`trip_close failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec.sig;
}

// Arms the gated close for a forged-CPI attempt: real venue work FIRST (the
// position open, the overnight cross, the toggle — all need the real
// binaries), the Flight legs, THEN the invoker/responder swap.
async function armedForGatedClose() {
  const fixture = await armedAndFunded({ fixedOwner: true });
  const budget = new ComputeBudget();
  budget.computeUnitLimit = 500_000n;
  fixture.litesvm.withComputeBudget(budget);
  fixture.flight = await setupFlightBuilder(fixture);

  const open = await orderTx(fixture, fixture.owner, BUY_RISK_INCREASING);
  strictEqual(decodedEvents(idl, logsOf(open)).filter((e) => e.name === "OrderSettled").length, 1);
  await pushBelowLimit(fixture);
  await setAutoClose(fixture, true);
  return fixture;
}

test("wrong_pid_trip_close_data_is_refused — the lenient proxy path propagates the foreign-pid refusal (not swallowed into unknown)", async () => {
  const fixture = await armedForGatedClose();

  // The forgery, after every real-venue leg: the proxy's inner order now
  // executes through the invoker, and the response riding back is authored
  // by the RESPONDER — foreign, decodable, fill-evidencing. The lenient
  // reader must treat a PRESENT response as authenticated-or-refused: the
  // refusal propagates; swallowing it into `unknown` would hide a forged
  // response behind an honest-looking receipt.
  fixture.litesvm.addProgram(PHOENIX_PROGRAM_ID, new Uint8Array(readFileSync(INVOKER_SO)));
  fixture.litesvm.addProgram(authorityPda(fixture.owner.address), new Uint8Array(readFileSync(RESPONDER_SO)));

  const sig = await tripCloseTx(fixture, fixture.stranger);

  strictEqual(logsOf(sig).some((line) => line.startsWith(`Program return: ${RESPONDER_PID}`)), true);
  expectRefusal(sig, "BadReturnData");
  const refusal = decodedEvents(idl, logsOf(sig)).find((e) => e.name === "Refusal");
  strictEqual(refusal.data.details.check_index, 9);
  strictEqual(
    decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled").length,
    0,
  );
  strictEqual(delegationSeatIntact(fixture), true);
});
