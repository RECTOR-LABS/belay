// Task 7: FR-06 tripwire — §3.9 check 5 in `order` (risk-increasing only) and
// the permissionless condition-gated `trip` (§3.12). Review Focus #1 of the
// whole plan is pinned here: `refuses_when_oracle_stale` — pusher stopped
// (frozen oracle publish slot) vs advanced LiteSVM Clock slot → the typed
// `VenueTripwire` refusal that SUCCEEDS and flips `trip_state → reduce_only`
// inside the SAME transaction (§7's one state-writing refusal). `trip` reads
// the condition on-chain in its own transaction, never kills, and a stranger
// may call it.
//
// Oracle surface in the LiteSVM fixture (the choice this file pins): the
// fixture has no Pyth feed — the delegated price oracle (fixture signer seed
// "price-oracle") writes per-asset prices and publish slots into the Phoenix
// perp asset map via `updateOraclePrices` (UpdateOraclePricesWithOrdering).
// Per asset entry (48-byte header + 1584-byte entries; SOL = asset 2, read
// from the orderbook header's asset_id): the venue mark TicksAtSlot
// {slot u64, ticks i64} sits at entry+32, and the oracle exchange perp price
// [TicksAtSlot; 5] at entry+184 — the program's tripwire reads that account
// byte-wise, so the tests control it two ways:
//   - STALENESS: advance the LiteSVM Clock slot without touching the oracle
//     (`setClock` slotBump) — frozen publish slot vs advanced current slot,
//     exactly the pusher-stopped semantics.
//   - DIVERGENCE: direct account surgery on the oracle entry's ticks
//     (litesvm setAccount, layout preserved) — deterministic 133 bp against
//     the stored $150.00 mark, with no venue-side mark recompute.
//   - "PUSHER RESUMED": a real `updateOraclePrices` transaction from the
//     fixture's delegated oracle authority refreshes the publish slot — used
//     before reduce-only legs so the venue CPI runs against a fresh feed.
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
  expectAbort,
  expectRefusal,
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
  solOracleEntry,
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

const GUARDIAN_PROGRAM_ID = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";

// FR-06 fixture geometry: the perp asset map layout (48-byte header, 1584-byte
// entries, oracle prices at entry offset 184) and the SOL price atoms live in
// harness.ts — the tripwire, the patch surgery and the resume helper all speak
// the same layout. Policy field order (state.rs SPACE note, after the fixed
// rope fields): trip_state is the 1-byte enum at byte 62 — 0 armed,
// 1 reduce_only, 2 killed.
const TRIP_STATE_OFFSET = 62;

// UTC baseline for the S-11 promotion (the 05/06 pattern): snapshot at
// 23:30 pre-midnight, promote at 00:10, orders run inside the fresh window.
const BASELINE_TAKEN_AT = 1_735_689_600n - 1800n;

// The fixture's deterministic signers (same derivation as harness fixtureSigner).
async function fixtureSignerBySeed(seed) {
  const seedBytes = createHash("sha256").update(`${FIXTURE_JSON.keypairBaseSeed}-${seed}`).digest();
  return await createKeyPairSignerFromBytes(Keypair.fromSeed(seedBytes).secretKey);
}

// $10,000.00 deposited collateral; 6-decimal atoms (1 atom = $0.000001).
const DEPOSIT_ATOMS = 10_000_000_000n;

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
}

