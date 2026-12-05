// Task 5: `order` path — caller auth (S-1) + rope bounds (S-3) over the real
// Phoenix binaries. Proof bar per §7: every rope-bound refusal is a
// SUCCESSFUL transaction — `Refusal` emitted, no `OrderSettled`, no CPI
// (verified via LiteSVM logs); `NotDelegated` is the one misuse abort (§6).
import { createHash } from "node:crypto";
import { strictEqual, deepStrictEqual, rejects } from "node:assert";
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
const ETH_ORDERBOOK = FIXTURE_JSON.markets.find((m) => m.symbol === "ETH").orderbook;
const COLLATERAL_MINT = FIXTURE_JSON.mints.find((m) => m.name === "phoenixCollateral").pubkey;
const SPL_TOKEN_PROGRAM = FIXTURE_JSON.programs.splToken;

const GUARDIAN_PROGRAM_ID = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";

// The fixture's deterministic "payer" — the collateral mint authority set by
// harness seedCollateralMint (the harness's random fixture.payer is only a
// fee payer). Same derivation as harness fixtureSigner.
async function fixtureMintAuthority() {
  const seedBytes = createHash("sha256").update(`${FIXTURE_JSON.keypairBaseSeed}-payer`).digest();
  return await createKeyPairSignerFromBytes(Keypair.fromSeed(seedBytes).secretKey);
}

// $10,000.00 deposited collateral; 6-decimal atoms (1 atom = $0.000001).
const DEPOSIT_ATOMS = 10_000_000_000n;
const DEPOSIT_CENTS = 1_000_000;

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
// market tails (one gti arena, one active-trader arena, spline — the layout
// the instruction pins for this slice).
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

