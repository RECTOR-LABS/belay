// Test harness for the Guardian program: LiteSVM fixture with the real Phoenix +
// Hawkeye binaries and the built guardian .so, PDA helpers over the PROGRAM-SPEC §4
// seed scheme, the demo rope, and the §7 refusal-landing assertion helpers.
//
// Refusal landing model (PROGRAM-SPEC §7 [NORMATIVE]): a domain refusal is a
// SUCCESSFUL transaction — no CPI, `Refusal` event emitted, no `OrderSettled`.
// Aborts (`#[error_code]`) are misuse only; `expectAbort` asserts failure instead.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  addSignersToTransactionMessage,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  createKeyPairSignerFromBytes,
  generateKeyPairSigner,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { BorshCoder, BN } from "@coral-xyz/anchor";
import { buildRegisterTraderIx } from "@ellipsis-labs/rise";
import { LiteSVM } from "litesvm";

export const GUARDIAN_PROGRAM_ID = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";
export const PHOENIX_PROGRAM_ID = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
export const HAWKEYE_PROGRAM_ID = "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const idlPath = path.join(repoRoot, "program", "target", "idl", "guardian.json");
const guardianSo = path.join(repoRoot, "program", "target", "deploy", "guardian.so");
const binariesDir = path.join(repoRoot, ".cache", "binaries");
const MAINNET_RPC = "https://api.mainnet-beta.solana.com";

// Closed §6 typed-outcome order, as the program's on-chain `RefusalReason` enum index.
// The wire layout (variant index u8) follows the spec §5 event table; once the IDL
// carries the real event types the decode here and the Rust enum must stay in lockstep.
export const REFUSAL_REASONS = [
  "UnauthorizedAgent",
  "StaleBaseline",
  "DailyLossLimit",
  "MarketNotAllowed",
  "ExposureCapExceeded",
  "LeverageCapExceeded",
  "SlippageBandExceeded",
  "VenueTripwire",
  "BadReturnData",
] as const;

// SOL-PERP market on the default-localnet fixture (allowlist demo rope, one market).
export const SOL_PERP_MARKET = "CByKdU5zCv8Z6Wf99nv7AbfXiLk1fCptyhAkq7cTJgAD";

// Phoenix fixed program addresses (phoenix-rise-ix constants.rs, mainnet pins).
export const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const PHOENIX_LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
export const PHOENIX_GLOBAL_CONFIGURATION = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";

// Phoenix trader-account header (phoenix-rise-accounts TraderHeader, repr(C)):
// discriminant u64 | sequence (u64, u64) | key [u8;32] | authority [u8;32] |
// trader_state 16 | padding 8 | max_positions u32 | preference_bits u32 |
// position_authority [u8;32].
const TRADER_AUTHORITY_OFFSET = 56;
const TRADER_POSITION_AUTHORITY_OFFSET = 120;

function bytes32(address) {
  return publicKey(address).toBytes();
}

// Reads the two seat fields straight out of the trader account bytes.
export function traderSeats(svm, traderAccountAddress) {
  const account = svm.getAccount(publicKey(traderAccountAddress).toBase58());
  const data = account.data;
  return {
    authority: bytes32(data.subarray(TRADER_AUTHORITY_OFFSET, TRADER_AUTHORITY_OFFSET + 32)),
    positionAuthority: bytes32(data.subarray(TRADER_POSITION_AUTHORITY_OFFSET, TRADER_POSITION_AUTHORITY_OFFSET + 32)),
  };
}

// Trader subaccount PDA: seeds ["trader", authority, pda_index, subaccount_index].
export function traderAccountPda(ownerAddress, traderPdaIndex = 0, subaccountIndex = 0) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), bytes32(ownerAddress), Buffer.from([traderPdaIndex]), Buffer.from([subaccountIndex])],
    publicKey(PHOENIX_PROGRAM_ID),
  )[0].toBase58();
}

// Standard demo rope (brief): 5x max leverage, SOL-PERP allowlist,
// daily loss limit $500.00 in cents, auto-close off (O-3 default on-chain).
export const DEMO_ROPE = Object.freeze({
  max_leverage: 5,
  max_slippage_bp: 500,
  daily_loss_limit_usd_cents: 50_000,
  markets_allowlist: [SOL_PERP_MARKET],
});

function eventId(name) {
  return createHash("sha256").update(`event:${name}`).digest().subarray(0, 8);
}