// Varies every transaction message so LiteSVM never rejects a repeated shape
// as a duplicate (LiteSvmDuplicateMessage case in harness sendTx); payer-signed.
function nonceInstruction(fixture) {
  const nonce = fixture.nonce === undefined ? (fixture.nonce = 1) : ++fixture.nonce;
  return {
    programAddress: "11111111111111111111111111111111",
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

// --- account reads -------------------------------------------------------------

// Sanity check on the entry selector: the orderbook header's asset_id (u32
// @32 — the program's resolution) pins SOL to the fixture's third perp asset,
// the entry the harness oracle helpers patch and read.
function assertSolAssetId(fixture) {
  const orderbook = Buffer.from(fixture.litesvm.getAccount(SOL_PERP_MARKET).data);
  strictEqual(orderbook.readUInt32LE(32), 2);
}

function tripStateOf(fixture) {
  const policy = Buffer.from(fixture.litesvm.getAccount(policyPda(fixture.owner.address)).data);
  return policy[TRIP_STATE_OFFSET];
}

// --- oracle control -------------------------------------------------------------

// Direct account surgery on the delegated oracle's ticks (slot kept — a
// divergence-only breach, publish time untouched). Layout preserved: the
// account keeps owner/lamports/space, only the 8 tick bytes move.
function patchOracleTicks(fixture, ticks) {
  const svm = fixture.litesvm;
  const acc = svm.getAccount(PERP_ASSET_MAP);
  const entry = solOracleEntry(fixture);
  const data = Buffer.from(acc.data);
  data.writeBigInt64LE(BigInt(ticks), entry.offset + 8);
  svm.setAccount({ ...acc, data });
}

// --- order / trip instructions ---------------------------------------------------

// Builds the §3.9 `order` instruction over the harness PDAs and the fixture's
// market tails (one gti arena, one active-trader arena, spline).
function orderIx(fixture, signerAddress, args) {
  const marketAccount = args.marketAccount ?? args.market;
  const ownerAddress = fixture.owner.address;
  const data = coder.instruction.encode("order", {
    o: {
      market: new PublicKey(args.market),
      side: args.side,
      notional_usd_cents: new BN(args.notional_usd_cents),
      risk_class: args.risk_class,
      kind: args.kind ?? { Market: {} },
      limit_price_q64:
        args.limit_price_q64 === null || args.limit_price_q64 === undefined
          ? null
          : new BN(args.limit_price_q64),
    },
  });
  return {
    programAddress: GUARDIAN_PROGRAM_ID,
    accounts: [
      { address: signerAddress, role: 2 }, // signer
      { address: policyPda(ownerAddress), role: 1 }, // policy (mut)
      { address: authorityPda(ownerAddress), role: 1 },
      { address: traderAccountPda(ownerAddress), role: 1 },
      { address: new PublicKey(marketAccount).toBase58(), role: 1 }, // orderbook (mut)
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

// §3.12 `trip`: permissionless — caller (any signer), policy (mut),
// oracle_price_account (the delegated oracle's perp asset map), market_stats
// (the SOL orderbook — the mark reference).
function tripIx(fixture, callerAddress) {
  const ownerAddress = fixture.owner.address;
  const data = coder.instruction.encode("trip", {});
  return {
    programAddress: GUARDIAN_PROGRAM_ID,
    accounts: [
      { address: callerAddress, role: 2 }, // permissionless signer
      { address: policyPda(ownerAddress), role: 1 }, // policy (mut)
      { address: PERP_ASSET_MAP, role: 0 }, // oracle_price_account
      { address: SOL_PERP_MARKET, role: 0 }, // market_stats
    ],
    data,
  };
}

async function tripTx(fixture, caller) {
  return sendTx(
    fixture.litesvm,
    [nonceInstruction(fixture), tripIx(fixture, caller.address)],
    [fixture.payer, caller],
  );
}

// --- armed + funded fixture (the 05 pattern) -------------------------------------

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
        programAddress: "11111111111111111111111111111111",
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
  const mintAuthority = await fixtureSignerBySeed("payer");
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

// Armed policy + funded trader with a valid promoted baseline (the 05/06
// pattern) and the fixture oracle FRESH (publish slot ~2 slots behind).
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
  // Fixture oracle state: frozen at the boot slot, current slot 2 ahead.
  assertSolAssetId(fixture);
  strictEqual(tripStateOf(fixture), 0); // armed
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

// --- tests ------------------------------------------------------------------------

test("refuses_when_oracle_stale — pusher stopped: frozen publish slot vs advanced slot, VenueTripwire refusal SUCCEEDS and flips trip_state", async () => {
  const fixture = await armedAndFunded();

  // Pusher stopped: the Clock advances 42 slots while the oracle publish slot
  // stays frozen at the fixture boot slot (42 > 30, divergence stays 0).
  setClock(fixture, BASELINE_TAKEN_AT + 2400n, 40n);
  const entry = solOracleEntry(fixture);
  strictEqual(entry.slot, 473_904_000n);
  strictEqual(fixture.litesvm.getClock().slot - entry.slot > 30n, true);

  const sig = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  // §7 exception: the tripwire refusal is a SUCCESSFUL transaction...
  const receipt = expectRefusal(sig, "VenueTripwire");
  // ...whose Refusal event names check 5 with the honest oracle context...
  const refusals = decodedEvents(idl, receipt.logs).filter((e) => e.name === "Refusal");
  strictEqual(refusals.length, 1);
  strictEqual(refusals[0].data.reason.VenueTripwire !== undefined, true);
  strictEqual(refusals[0].data.details.check_index, 5);
  strictEqual(refusals[0].data.details.oracle_age_slots.toString(), "42");
  strictEqual(refusals[0].data.details.divergence_bp, 0);
  // ...and the state write landed: trip_state → reduce_only, re-read from the
  // policy bytes (not from the event).
  strictEqual(tripStateOf(fixture), 1);
});

test("refuses_when_oracle_diverged — oracle 133bp above the stored mark, fresh publish slot", async () => {
  const fixture = await armedAndFunded();

  // Oracle price $152.00 vs the stored $150.00 mark: |152−150|/150 = 133 bp
  // > 100; the publish slot stays FRESH (age 2) — divergence-only breach.
  patchOracleTicks(fixture, 152_000);
  const entry = solOracleEntry(fixture);
  strictEqual(fixture.litesvm.getClock().slot - entry.slot <= 30n, true);

  const sig = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  const receipt = expectRefusal(sig, "VenueTripwire");
  const refusals = decodedEvents(idl, receipt.logs).filter((e) => e.name === "Refusal");
  strictEqual(refusals[0].data.details.check_index, 5);
  strictEqual(refusals[0].data.details.divergence_bp, 133);
  strictEqual(refusals[0].data.details.oracle_age_slots.toString(), "2");
  strictEqual(tripStateOf(fixture), 1);
});

test("reduce_only_passes_under_tripwire — reduce-only order settles in the reduce_only state", async () => {
  const fixture = await armedAndFunded({ max_leverage: 1 });

  // A live position first (healthy tripwire — the risk-increasing order passes).
  const open = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 200_000 });
  const opened = decodedEvents(idl, logsOf(open)).filter((e) => e.name === "OrderSettled");
  strictEqual(opened.length, 1);

  // Pusher stopped → tripwire breach → the policy flips to reduce_only.
  setClock(fixture, BASELINE_TAKEN_AT + 2400n, 40n);
  const breached = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  expectRefusal(breached, "VenueTripwire");
  strictEqual(tripStateOf(fixture), 1);

  // Pusher resumed, then the owner's reduce-only trim SUCCEEDS (S-2:
  // de-risking is always available under the tripwire).
  await pusherResumed(fixture, BASELINE_TAKEN_AT + 2400n);
  const sig = await orderTx(fixture, fixture.owner, { ...REDUCE_ONLY_SELL, notional_usd_cents: 100_000 });
  const settled = decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled");
  strictEqual(settled.length, 1);
  strictEqual(settled[0].data.risk_class.ReduceOnly !== undefined, true);
  // S-4 (Task 10): the trim filled — authenticated executed lots, `filled`.
  strictEqual(settled[0].data.outcome.Filled !== undefined, true);
});

test("trip_requires_condition — fresh converged oracle: stranger trip aborts ConditionNotMet, no state change", async () => {
  const fixture = await armedAndFunded();

  // Fresh (age 2 ≤ 30) and converged (oracle == mark) — the §3.12 condition
  // does NOT hold.
  const rec = await tripTx(fixture, fixture.stranger);
  expectAbort(rec.sig, "ConditionNotMet");
  strictEqual(tripStateOf(fixture), 0); // armed — the abort wrote nothing
});

test("trip_flips_state_when_condition_true — permissionless stranger trips a stale oracle", async () => {
  const fixture = await armedAndFunded();

  setClock(fixture, BASELINE_TAKEN_AT + 2400n, 40n); // condition holds on-chain
  const rec = await tripTx(fixture, fixture.stranger);
  strictEqual(rec.ok, true);

  const tripped = decodedEvents(idl, rec.logs).filter((e) => e.name === "Tripped");
  strictEqual(tripped.length, 1);
  strictEqual(tripped[0].data.kind.ReduceOnly !== undefined, true);
  strictEqual(tripped[0].data.condition_snapshot.by.ByCondition !== undefined, true);
  strictEqual(tripped[0].data.condition_snapshot.oracle_slot.toString(), "473904000");
  strictEqual(tripped[0].data.condition_snapshot.oracle_age_slots.toString(), "42");
  strictEqual(tripped[0].data.condition_snapshot.divergence_bp, 0);
  strictEqual(tripStateOf(fixture), 1);
});

test("trip_never_kills — after trip, the owner's reduce-only order still passes; kill state unreachable", async () => {
  const fixture = await armedAndFunded({ max_leverage: 1 });

  // A live position (healthy tripwire), then trip via the DIVERGENCE leg —
  // the trip instruction does no venue CPI, so the patched account never
  // reaches Phoenix in the trip transaction.
  const open = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 200_000 });
  strictEqual(decodedEvents(idl, logsOf(open)).filter((e) => e.name === "OrderSettled").length, 1);
  patchOracleTicks(fixture, 152_000);
  const rec = await tripTx(fixture, fixture.stranger);
  strictEqual(rec.ok, true);
  strictEqual(tripStateOf(fixture), 1); // reduce_only — never 2 (killed)

  // Pusher resumed; the owner trims the position through the rope (S-2).
  await pusherResumed(fixture, BASELINE_TAKEN_AT + 2400n);
  const sig = await orderTx(fixture, fixture.owner, { ...REDUCE_ONLY_SELL, notional_usd_cents: 100_000 });
  const settled = decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled");
  strictEqual(settled.length, 1);
  strictEqual(settled[0].data.risk_class.ReduceOnly !== undefined, true);
  // S-4 (Task 10): the trim filled — authenticated executed lots, `filled`.
  strictEqual(settled[0].data.outcome.Filled !== undefined, true);
});
