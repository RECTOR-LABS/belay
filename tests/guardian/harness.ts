// Test harness for the Guardian program: LiteSVM fixture with the real Phoenix +
// Hawkeye binaries and the built guardian .so, PDA helpers over the PROGRAM-SPEC §4
// seed scheme, the demo rope, and the §7 refusal-landing assertion helpers.
//
// Refusal landing model (PROGRAM-SPEC §7 [NORMATIVE]): a domain refusal is a
// SUCCESSFUL transaction — no CPI, `Refusal` event emitted, no `OrderSettled`.
// Aborts (`#[error_code]`) are misuse only; `expectAbort` asserts failure instead.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import {
  addSignersToTransactionMessage,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { BorshCoder } from "@coral-xyz/anchor";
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

// Standard demo rope (brief): 5x max leverage, SOL-PERP allowlist,
// daily loss limit $500.00 in cents, auto-close off (O-3 default on-chain).
export const DEMO_ROPE = Object.freeze({
  max_leverage: 5,
  daily_loss_limit_usd_cents: 50_000,
  markets_allowlist: [SOL_PERP_MARKET],
});

function eventId(name) {
  return createHash("sha256").update(`event:${name}`).digest().subarray(0, 8);
}

function publicKey(address) {
  return address instanceof PublicKey ? address : new PublicKey(address);
}

export function policyPda(ownerAddress) {
  return PublicKey.findProgramAddressSync(["policy", publicKey(ownerAddress).toBytes()], publicKey(GUARDIAN_PROGRAM_ID))[0].toBase58();
}

export function authorityPda(ownerAddress) {
  return PublicKey.findProgramAddressSync(["authority", publicKey(ownerAddress).toBytes()], publicKey(GUARDIAN_PROGRAM_ID))[0].toBase58();
}

// --- fixture ----------------------------------------------------------------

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
  const failed = typeof result.err === "function";
  const logs = (failed ? result.meta() : result).logs();
  const err = failed ? result.err() : null;
  const receipt = { sig, ok: !failed, logs, errName: failed ? resolveErrorName(logs, err) : null };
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

// --- delegation path (Task 3 lands the on-chain instruction) ------------------

// Calls `create_policy_and_delegate` with the demo rope (opts.rope overrides fields).
// Returns the derived PDAs plus the rope sent. Requires the IDL instruction; until
// Task 3 regenerates it this throws — its test is the plan-mandated skip.
export async function delegateAndArm(opts = {}) {
  const { litesvm, payer, owner } = opts.fixture ?? (await defaultEnv());
  const rope = { ...DEMO_ROPE, ...opts.rope };
  const ownerAddress = opts.owner ?? owner.address;
  const policy = policyPda(ownerAddress);
  const authority = authorityPda(ownerAddress);
  const traderAccount = opts.traderAccount ?? null;
  if (!traderAccount) {
    throw new Error("delegateAndArm needs opts.traderAccount — the Phoenix trader account from the fixture setup");
  }

  const idl = JSON.parse(readFileSync(idlPath, "utf8"));
  const data = new BorshCoder(idl).instruction.encode("create_policy_and_delegate", { rope });

  const rec = await sendTx(
    litesvm,
    [
      {
        programAddress: GUARDIAN_PROGRAM_ID,
        accounts: [
          { address: ownerAddress, role: 3 }, // signer + writable
          { address: policy, role: 1 }, // writable
          { address: authority, role: 0 },
          { address: traderAccount, role: 1 },
          { address: PHOENIX_PROGRAM_ID, role: 0 },
          { address: "11111111111111111111111111111111", role: 0 }, // system
        ],
        data,
      },
    ],
    [payer, opts.ownerSigner ?? (ownerAddress === owner.address ? owner : null)].filter(Boolean),
  );
  if (!rec.ok) {
    throw new Error(`create_policy_and_delegate failed: ${rec.errName}`);
  }
  return { policyPda: policy, authorityPda: authority, rope, txSig: rec.sig };
}