const EMBER_PROGRAM = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy";

function publicKey(address) {
  return address instanceof PublicKey ? address : new PublicKey(address);
}

export function policyPda(ownerAddress) {
  return PublicKey.findProgramAddressSync(["policy", publicKey(ownerAddress).toBytes()], publicKey(GUARDIAN_PROGRAM_ID))[0].toBase58();
}

export function authorityPda(ownerAddress) {
  return PublicKey.findProgramAddressSync(["authority", publicKey(ownerAddress).toBytes()], publicKey(GUARDIAN_PROGRAM_ID))[0].toBase58();
}

const FIXTURE_JSON = JSON.parse(
  readFileSync(
    path.join(
      path.dirname(createRequire(import.meta.url).resolve("@ellipsis-labs/rise/package.json")),
      "test-fixtures",
      "default-localnet.json",
    ),
    "utf8",
  ),
);

// Deterministic fixture signer: ed25519 from sha256("<baseSeed>-<seed>").
async function fixtureSigner(seed) {
  const seedBytes = createHash("sha256").update(`${FIXTURE_JSON.keypairBaseSeed}-${seed}`).digest();
  const legacy = Keypair.fromSeed(seedBytes);
  return await createKeyPairSignerFromBytes(legacy.secretKey);
}

function kitInstruction(ix) {
  return {
    programAddress: ix.programId,
    accounts: ix.accounts.map((a) => ({
      address: a.pubkey,
      role: (a.isSigner ? 2 : 0) | (a.isWritable ? 1 : 0),
    })),
    data: Buffer.from(ix.dataBase64, "base64"),
  };
}

// Replays the fixture's deterministic setup transactions (global configuration,
// markets, oracle prices, seeded traders) into LiteSVM so Phoenix instructions
// have their real account state to work against.
// The setup transactions assume the Phoenix collateral mint already exists —
// on the Rust runner it is minted by the Ember init we skip, so we mint it
// here (create + InitializeMint2, mint authority = payer, 6 decimals).
async function seedCollateralMint(svm, signerFor) {
  const collateral = FIXTURE_JSON.mints.find((m) => m.name === "phoenixCollateral");
  const payer = await signerFor("payer");
  const mint = await signerFor(collateral.seed);
  const mintAddress = new PublicKey(mint.address);
  const mintLen = 82n;
  const lamports = svm.minimumBalanceForRentExemption(mintLen);
  const createData = Buffer.alloc(52);
  createData.writeBigUInt64LE(lamports, 4);
  createData.writeBigUInt64LE(mintLen, 12);
  createData.set(new PublicKey(SPL_TOKEN_PROGRAM).toBytes(), 20);
  const create = {
    programAddress: "11111111111111111111111111111111",
    accounts: [
      { address: payer.address, role: 3 },
      { address: mint.address, role: 3 },
    ],
    data: createData,
  };
  const initializeData = Buffer.alloc(2 + 32 + 1);
  initializeData[0] = 20; // SPL InitializeMint2
  initializeData[1] = collateral.decimals;
  initializeData.set(new PublicKey(payer.address).toBytes(), 2);
  initializeData[34] = 0; // no freeze authority
  const initialize = {
    programAddress: SPL_TOKEN_PROGRAM,
    accounts: [{ address: mint.address, role: 1 }],
    data: initializeData,
  };
  const receipt = await sendTx(svm, [create, initialize], [payer, mint]);
  if (!receipt.ok) {
    throw new Error(`fixture collateral mint failed: ${receipt.errName}\n${receipt.logs.join("\n")}`);
  }
}