async function orderTxFailing(fixture, signer, args) {
  let sig = null;
  await rejects(async () => {
    try {
      await orderTx(fixture, signer, args);
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  return sig;
}

// Creates the owner's SPL token account (raw create + InitializeAccount3, the
// seedCollateralMint pattern) so the Phoenix deposit has tokens to pull.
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

// Mints fresh collateral into the owner's token account (payer is the fixture
// mint authority) and deposits it into Phoenix as the trader wallet (G-1 made
// the authority PDA the position authority; the DEPOSIT path stays wallet-
// signed — the owner is still the trader authority).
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

// Armed policy + funded trader: the common fixture for the bound tests.
// Task 6 (S-11): risk-increasing orders refuse with `StaleBaseline` without a
// valid baseline — snapshot pre-midnight, cross the UTC midnight (the §3.14
// promotion promotes the T_PRE snapshot), and freeze the clock ~40 minutes
// into the 60-minute freshness window for every order below.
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
};

test("unauthorized_signer_refused — stranger signs, tx SUCCEEDS, Refusal emitted, no CPI", async () => {
  const fixture = await armedAndFunded();

  const sig = await orderTx(fixture, fixture.stranger, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  expectRefusal(sig, "UnauthorizedAgent");

  // The CPI never fired: no Phoenix (or Hawkeye) invocation in the tx logs.
  const phoenixLogs = logsOf(sig).filter(
    (line) => line.includes(PHOENIX_PROGRAM_ID) || line.includes(HAWKEYE_PROGRAM_ID),
  );
  deepStrictEqual(phoenixLogs, []);
});

test("revoked_agent_refused — S-9f: a REVOKED agent signs → UnauthorizedAgent (revocation, not mere absence)", async () => {
  const fixture = await armedAndFunded();
  await addAgent(fixture, fixture.agent.address);
  // Pre-revoke: the SAME agent and order pass S-1 and the order fills —
  // so the refusal below is caused by the revocation itself.
  const allowed = await orderTx(fixture, fixture.agent, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  deepStrictEqual(decodedEvents(idl, logsOf(allowed)).filter((e) => e.name === "Refusal"), []);
  await ownerTransition(fixture, "revoke_agent", { agent_key: publicKey(fixture.agent.address) }, [
    { address: fixture.owner.address, role: 3 },
    { address: policyPda(fixture.owner.address), role: 1 },
  ]);
  const sig = await orderTx(fixture, fixture.agent, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
  expectRefusal(sig, "UnauthorizedAgent");
});

test("market_not_allowlisted_refused — ETH orderbook is off the demo rope", async () => {
  const fixture = await armedAndFunded();

  const sig = await orderTx(fixture, fixture.owner, {
    ...BUY_RISK_INCREASING,
    market: ETH_ORDERBOOK,
    notional_usd_cents: 100_000,
  });
  expectRefusal(sig, "MarketNotAllowed");
  const phoenixLogs = logsOf(sig).filter((line) => line.includes(PHOENIX_PROGRAM_ID));
  deepStrictEqual(phoenixLogs, []);
});

test("exposure_cap_refused — $12k notional breaches the 100%-of-equity default cap", async () => {
  const fixture = await armedAndFunded();

  const sig = await orderTx(fixture, fixture.owner, {
    ...BUY_RISK_INCREASING,
    notional_usd_cents: 1_200_000,
  });
  expectRefusal(sig, "ExposureCapExceeded");
});

test("leverage_cap_refused_post_fill — pre-fill passes at 0.2x, post-fill 1.1x > 1x cap", async () => {
  // max_leverage 1 makes the POST-fill breach reachable inside the caps: the
  // first order fills at ~0.2x, the second alone is 0.9x (pre-fill passes),
  // but current exposure + order is ~1.1x of equity — over the cap.
  const fixture = await armedAndFunded({ max_leverage: 1 });

  const first = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 200_000 });
  const settled = decodedEvents(idl, logsOf(first)).filter((e) => e.name === "OrderSettled");
  strictEqual(settled.length, 1);
  // S-4 (Task 10): the fill landed and the authenticated response evidences
  // executed lots — the receipt is `filled`, never a guess (§5, §7).
  strictEqual(settled[0].data.outcome.Filled !== undefined, true);
  strictEqual(settled[0].data.side.Long !== undefined, true);
  strictEqual(settled[0].data.risk_class.RiskIncreasing !== undefined, true);
  strictEqual(settled[0].data.market.toBase58(), SOL_PERP_MARKET);
  strictEqual(settled[0].data.notional_usd_cents.toNumber(), 200_000);

  const sig = await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 900_000 });
  expectRefusal(sig, "LeverageCapExceeded");
});

test("slippage_band_refused — limit 80% below the mark breaches the 500bp rope band", async () => {
  const fixture = await armedAndFunded();

  const sig = await orderTx(fixture, fixture.owner, {
    ...BUY_RISK_INCREASING,
    notional_usd_cents: 100_000,
    kind: { Limit: {} },
    limit_price_q64: 300_000, // $30.00 vs a ~$150 mark
  });
  expectRefusal(sig, "SlippageBandExceeded");
});

test("not_delegated_refused — revoke FIRST, then order: misuse abort (§6)", async () => {
  const fixture = await loadFixture();
  fixture.nonce = 0;
  const traderAccount = await registerTraderAccount(fixture, fixture.owner);
  await delegateAndArm({ fixture, traderAccount });
  await revokeDelegation({ fixture, traderAccount });

  let sig = null;
  await rejects(async () => {
    try {
      await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 });
    } catch (err) {
      sig = err.sig;
      throw err;
    }
  });
  expectAbort(sig, "NotDelegated");
});


