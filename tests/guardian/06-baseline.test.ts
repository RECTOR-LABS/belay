// Task 6: `snapshot_equity` + daily-loss baseline (S-11, D-1/D-2) over the real
// Phoenix binaries. Scenarios are SPEC-BE §5.4's known-answer rows verbatim.
// Review Focus pinned here: #2 `post_midnight_snapshot_never_baseline`, #5
// `snapshot_59min_passes_61min_refuses`. Clock control overwrites the LiteSVM
// `Clock` sysvar directly (pusher-independent): timestamps are chosen around
// the 2025-01-01T00:00:00Z UTC-midnight boundary.
import { createHash } from "node:crypto";
import { strictEqual, deepStrictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { BorshCoder, BN } from "@coral-xyz/anchor";
import { buildDepositFundsIx, buildWithdrawFundsIx } from "@ellipsis-labs/rise";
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
  parseGuardianEvents,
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

const GUARDIAN_PROGRAM_ID = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";

// UTC-midnight boundary for the promotion tests: 2025-01-01T00:00:00Z.
const MIDNIGHT = 1_735_689_600n;
// 23:30:00Z — a pre-midnight snapshot 30 minutes before the boundary.
const T_PRE = MIDNIGHT - 1800n;
// 00:10:00Z — post-midnight; a snapshot here promotes the T_PRE one.
const T_POST = MIDNIGHT + 600n;
// 59 / 61 minutes after the pre-midnight snapshot (the S-11 freshness window
// is 60 minutes; exactly 3600s still passes, per SPEC-BE §6 D-1 "≤ 60 min").
const MIN_59 = T_PRE + 3540n;
const MIN_61 = T_PRE + 3660n;
// 14:00 UTC — mid-day, far outside the overnight freshness guard.
const MID_DAY = MIDNIGHT + 50_400n;

// The fixture's deterministic "payer" — the collateral mint authority (same
// derivation as harness fixtureSigner).
async function fixtureMintAuthority() {
  const seedBytes = createHash("sha256").update(`${FIXTURE_JSON.keypairBaseSeed}-payer`).digest();
  return await createKeyPairSignerFromBytes(Keypair.fromSeed(seedBytes).secretKey);
}

// $10,000.00 deposited collateral (6-decimal atoms); the $600 overnight move;
// the $500.00 rope limit in cents.
const DEPOSIT_ATOMS = 10_000_000_000n;
const DEPOSIT_CENTS = 1_000_000;
const OVERNIGHT_WITHDRAW_ATOMS = 600_000_000n;

function publicKey(address) {
  return address instanceof PublicKey ? address : new PublicKey(address);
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

// Builds the §3.9 `order` instruction over the harness PDAs and the fixture's
// market tails (one gti arena, one active-trader arena, spline).
function orderIx(fixture, signerAddress, args) {
  const marketAccount = args.marketAccount ?? args.market;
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
      { address: signerAddress, role: 2 }, // signer
      { address: policyPda(ownerAddress), role: 1 }, // policy (mut)
      { address: authorityPda(ownerAddress), role: 1 },
      { address: traderAccountPda(ownerAddress), role: 1 },
      { address: publicKey(marketAccount).toBase58(), role: 1 }, // orderbook (mut)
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

// Sends an `order` as `signer`, padded with a nonce transfer. Throws on abort
// with the signature attached for expectAbort.
async function orderTx(fixture, signer, args) {
  let sig = null;
  const rec = await sendTx(fixture.litesvm, [nonceInstruction(fixture), orderIx(fixture, signer.address, args)], [
    fixture.payer,
    signer,
  ]);
  if (!rec.ok) {
    const err = new Error(`order failed: ${rec.errName}`);
    err.sig = rec.sig;
    throw err;
  }
  sig = rec.sig;
  return sig;
}

// Creates the owner's SPL token account (raw create + InitializeAccount3) so
// the Phoenix deposit has tokens to pull.
async function createOwnerTokenAccount(fixture, owner) {
  const { litesvm } = fixture;
  // Off-curve keypair: the system create_account needs the new account to
  // sign (the seedCollateralMint pattern in harness.ts); kit Signer type.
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

// Mints fresh collateral into the owner's token account and deposits it into
// Phoenix as the trader wallet (deposits stay wallet-signed). Returns the
// token account so the withdrawal leg can reuse it as the destination.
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

// Real Phoenix withdrawal — the overnight equity move: collateral leaves the
// trader wallet back into the owner's token account.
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

// Armed policy + funded trader, NO baseline yet: each test drives its own
// clock/snapshot choreography.
async function armedAndFunded(ropeOverrides = {}) {
  const fixture = await loadFixture();
  fixture.nonce = 0;
  const traderAccount = await registerTraderAccount(fixture, fixture.owner);
  await delegateAndArm({ fixture, traderAccount, rope: { ...DEMO_ROPE, ...ropeOverrides } });
  fixture.depositTokenAccount = await depositCollateral(fixture, fixture.owner, DEPOSIT_ATOMS);
  return fixture;
}

// Reads the promoted `baseline` straight out of the policy account bytes.
// Borsh offsets per the `Policy::SPACE` derivation in state.rs: after the
// 8-byte discriminator and the fixed rope/allowlist fields (577 bytes), the
// snapshot slots follow — baseline Option tag @577, payload (equity u64,
// taken_at i64, slot u64) @578..602 when `Some`.
const BASELINE_TAG_OFFSET = 577;

function readBaseline(fixture) {
  const raw = fixture.litesvm.getAccount(policyPda(fixture.owner.address)).data;
  const data = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (data[BASELINE_TAG_OFFSET] === 0) return null;
  return {
    equityCents: Number(data.readBigUInt64LE(BASELINE_TAG_OFFSET + 1)),
    takenAt: Number(data.readBigInt64LE(BASELINE_TAG_OFFSET + 9)),
    slot: Number(data.readBigUInt64LE(BASELINE_TAG_OFFSET + 17)),
  };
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

test("no_snapshot_stale_baseline — no snapshot at all: risk-increasing refuses, zero CPI", async () => {
  const fixture = await armedAndFunded();
  deepStrictEqual(readBaseline(fixture), null);

  const sig = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  expectRefusal(sig, "StaleBaseline");

  // The refusal fired at check 4, before any venue read or CPI (§7).
  const cpiLogs = logsOf(sig).filter(
    (line) => line.includes(PHOENIX_PROGRAM_ID) || line.includes(HAWKEYE_PROGRAM_ID),
  );
  deepStrictEqual(cpiLogs, []);

  // Zero state change: the baseline slot is still unset after the refusal.
  deepStrictEqual(readBaseline(fixture), null);
});

test("snapshot_59min_passes_61min_refuses — 59 min passes; 61 min refuses risk-increasing, reduce-only passes", async () => {
  const fixture = await armedAndFunded();

  // §3.14 promotion: pre-midnight keeper snapshot, UTC-midnight crossing,
  // post-midnight keeper snapshot — the T_PRE one becomes the baseline.
  setClock(fixture, T_PRE);
  await sendSnapshotEquity(fixture, fixture.stranger);
  setClock(fixture, T_POST);
  await sendSnapshotEquity(fixture, fixture.stranger);
  const baseline = readBaseline(fixture);
  strictEqual(baseline.takenAt, Number(T_PRE));
  strictEqual(baseline.equityCents, DEPOSIT_CENTS);

  // Review Focus #5, passing leg: 59 minutes after the pre-midnight snapshot
  // the risk-increasing order still passes — and the D-2 order_path snapshot
  // rides the fill (same E_now read).
  setClock(fixture, MIN_59);
  const passSig = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  const passEvents = parseGuardianEvents(logsOf(passSig));
  deepStrictEqual(passEvents.refusalReasons, []);
  strictEqual(passEvents.orderSettled, true);
  const written = decodedEvents(idl, logsOf(passSig)).filter((e) => e.name === "SnapshotWritten");
  strictEqual(written.length, 1);
  strictEqual(written[0].data.writer.OrderPath !== undefined, true);

  // Refusing leg: 61 minutes — outside the 60-minute window. Risk-increasing
  // refuses StaleBaseline; the baseline state is untouched (§7: a refusal
  // carries zero state change).
  setClock(fixture, MIN_61);
  const refuseSig = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  expectRefusal(refuseSig, "StaleBaseline");
  deepStrictEqual(readBaseline(fixture), baseline);

  // The SAME stale state keeps reduce-only open (SPEC-BE §5.4 row: reduce-only
  // passes). §3.10 `reduce_only_close` is Task 8's instruction — the pinned
  // direction rides the reduce-only `order` risk class, which shares the
  // exact check-4 skip.
  const roSig = await orderTx(fixture, fixture.owner, { ...REDUCE_ONLY_SELL, notional_usd_cents: 100_000 });
  const roEvents = parseGuardianEvents(logsOf(roSig));
  deepStrictEqual(roEvents.refusalReasons, []);
  strictEqual(roEvents.orderSettled, true);
  const roSettled = decodedEvents(idl, logsOf(roSig)).filter((e) => e.name === "OrderSettled");
  strictEqual(roSettled.length, 1);
  strictEqual(roSettled[0].data.risk_class.ReduceOnly !== undefined, true);
});

test("post_midnight_snapshot_never_baseline — only-post-midnight snapshot present → StaleBaseline", async () => {
  const fixture = await armedAndFunded();

  // A single snapshot, taken post-midnight: the write lands, but nothing
  // promotes — a post-midnight snapshot is NEVER the baseline (§3.14).
  setClock(fixture, T_POST);
  const snapRec = await sendSnapshotEquity(fixture, fixture.stranger);
  const snaps = decodedEvents(idl, snapRec.logs).filter((e) => e.name === "SnapshotWritten");
  strictEqual(snaps.length, 1);
  strictEqual(snaps[0].data.writer.Keeper !== undefined, true);
  deepStrictEqual(readBaseline(fixture), null);

  const sig = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  expectRefusal(sig, "StaleBaseline");
});

test("overnight_move_measured_from_last_snapshot — D measured from the pre-midnight baseline, not a rolled value", async () => {
  const fixture = await armedAndFunded();
  setClock(fixture, T_PRE);
  await sendSnapshotEquity(fixture, fixture.stranger);
  setClock(fixture, T_POST);
  await sendSnapshotEquity(fixture, fixture.stranger);
  const baseline = readBaseline(fixture);
  strictEqual(baseline.takenAt, Number(T_PRE));

  // Overnight the account loses $600 (a real Phoenix withdrawal): equity
  // 940_000 cents. The keeper snapshot records it in latest_snapshot —
  // measuring D from that rolled value would read ~0 loss and pass. The slot
  // jumps past Phoenix's 150-slot deposit cooldown first.
  setClock(fixture, T_POST, 200n);
  await withdrawCollateral(fixture, fixture.owner, OVERNIGHT_WITHDRAW_ATOMS, fixture.depositTokenAccount);
  setClock(fixture, T_POST + 2n);
  await sendSnapshotEquity(fixture, fixture.stranger);
  // §5.5 row 5 precedes row 6: the 200-slot cooldown jump staled the oracle
  // publish slot, so the tripwire (Task 7) would refuse VenueTripwire before
  // the daily-loss check. The pusher resumes first — this test isolates the
  // D measurement (check 6) against a fresh feed.
  await pusherResumed(fixture, T_POST + 2n);

  // The risk-increasing order refuses with DailyLossLimit: D = 1_000_000 −
  // 940_000 = 60_000 ≥ the 50_000-cent rope limit, measured from the
  // pre-midnight baseline. The baseline is only ~30 minutes old, so
  // StaleBaseline does not fire — §5.5 step 4 orders baseline validity
  // (check 4) before the limit comparison (check 6).
  const sig = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  expectRefusal(sig, "DailyLossLimit");

  // No Phoenix order CPI fired; the Hawkeye margin read (check 6's E_now
  // input) is the only venue touch in the refusal transaction.
  const phoenixLogs = logsOf(sig).filter((line) => line.includes(PHOENIX_PROGRAM_ID));
  deepStrictEqual(phoenixLogs, []);
});

test("midday_order_passes_with_overnight_baseline — freshness is the overnight guard, not an all-day re-check", async () => {
  const fixture = await armedAndFunded();
  // The §3.14 promotion: the 23:30 pre-midnight snapshot becomes the
  // baseline at the UTC-midnight crossing.
  setClock(fixture, T_PRE);
  await sendSnapshotEquity(fixture, fixture.stranger);
  setClock(fixture, T_POST);
  await sendSnapshotEquity(fixture, fixture.stranger);
  const baseline = readBaseline(fixture);
  strictEqual(baseline.takenAt, Number(T_PRE));

  // Mid-day (14:00 UTC): the promoted baseline is ~14.5 hours old — far
  // outside the 60-minute window — but freshness is the OVERNIGHT guard,
  // enforced only inside the first hour of the UTC day. The promoted
  // baseline serves the whole day, so the risk-increasing order proceeds
  // and fills. Under the old all-day re-check this refused StaleBaseline.
  setClock(fixture, MID_DAY);
  const sig = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  const events = parseGuardianEvents(logsOf(sig));
  deepStrictEqual(events.refusalReasons, []);
  strictEqual(events.orderSettled, true);
  const settled = decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled");
  strictEqual(settled.length, 1);
  // S-4 (Task 10): the order filled; the authenticated response upgrades the
  // receipt to `filled`.
  strictEqual(settled[0].data.outcome.Filled !== undefined, true);
});

test("keeper_writer_tag_recorded — permissionless write tags keeper; the owner's write tags owner", async () => {
  const fixture = await armedAndFunded();
  setClock(fixture, T_PRE);
  const clock = fixture.litesvm.getClock();

  // A stranger is a valid permissionless caller (§3.14): the write lands
  // tagged `keeper`, stamped from the Clock sysvar.
  const rec = await sendSnapshotEquity(fixture, fixture.stranger);
  const snaps = decodedEvents(idl, rec.logs).filter((e) => e.name === "SnapshotWritten");
  strictEqual(snaps.length, 1);
  strictEqual(snaps[0].data.writer.Keeper !== undefined, true);
  strictEqual(snaps[0].data.taken_at.toNumber(), Number(clock.unixTimestamp));
  strictEqual(snaps[0].data.slot.toNumber(), Number(clock.slot));
  strictEqual(snaps[0].data.equity_usd_cents.toNumber(), DEPOSIT_CENTS);

  // The owner calling the same instruction tags `owner` (§3.14 writer set).
  const ownerRec = await sendSnapshotEquity(fixture, fixture.owner);
  const ownerSnaps = decodedEvents(idl, ownerRec.logs).filter((e) => e.name === "SnapshotWritten");
  strictEqual(ownerSnaps.length, 1);
  strictEqual(ownerSnaps[0].data.writer.Owner !== undefined, true);
});