function cap(name) {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

async function runFixtureSetup(svm) {
  const signersBySeed = new Map();
  const signerFor = async (seed) => {
    if (!signersBySeed.has(seed)) {
      signersBySeed.set(seed, await fixtureSigner(seed));
    }
    return signersBySeed.get(seed);
  };
  for (const signer of FIXTURE_JSON.signers) {
    if (signer.initialLamports > 0) {
      svm.airdrop((await signerFor(signer.seed)).address, BigInt(signer.initialLamports));
    }
  }
  await seedCollateralMint(svm, signerFor);
  // Instructions one transaction each: the fixture's transactions mix programs
  // this harness does not load (Ember is skipped below), and the real runner
  // applies them stepwise. Ember's role — minting the Phoenix collateral into
  // the actor token accounts — is replaced by direct MintTo, so the deposits
  // that follow have balance to pull from.
  const collateralMint = FIXTURE_JSON.mints.find((m) => m.name === "phoenixCollateral").pubkey;
  for (const setup of FIXTURE_JSON.setupTransactions) {
    const txSigners = [];
    for (const seed of setup.signerSeeds) {
      txSigners.push(await signerFor(seed));
    }
    const actor = FIXTURE_JSON.actors.find((a) => setup.name === `seed${cap(a.name)}Collateral`);
    for (const ix of setup.instructions) {
      if (ix.programId === EMBER_PROGRAM) {
        if (!actor) continue; // initializeEmber seeds the exchange we replace with direct mints
        const mintData = Buffer.alloc(9);
        mintData[0] = 7; // SPL MintTo
        mintData.writeBigUInt64LE(BigInt(actor.phoenixDepositAtoms), 1);
        const mintTo = {
          programAddress: SPL_TOKEN_PROGRAM,
          accounts: [
            { address: collateralMint, role: 1 },
            { address: actor.phoenixTokenAccount, role: 1 },
            { address: (await signerFor("payer")).address, role: 2 },
          ],
          data: mintData,
        };
        const receipt = await sendTx(svm, [mintTo], [await signerFor("payer")]);
        if (!receipt.ok) {
          throw new Error(`fixture collateral mint-to failed: ${receipt.errName}\n${receipt.logs.join("\n")}`);
        }
        continue;
      }
      const receipt = await sendTx(svm, [kitInstruction(ix)], txSigners);
      if (!receipt.ok) {
        throw new Error(`fixture setup ${setup.name}/${ix.name} failed: ${receipt.errName}\n${receipt.logs.join("\n")}`);
      }
    }
  }
}

function dumpProgram(programId, outFile) {
  if (existsSync(outFile)) return;
  mkdirSync(binariesDir, { recursive: true });
  const res = spawnSync("solana", ["-u", MAINNET_RPC, "program", "dump", programId, outFile], { encoding: "utf8" });
  if (res.status !== 0 || !existsSync(outFile)) {
    throw new Error(`solana program dump ${programId} failed: ${res.stderr || res.stdout}`);
  }
}

let defaultEnvPromise = null;

export async function loadFixture() {
  if (!existsSync(guardianSo)) {
    throw new Error(`guardian.so missing at ${guardianSo} — run anchor build first`);
  }
  dumpProgram(PHOENIX_PROGRAM_ID, path.join(binariesDir, "phoenix_eternal.so"));
  dumpProgram(HAWKEYE_PROGRAM_ID, path.join(binariesDir, "phoenix_hawkeye.so"));

  const svm = new LiteSVM();
  svm.addProgramFromFile(PHOENIX_PROGRAM_ID, path.join(binariesDir, "phoenix_eternal.so"));
  svm.addProgramFromFile(HAWKEYE_PROGRAM_ID, path.join(binariesDir, "phoenix_hawkeye.so"));
  svm.addProgramFromFile(GUARDIAN_PROGRAM_ID, guardianSo);

  await runFixtureSetup(svm);

  const payer = await generateKeyPairSigner();
  const owner = await generateKeyPairSigner();
  const agent = await generateKeyPairSigner();
  const stranger = await generateKeyPairSigner();
  const oracle = await generateKeyPairSigner();

  svm.airdrop(payer.address, 100_000_000_000n);
  svm.airdrop(owner.address, 10_000_000_000n);
  svm.airdrop(agent.address, 2_000_000_000n);
  svm.airdrop(stranger.address, 1_000_000_000n);

  return { litesvm: svm, payer, owner, agent, stranger, oracle };
}

function defaultEnv() {
  defaultEnvPromise ??= loadFixture();
  return defaultEnvPromise;
}

// --- transactions -----------------------------------------------------------

// Builds and sends a v0 transaction, recording the receipt under its signature so
// expectRefusal/expectAbort can resolve `txSig`. Returns {sig, ok, logs, errName}.
export async function sendTx(litesvm, instructions, signers) {
  const payer = signers[0];
  if (!payer) {
    throw new Error("sendTx needs signers[0] as the fee payer");
  }
  let message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => litesvm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const nonFeePayerSigners = signers.slice(1);
  if (nonFeePayerSigners.length > 0) {
    message = addSignersToTransactionMessage(nonFeePayerSigners, message);
  }
  const tx = await signTransactionMessageWithSigners(message);
  const sig = getSignatureFromTransaction(tx);
  const result = litesvm.sendTransaction(tx);
  // Success: TransactionMetadata (logs() directly, no err). Failure: FailedTransactionMetadata (err() + meta().logs()).
  let errName = null;
  const failed = typeof result.err === "function";
  const logs = (failed ? result.meta() : result).logs();
  const err = failed ? result.err() : null;
  // LiteSVM rejects a transaction whose full message byte-duplicates an earlier
  // one on the same instance — even though the signature differs via blockhash.
  // That failure has EMPTY logs and a bare numeric err (observed 6), which is
  // NOT a program abort: no instruction ran. Surface it by name so callers do
  // not mistake it for a typed program error (tests pad with a varying
  // instruction to avoid the case).
  if (failed && logs.length === 0 && typeof err === "number") {
    errName = "LiteSvmDuplicateMessage";
  }
  const receipt = { sig, ok: !failed, logs, errName: failed ? (errName ?? resolveErrorName(logs, err)) : null };
  receipts.set(sig, receipt);
  return receipt;
}

const receipts = new Map();

function receiptOf(txSig) {
  const receipt = receipts.get(txSig);
  if (!receipt) {
    throw new Error(`no recorded receipt for ${txSig} — send transactions through harness sendTx`);
  }
  return receipt;
}

// A receipt's raw program logs, for event decoding in the tests.
export function logsOf(txSig) {
  return receiptOf(txSig).logs;
}

function resolveErrorName(logs, err) {
  const anchorMatch = logs.map((l) => l.match(/Error Code: (\w+)\./)).find(Boolean);
  if (anchorMatch) return anchorMatch[1];
  const inner = err?.error ?? err?.instructionError ?? null;
  if (inner && typeof inner === "object" && "InstructionErrorCustom" in inner) {
    return `Custom#${inner.InstructionErrorCustom.code}`;
  }
  return "InstructionError";
}

// --- refusal-landing assertions ----------------------------------------------

// Parses guardian event carriers out of tx logs: "Program data: <base64>" lines.
// Refusal reasons decode from the first payload byte (§6 closed-enum variant index);
// OrderSettled detection needs the discriminator only.
export function parseGuardianEvents(logs) {
  const refusalDisc = eventId("Refusal");
  const settledDisc = eventId("OrderSettled");
  const refusalReasons = [];
  let orderSettled = false;
  for (const line of logs) {
    if (!line.startsWith("Program data: ")) continue;
    const data = Buffer.from(line.slice("Program data: ".length), "base64");
    if (data.subarray(0, 8).equals(refusalDisc)) {
      const variant = data[8];
      const reason = REFUSAL_REASONS[variant] ?? `<unknown RefusalReason#${variant}>`;
      refusalReasons.push(reason);
    } else if (data.subarray(0, 8).equals(settledDisc)) {
      orderSettled = true;
    }
  }
  return { refusalReasons, orderSettled };
}

export function assertRefusalLanded(logs, reason) {
  const { refusalReasons, orderSettled } = parseGuardianEvents(logs);
  if (!refusalReasons.includes(reason)) {
    throw new Error(`Refusal reason ${reason} not emitted (got: ${JSON.stringify(refusalReasons)})`);
  }
  if (orderSettled) {
    throw new Error(`OrderSettled present in a refused transaction for ${reason} — §7 violation`);
  }
}

// Asserts the §7 refusal landing: the transaction SUCCEEDS, its parsed `Refusal`
// event carries `reason`, and no `OrderSettled` event exists in it.
export function expectRefusal(txSig, reason) {
  const receipt = receiptOf(txSig);
  if (!receipt.ok) {
    throw new Error(`expected a successful transaction carrying the ${reason} refusal, it failed: ${receipt.errName}`);
  }
  assertRefusalLanded(receipt.logs, reason);
  return receipt;
}

// Asserts the transaction FAILED with the named `#[error_code]` error.
export function expectAbort(txSig, errorName) {
  const receipt = receiptOf(txSig);
  if (receipt.ok) {
    throw new Error(`expected transaction to abort with ${errorName}, it succeeded`);
  }
  if (receipt.errName !== errorName) {
    throw new Error(`expected abort with ${errorName}, got ${receipt.errName}`);
  }
  return receipt;
}

// --- delegation path ---------------------------------------------------------

// Registers the owner's Phoenix trader account (setup for the delegation tests):
// trader subaccount PDA 0/0, payer == trader == owner.
export async function registerTraderAccount(fixture, owner) {
  const traderAccount = traderAccountPda(owner.address);
  const ix = buildRegisterTraderIx({
    payer: owner.address,
    trader: owner.address,
    traderAccount,
    maxPositions: 16n,
    traderPdaIndex: 0,
    traderSubaccountIndex: 0,
  });
  const rec = await sendTx(fixture.litesvm, [ix], [owner]);
  if (!rec.ok) {
    throw new Error(`register_trader failed: ${rec.errName}`);
  }
  return traderAccount;
}

// Calls `create_policy_and_delegate` with the demo rope (opts.rope overrides fields).
// Returns the derived PDAs plus the rope sent. The owner must either be the
// fixture owner or come with `opts.ownerSigner` — a mismatch without a signer
// would silently drop the owner signature, so it throws instead.
export async function delegateAndArm(opts = {}) {
  const { litesvm, payer, owner } = opts.fixture ?? (await defaultEnv());
  const rope = { ...DEMO_ROPE, ...opts.rope };
  const ownerAddress = opts.owner ?? owner.address;
  const ownerSigner = opts.ownerSigner ?? (ownerAddress === owner.address ? owner : null);
  if (!ownerSigner) {
    throw new Error("delegateAndArm needs opts.ownerSigner when opts.owner is not the fixture owner");
  }
  const policy = policyPda(ownerAddress);
  const authority = authorityPda(ownerAddress);
  const traderAccount = opts.traderAccount;
  if (!traderAccount) {
    throw new Error("delegateAndArm needs opts.traderAccount — register one with registerTraderAccount");
  }

  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  // The Anchor coder needs BN for u64 fields; keep the returned rope plain.
  const coder = new BorshCoder(idl);
  const data = coder.instruction.encode("create_policy_and_delegate", {
    rope: {
      ...rope,
      daily_loss_limit_usd_cents: new BN(rope.daily_loss_limit_usd_cents),
      markets_allowlist: rope.markets_allowlist.map((k) => publicKey(k)),
    },
  });

  const rec = await sendTx(
    litesvm,
    [
      {
        programAddress: GUARDIAN_PROGRAM_ID,
        accounts: [
          { address: ownerAddress, role: 3 }, // signer + writable (payer)
          { address: policy, role: 1 }, // writable (created here)
          { address: authority, role: 0 },
          { address: traderAccount, role: 1 }, // writable (Phoenix mutates it)
          { address: PHOENIX_PROGRAM_ID, role: 0 },
          { address: PHOENIX_LOG_AUTHORITY, role: 0 },
          { address: PHOENIX_GLOBAL_CONFIGURATION, role: 0 },
          { address: "11111111111111111111111111111111", role: 0 }, // system
        ],
        data,
      },
    ],
    [payer, ownerSigner],
  );
  if (!rec.ok) {
    const err = new Error(`create_policy_and_delegate failed: ${rec.errName}`);
    err.sig = rec.sig;
    throw err;
  }
  return { policyPda: policy, authorityPda: authority, rope, txSig: rec.sig };
}

// Revokes the delegation (G-4). Owner-signing rules mirror delegateAndArm.
export async function revokeDelegation(opts = {}) {
  const { litesvm, payer, owner } = opts.fixture ?? (await defaultEnv());
  const ownerAddress = opts.owner ?? owner.address;
  const ownerSigner = opts.ownerSigner ?? (ownerAddress === owner.address ? owner : null);
  if (!ownerSigner) {
    throw new Error("revokeDelegation needs opts.ownerSigner when opts.owner is not the fixture owner");
  }
  const policy = policyPda(ownerAddress);
  const authority = authorityPda(ownerAddress);
  const traderAccount = opts.traderAccount;
  if (!traderAccount) {
    throw new Error("revokeDelegation needs opts.traderAccount");
  }

  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const data = new BorshCoder(idl).instruction.encode("revoke_delegation", {});

  const instructions = [
    {
      programAddress: GUARDIAN_PROGRAM_ID,
      accounts: [
        { address: ownerAddress, role: 3 },
        { address: policy, role: 1 },
        { address: authority, role: 0 },
        { address: traderAccount, role: 1 },
        { address: PHOENIX_PROGRAM_ID, role: 0 },
        { address: PHOENIX_LOG_AUTHORITY, role: 0 },
        { address: PHOENIX_GLOBAL_CONFIGURATION, role: 0 },
      ],
      data,
    },
  ];
  if (opts.extraInstruction) {
    instructions.push(opts.extraInstruction);
  }
  const rec = await sendTx(
    litesvm,
    instructions,
    [payer, ownerSigner],
  );
  if (!rec.ok) {
    const err = new Error(`revoke_delegation failed: ${rec.errName}`);
    err.sig = rec.sig;
    throw err;
  }
  return { policyPda: policy, authorityPda: authority, txSig: rec.sig };
}

// --- S-11 snapshot path (Task 6) ----------------------------------------------

// §3.14 `snapshot_equity` over the §4 PDAs and the fixture's ViewMargin tails
// (gti/atb arenas): permissionless — the caller takes the writer tag (keeper
// for a non-owner, owner for the policy owner; the order path writes inline).
export function snapshotEquityIx(fixture, callerAddress) {
  const ownerAddress = fixture.owner.address;
  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const data = new BorshCoder(idl).instruction.encode("snapshot_equity", {});
  return {
    programAddress: GUARDIAN_PROGRAM_ID,
    accounts: [
      { address: callerAddress, role: 2 }, // permissionless signer
      { address: policyPda(ownerAddress), role: 1 }, // policy (mut)
      { address: traderAccountPda(ownerAddress), role: 1 }, // trader (mut)
      { address: HAWKEYE_PROGRAM_ID, role: 0 },
      { address: PHOENIX_PROGRAM_ID, role: 0 },
      { address: PHOENIX_GLOBAL_CONFIGURATION, role: 1 },
      { address: FIXTURE_JSON.addresses.perpAssetMap, role: 1 },
      { address: FIXTURE_JSON.addresses.globalTraderIndex[0], role: 1 },
      { address: FIXTURE_JSON.addresses.activeTraderBuffer[0], role: 1 },
    ],
    data,
  };
}

// Sends a permissionless snapshot as `caller`; throws on abort. Snapshots
// repeat byte-identically across clock steps (same accounts, same data), and
// LiteSVM rejects a repeated message shape outright (sendTx note) — pad with
// a varying payer transfer so each snapshot message is unique.
export async function sendSnapshotEquity(fixture, caller) {
  fixture.snapNonce = (fixture.snapNonce ?? 0n) + 1n;
  const pad = {
    programAddress: "11111111111111111111111111111111",
    accounts: [
      { address: fixture.payer.address, role: 3 },
      { address: fixture.stranger.address, role: 1 },
    ],
    data: Buffer.from((() => {
      const d = Buffer.alloc(12);
      d.writeUInt32LE(2, 0); // system transfer
      d.writeBigUInt64LE(fixture.snapNonce, 4);
      return d;
    })()),
  };
  const rec = await sendTx(
    fixture.litesvm,
    [pad, snapshotEquityIx(fixture, caller.address)],
    [fixture.payer, caller],
  );
  if (!rec.ok) {
    throw new Error(`snapshot_equity failed: ${rec.errName}\n${rec.logs.join("\n")}`);
  }
  return rec;
}

// Overwrites the LiteSVM Clock sysvar: `unixTimestamp` drives the program's
// Clock reads (taken_at stamps, baseline age math); the slot advances by
// `slotBump` per call so the blockhash lifetime stays safe. Pusher-independent
// time control for the S-11 tests. A larger `slotBump` clears Phoenix's
// 150-slot deposit cooldown before a withdrawal leg.
export function setClock(fixture, unixTimestamp, slotBump = 1n) {
  const svm = fixture.litesvm;
  const clock = svm.getClock();
  clock.slot += slotBump;
  clock.unixTimestamp = BigInt(unixTimestamp);
  svm.setClock(clock);
}

// Decodes every guardian event in a receipt's logs through the IDL event coder.
export function decodedEvents(idl, logs) {
  const coder = new BorshCoder(idl);
  const events = [];
  for (const line of logs) {
    if (!line.startsWith("Program data: ")) continue;
    const event = coder.events.decode(line.slice("Program data: ".length));
    if (event) events.push(event);
  }
  return events;
}