// Owner-signed transition helper (the 04 pattern): kill / add_agent.
async function ownerTransition(fixture, name, args, accounts) {
  const data = coder.instruction.encode(name, args);
  const rec = await sendTx(
    fixture.litesvm,
    [
      nonceInstruction(fixture),
      { programAddress: GUARDIAN_PROGRAM_ID, accounts, data },
    ],
    [fixture.payer, fixture.owner],
  );
  if (!rec.ok) {
    throw new Error(`${name} failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec;
}

async function killPolicy(fixture) {
  return ownerTransition(fixture, "kill", {}, [
    { address: fixture.owner.address, role: 3 },
    { address: policyPda(fixture.owner.address), role: 1 },
  ]);
}

async function addAgent(fixture, agentAddress) {
  return ownerTransition(
    fixture,
    "add_agent",
    { agent_key: publicKey(agentAddress) },
    [
      { address: fixture.owner.address, role: 3 },
      { address: policyPda(fixture.owner.address), role: 1 },
    ],
  );
}

const REDUCE_ONLY_SELL = {
  market: SOL_PERP_MARKET,
  side: { Short: {} },
  risk_class: { ReduceOnly: {} },
};

test("account_not_allowlisted_refused — allowlist binds the market ACCOUNT, not the argument", async () => {
  const fixture = await armedAndFunded();

  // Argument says SOL (allowlisted); the ACCOUNT passed to the instruction is
  // the ETH orderbook. The account is what gets read and CPI'd, so the refusal
  // must fire on it — a CPI to a non-allowlisted orderbook must never happen.
  const sig = await orderTx(fixture, fixture.owner, {
    ...BUY_RISK_INCREASING,
    market: SOL_PERP_MARKET,
    marketAccount: ETH_ORDERBOOK,
    notional_usd_cents: 100_000,
  });
  expectRefusal(sig, "MarketNotAllowed");
  const phoenixLogs = logsOf(sig).filter((line) => line.includes(PHOENIX_PROGRAM_ID));
  deepStrictEqual(phoenixLogs, []);
});

test("agent_reduce_only_under_killed_refused — §5.5: kill spares only the owner", async () => {
  const fixture = await armedAndFunded({ max_leverage: 1 });
  await addAgent(fixture, fixture.agent.address);
  // A live position exists (the 0.2x first order), so the agent's reduce-only
  // is refused by the GUARD, not by venue state.
  await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 200_000 });
  await killPolicy(fixture);

  const sig = await orderTx(fixture, fixture.agent, {
    ...REDUCE_ONLY_SELL,
    notional_usd_cents: 100_000,
  });
  expectRefusal(sig, "UnauthorizedAgent");
});

test("owner_reduce_only_under_killed_passes — reduces the position to a Filled receipt", async () => {
  const fixture = await armedAndFunded({ max_leverage: 1 });
  await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 200_000 });
  await killPolicy(fixture);

  const sig = await orderTx(fixture, fixture.owner, { ...REDUCE_ONLY_SELL, notional_usd_cents: 100_000 });
  const events = decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled");
  strictEqual(events.length, 1);
  // S-4 (Task 10): the trim filled (authenticated executed lots) — `filled`.
  strictEqual(events[0].data.outcome.Filled !== undefined, true);
  strictEqual(events[0].data.risk_class.ReduceOnly !== undefined, true);
});

test("reduce_only_at_cap_fill_path — de-risking trims pass the leverage cap", async () => {
  const fixture = await armedAndFunded({ max_leverage: 1 });
  // Open ~0.9x of exposure (within the 1x cap).
  await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 900_000 });

  // A reduce-only trim of the SAME size: post-fill = position − order = 0.
  // Under the old arithmetic (position + order = 1.8x) this refused with
  // LeverageCapExceeded; the fix lets the trim through, and the authenticated
  // response evidences the executed lots — `filled` (S-4, Task 10).
  const sig = await orderTx(fixture, fixture.owner, { ...REDUCE_ONLY_SELL, notional_usd_cents: 900_000 });
  const events = decodedEvents(idl, logsOf(sig)).filter((e) => e.name === "OrderSettled");
  strictEqual(events.length, 1);
  strictEqual(events[0].data.outcome.Filled !== undefined, true);
  strictEqual(events[0].data.risk_class.ReduceOnly !== undefined, true);
});

test("every refusal transaction carries NO OrderSettled event", async () => {
  // Belt-and-braces over the §7 landing model across all refusal cases.
  const fixture = await armedAndFunded({ max_leverage: 1 });
  // The leverage case needs the open position from the ~0.2x first order.
  await orderTx(fixture, fixture.owner, { ...BUY_RISK_INCREASING, notional_usd_cents: 200_000 });
  const cases = [
    { signer: fixture.stranger, args: { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000 }, reason: "UnauthorizedAgent" },
    { signer: fixture.owner, args: { ...BUY_RISK_INCREASING, market: ETH_ORDERBOOK, notional_usd_cents: 100_000 }, reason: "MarketNotAllowed" },
    { signer: fixture.owner, args: { ...BUY_RISK_INCREASING, notional_usd_cents: 1_200_000 }, reason: "ExposureCapExceeded" },
    { signer: fixture.owner, args: { ...BUY_RISK_INCREASING, notional_usd_cents: 900_000 }, reason: "LeverageCapExceeded" },
    { signer: fixture.owner, args: { ...BUY_RISK_INCREASING, notional_usd_cents: 100_000, kind: { Limit: {} }, limit_price_q64: 300_000 }, reason: "SlippageBandExceeded" },
  ];
  for (const c of cases) {
    const sig = await orderTx(fixture, c.signer, c.args);
    const receipt = expectRefusal(sig, c.reason);
    const events = decodedEvents(idl, receipt.logs).filter((e) => e.name === "OrderSettled");
    deepStrictEqual(events, []);
  }
});
