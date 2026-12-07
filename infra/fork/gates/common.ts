// Shared harness for the Task 14 gate evidence scripts (G-1..G-7).
//
// Every gate runs against the labelled lab fork (native agave 4.4.2, cloned
// production Phoenix state — infra/fork/README.md) over RPC, writes one
// evidence file (`evidence/g<N>.json`: {gate, pass, signature?, slot?,
// measured?, artifact_note?}), and FAILS CLOSED: any unexpected error is
// caught in the gate script's wrapper and recorded as pass:false before the
// process exits non-zero. The runner (`run-gates.sh`) exits 0 only when every
// executed gate passed AND all seven evidence files are present.
//
// Artifact note (TESTED ≠ GATED divergence): the 64-test suite runs the
// `program/target/deploy/guardian.so` build on LiteSVM while the fork runs the
// same SBPFv3 artifact deployed at genesis. The v3 verify (v3-verify.ts,
// measured 2026-12-06) proved that exact ELF LOADS AND EXECUTES on LiteSVM
// 1.6.3 — the suite and the fork exercise the same artifact class, so the
// divergence label is NOT mandatory. The default note records that verdict;
// if the fork's deployed build ever diverges from the suite's, set
// GATE_ARTIFACT_NOTE (env) and every evidence file carries the mandatory
// fork-vs-suite label instead.
//
// Usage (in a gate script): import from "./common.ts"; run node
// --experimental-strip-types infra/fork/gates/g<N>.ts with FORK_RPC_URL set
// (default http://127.0.0.1:8899).
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strict as assert } from "node:assert";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import { BorshCoder, BN } from "@coral-xyz/anchor";

const require = createRequire(import.meta.url);

export { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram };

export const GUARDIAN = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";
export const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
export const HAWKEYE = "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj";
export const FLIGHT = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";
export const LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
export const GLOBAL_CONFIGURATION = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";
export const PERP_ASSET_MAP = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";
export const GLOBAL_VAULT = "csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu";
export const GTI = "HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK";
export const ATB = "2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok";
export const SOL_PERP_MARKET = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";
export const SPLINE = "EVhkquLbfm5rDRXtZu9FoyDSXX5mYq2EYU6yD8zfKEqM";
export const COLLATERAL_MINT = "PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A";
// Production collateral-transfer permission account (cloned; ruling §C Task 12).
export const EXCHANGE_ROOT = "GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm";
// The guardian's own Flight builder authority (program constant,
// trip_close.rs BUILDER_AUTHORITY — the ONLY builder trip_close may pay).
export const BUILDER_AUTHORITY = "4aGbsgmMxptuj4tKZLReZjh1obsH4fGaayLYa93qa9aR";

export const DEFAULT_ROPE = Object.freeze({
  max_leverage: 5,
  max_slippage_bp: 500,
  daily_loss_limit_usd_cents: 50_000,
  markets_allowlist: [SOL_PERP_MARKET],
});

// Phoenix trader-account header offsets (phoenix-rise-accounts, repr(C)) —
// the seats the G-1/G-4 gates re-read from raw account bytes.
export const TRADER_AUTHORITY_OFFSET = 56;
export const TRADER_POSITION_AUTHORITY_OFFSET = 120;

export const ARTIFACT_NOTE =
  process.env.GATE_ARTIFACT_NOTE ||
  "guardian artifact: SBPFv3 build; v3-verify (2026-12-06) proved the exact suite ELF loads and executes on LiteSVM 1.6.3, and the 64-test suite re-ran 64/64 on that same v3 build — suite and fork run the same artifact";

export const rpcUrl = process.env.FORK_RPC_URL || "http://127.0.0.1:8899";
export const conn = new Connection(rpcUrl, "confirmed");

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pk(address) {
  return address instanceof PublicKey ? address : new PublicKey(address);
}

function pda(seeds, programId) {
  return PublicKey.findProgramAddressSync(seeds, pk(programId))[0];
}

export function policyPda(owner) {
  return pda([Buffer.from("policy"), pk(owner).toBytes()], GUARDIAN);
}

export function authorityPda(owner) {
  return pda([Buffer.from("authority"), pk(owner).toBytes()], GUARDIAN);
}

// Trader subaccount PDA: seeds ["trader", authority, pda_index, subaccount_index].
export function traderAccountPda(owner, traderPdaIndex = 0, subaccountIndex = 0) {
  return pda(
    [Buffer.from("trader"), pk(owner).toBytes(), Buffer.from([traderPdaIndex]), Buffer.from([subaccountIndex])],
    PHOENIX,
  );
}

export function flightSeeds(seeds) {
  return pda(seeds, FLIGHT);
}

export function flightGlobalState() {
  return flightSeeds([pk(PHOENIX).toBytes(), Buffer.from("global_state")]);
}

export function flightCollateralTransferAuthority() {
  return flightSeeds([Buffer.from("collateral_transfer_authority"), pk(PHOENIX).toBytes()]);
}

export function flightBuilderState(builderAuthority) {
  return flightSeeds([pk(PHOENIX).toBytes(), pk(builderAuthority).toBytes(), Buffer.from("builder_state")]);
}

export function flightPermissionPda(rootAuthority) {
  return pda(
    [Buffer.from("permission"), pk(rootAuthority).toBytes(), pk(flightCollateralTransferAuthority()).toBytes()],
    PHOENIX,
  );
}

// Phoenix permission PDA (the seat the trip_close Flight legs read).
export function phoenixPermissionPda(parent, user) {
  return pda([Buffer.from("permission"), pk(parent).toBytes(), pk(user).toBytes()], PHOENIX);
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const crypto = require("node:crypto");

export function anchorDisc(name) {
  return crypto.createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
}

function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
}

function u32le(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

// IDL is the wire truth for every guardian instruction/event encode.
const idl = JSON.parse(readFileSync(path.join(repoRoot, "program", "target", "idl", "guardian.json"), "utf8"));
const coder = new BorshCoder(idl);

export function encodeInstruction(name, args) {
  return Buffer.from(coder.instruction.encode(name, args));
}

// Order-ix builder shared by the G-6/G-7 gates (both gates' legs call this
// one function) — the `order` account group per the IDL (signer, policy,
// authority_pda, trader, market orderbook, perp asset map, log authority,
// global configuration, hawkeye, phoenix, gti, atb, spline). u64 args
// (notional_usd_cents) must be BNs: the borsh layout calls src.toArrayLike
// directly, so a plain number throws.
export const RISK_INCREASING_ARGS = {
  market: pk(SOL_PERP_MARKET),
  side: { Long: {} },
  notional_usd_cents: new BN(10_000), // $100.00 — deterministic fee threshold: two opens accrue ≈8–12c taker fees (measured 0.8–1.2c at $10, ×10), comfortably past the re-run's 1c daily-loss rope (at $10 the accrual was a coin flip). Compliant with the §3.1 defaults: caps are 10_000 bp (100%) of live equity, so $100 needs ≥$100 collateral (planned $300–500 admits it with headroom) and post-fill leverage $100/$300 ≈ 0.33× ≤ max_leverage 5
  risk_class: { RiskIncreasing: {} },
  kind: { Market: {} },
  limit_price_q64: null,
};

export function orderIx(signer, owner) {
  return new TransactionInstruction({
    programId: pk(GUARDIAN),
    keys: [
      { pubkey: pk(signer), isSigner: true, isWritable: false },
      { pubkey: pk(policyPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(authorityPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(traderAccountPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(SOL_PERP_MARKET), isSigner: false, isWritable: true },
      { pubkey: pk(PERP_ASSET_MAP), isSigner: false, isWritable: true },
      { pubkey: pk(LOG_AUTHORITY), isSigner: false, isWritable: false },
      { pubkey: pk(GLOBAL_CONFIGURATION), isSigner: false, isWritable: true },
      { pubkey: pk(HAWKEYE), isSigner: false, isWritable: false },
      { pubkey: pk(PHOENIX), isSigner: false, isWritable: false },
      { pubkey: pk(GTI), isSigner: false, isWritable: true },
      { pubkey: pk(ATB), isSigner: false, isWritable: true },
      { pubkey: pk(SPLINE), isSigner: false, isWritable: true },
    ],
    data: encodeInstruction("order", { o: RISK_INCREASING_ARGS }),
  });
}

// Decodes every guardian event carried in an RPC transaction's log messages.
export function guardianEvents(logMessages) {
  const events = [];
  for (const line of logMessages ?? []) {
    if (!line.startsWith("Program data: ")) continue;
    const event = coder.events.decode(line.slice("Program data: ".length));
    if (event) events.push(event);
  }
  return events;
}

export function decodeType(name, data) {
  return coder.types.decode(name, Buffer.from(data));
}

// Reads the policy account and decodes it through the IDL `Policy` type —
// the on-chain layout carries the 8-byte Anchor account discriminator, which
// coder.accounts.decode strips (types.decode on the full buffer misaligns
// every field; the suite's own readers use the accounts coder).
export async function loadPolicy(owner) {
  const info = await conn.getAccountInfo(pk(policyPda(owner)));
  if (!info) return null;
  return coder.accounts.decode("Policy", Buffer.from(info.data));
}

// Reads the two Phoenix seat fields straight out of raw trader-account bytes.
export async function traderSeats(traderAccount) {
  const info = await conn.getAccountInfo(pk(traderAccount));
  if (!info) throw new Error(`trader account ${traderAccount} not found on ${rpcUrl}`);
  const d = Buffer.from(info.data);
  return {
    authority: new PublicKey(d.subarray(TRADER_AUTHORITY_OFFSET, TRADER_AUTHORITY_OFFSET + 32)),
    positionAuthority: new PublicKey(d.subarray(TRADER_POSITION_AUTHORITY_OFFSET, TRADER_POSITION_AUTHORITY_OFFSET + 32)),
  };
}

export function loadKeypair(file) {
  if (!existsSync(file)) {
    throw new Error(
      `keypair missing: ${file} — restore it into the secret store (~/Documents/secret/belay/, program/DEPLOY.md step 1)`,
    );
  }
  return Keypair.fromSecretKey(new Uint8Array(JSON.parse(readFileSync(file, "utf8"))));
}

// Fresh gate wallet: fork-created keypair funded from the fork faucet.
export async function freshWallet(sol = 2) {
  const kp = Keypair.generate();
  let sig = null;
  for (let i = 0; i < 5; i++) {
    try {
      sig = await conn.requestAirdrop(kp.publicKey, Math.round(sol * 1e9));
      break;
    } catch (e) {
      if (i === 4) throw new Error(`faucet airdrop failed for the gate wallet: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  await conn.confirmTransaction(sig, "confirmed");
  return kp;
}

// agave pre-simulates sendTransaction, so an expected on-chain failure often
// throws AT SEND (SendTransactionError) rather than in confirm — normalize
// both shapes into {sig, logs, failed}.
async function sendRaw(signers, tx, label) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  let sig;
  let logs = [];
  let failed = false;
  try {
    sig = await conn.sendRawTransaction(tx.serialize());
    const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    failed = !!res.value.err;
  } catch (e) {
    failed = true;
    sig = typeof e.signature === "string" ? e.signature : null;
    if (typeof e.getLogs === "function") {
      try { logs = await e.getLogs(); } catch { logs = []; }
    }
    if (logs.length === 0) throw new Error(`${label} failed to send: ${e.message}`);
  }
  return { sig, logs: logs.length ? logs : await txLogs(sig), failed };
}

// Sends and confirms one transaction; returns {sig, slot, logs} or throws
// with the program logs attached (fail-closed — no silent half-state).
export async function sendAndConfirm(instructions, signers, label) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_200_000 }), ...instructions);
  const { sig, logs, failed } = await sendRaw(signers, tx, label);
  if (failed) throw new Error(`${label} failed on-chain:\n${logs.join("\n")}`);
  const slot = (await conn.getTransaction(sig, { commitment: "confirmed" }))?.slot ?? null;
  return { sig, slot, logs };
}

async function txLogs(sig) {
  const tx = await conn.getTransaction(sig, { commitment: "confirmed" });
  return tx?.meta?.logMessages ?? [];
}

// Like sendAndConfirm but tolerates an expected on-chain FAILURE and returns
// {sig, slot, logs, failed} — the §7 refusal-landing shape (a refusal is a
// SUCCESSFUL tx; this helper is for the misuse-abort arms, which must fail).
export async function sendExpectingOutcome(instructions, signers, label) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_200_000 }), ...instructions);
  const { sig, logs, failed } = await sendRaw(signers, tx, label);
  return { sig, slot: sig ? ((await conn.getTransaction(sig, { commitment: "confirmed" }))?.slot ?? null) : null, logs, failed };
}

// §C Task-14 oracle binding (rulings [UNVERIFIED] duty): the configured feed
// for SOL is `perp_asset_map[SOL].oracle_data[0]` — production geometry
// (provision.ts): 48-byte header, entry base 48, oracle_data @+624 (32-byte
// pubkey + divergence u8 + 7 pad). The order path (g2) and trip path (g7)
// pass the perp asset map AS the oracle_price_account, so asserting the map's
// entry feed against the operator oracle key proves oracle_price_account ==
// configured feed on both paths.
export const SOL_ORACLE_ENTRY_BASE = 48;
export const SOL_ORACLE_FEED_OFFSET = 624;

// Returns {field, feed} — `field` names the config slot, `feed` is the
// configured feed address; throws when the slot is unbound.
export async function oracleBinding() {
  const info = await conn.getAccountInfo(pk(PERP_ASSET_MAP));
  assert(info, `perp asset map ${PERP_ASSET_MAP} missing on ${rpcUrl}`);
  const d = Buffer.from(info.data);
  const feed = new PublicKey(d.subarray(SOL_ORACLE_ENTRY_BASE + SOL_ORACLE_FEED_OFFSET, SOL_ORACLE_ENTRY_BASE + SOL_ORACLE_FEED_OFFSET + 32));
  assert(!feed.equals(PublicKey.default), "perp_asset_map[SOL].oracle_data[0] unbound — no configured feed");
  return { field: "perp_asset_map[SOL].oracle_data[0]", feed: feed.toBase58() };
}

// Asserts the configured feed IS the operator oracle key (the key the fork
// re-creates its oracle surface from) and returns the binding for evidence.
export async function assertOracleBinding() {
  const binding = await oracleBinding();
  const oracleAddress = loadKeypair(
    process.env.ORACLE_PUSHER_KEYPAIR ||
      path.join(homedir(), "Documents", "secret", "belay", "belay-fork-oracle-authority.json"),
  ).publicKey.toBase58();
  assert(
    binding.feed === oracleAddress,
    `oracle binding mismatch: configured feed ${binding.feed} ≠ the operator oracle key ${oracleAddress}`,
  );
  return binding;
}

// Watch-item-aware trader registration for every gate: applies the
// ExchangeStateDisallowsAction fork-state constraint (see g1.ts) and either
// succeeds or fails with the exact constraint.
export async function registerTraderChecked(owner, payer) {
  const rec = await sendExpectingOutcome([registerTraderIx(pk(owner))], [payer ?? owner], "register_trader");
  if (rec.failed && venueErrorName(rec.logs) === "ExchangeStateDisallowsAction") {
    throw new Error(
      "WATCH ITEM BLOCKED: fresh register_trader is refused ExchangeStateDisallowsAction (custom 8193) — " +
        "program log `assert_with_side_effect failed: \"Global configuration must be active\"` " +
        "(eternal-lib loaders/mod.rs): the CLONED production GlobalConfiguration reads inactive on the fork " +
        "(its acknowledgedRestartSlot is a mainnet slot, 246464040; the fork's clock is near genesis), " +
        "so the trader-path loader refuses every fresh-trader instruction. " +
        "Fork-state decision for RECTOR/controller: patch acknowledgedRestartSlot at genesis (provision.ts, one field, mirroring the oracle-authority patch) — NOT a code fix.",
    );
  }
  if (rec.failed) throw new Error(`register_trader failed:\n${rec.logs.join("\n")}`);
  return rec;
}

// The venue's on-chain error names surface verbatim in the program logs
// ("ExchangeStateDisallowsAction: …"); map a failed receipt to that name so
// gate scripts can branch on the exact constraint.
export function venueErrorName(logs) {
  const match = logs.map((l) => l.match(/^Program log: ([A-Z][A-Za-z0-9]+): [A-Z]/)).find(Boolean);
  return match ? match[1] : null;
}

// Anchor's event coder decodes a borsh enum as {Variant: {...}} (or a plain
// number/index); normalize to the variant NAME for comparisons.
export function enumVariantName(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number") return null;
  return Object.keys(value ?? {})[0] ?? null;
}

// Builds the demo `create_policy_and_delegate` instruction (G-1 legs).
export function delegateIx(owner, rope = DEFAULT_ROPE) {
  const data = encodeInstruction("create_policy_and_delegate", {
    rope: {
      ...rope,
      daily_loss_limit_usd_cents: new BN(rope.daily_loss_limit_usd_cents),
      markets_allowlist: rope.markets_allowlist.map((k) => pk(k)),
    },
  });
  return new TransactionInstruction({
    programId: pk(GUARDIAN),
    keys: [
      { pubkey: pk(owner), isSigner: true, isWritable: true },
      { pubkey: pk(policyPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(authorityPda(owner)), isSigner: false, isWritable: false },
      { pubkey: pk(traderAccountPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(PHOENIX), isSigner: false, isWritable: false },
      { pubkey: pk(LOG_AUTHORITY), isSigner: false, isWritable: false },
      { pubkey: pk(GLOBAL_CONFIGURATION), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

// Builds `revoke_delegation` (G-4): ONE owner-signed transaction.
export function revokeIx(owner) {
  return new TransactionInstruction({
    programId: pk(GUARDIAN),
    keys: [
      { pubkey: pk(owner), isSigner: true, isWritable: true },
      { pubkey: pk(policyPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(authorityPda(owner)), isSigner: false, isWritable: false },
      { pubkey: pk(traderAccountPda(owner)), isSigner: false, isWritable: true },
      { pubkey: pk(PHOENIX), isSigner: false, isWritable: false },
      { pubkey: pk(LOG_AUTHORITY), isSigner: false, isWritable: false },
      { pubkey: pk(GLOBAL_CONFIGURATION), isSigner: false, isWritable: false },
    ],
    data: encodeInstruction("revoke_delegation", {}),
  });
}

// Builds the owner-only `rearm` instruction (G-7's owner-rearm leg):
// `killed|reduce_only → armed` (§3.6). Per the IDL the account group is
// exactly [owner (signer, writable), policy (writable)] with no args.
export function rearmIx(owner) {
  return new TransactionInstruction({
    programId: pk(GUARDIAN),
    keys: [
      { pubkey: pk(owner), isSigner: true, isWritable: true },
      { pubkey: pk(policyPda(owner)), isSigner: false, isWritable: true },
    ],
    data: encodeInstruction("rearm", {}),
  });
}

// Registers the owner's Phoenix trader account (fresh fork wallets, the
// watch-item probe). Permissionless: no permission account in the account
// group, so a cloned-GlobalConfiguration permission gate is the only way it
// could fail — measured, not assumed. Payload (RegisterTrader codec):
// maxPositions u32 | traderPreferenceBits u32 | traderPdaIndex u8 |
// subaccountIndex u8.
export function registerTraderIx(owner, maxPositions = 16) {
  const data = Buffer.concat([anchorDisc("register_trader"), u32le(maxPositions), u32le(0), Buffer.from([0, 0])]);
  return new TransactionInstruction({
    programId: pk(PHOENIX),
    keys: [
      { pubkey: pk(PHOENIX), isSigner: false, isWritable: false },
      { pubkey: pk(LOG_AUTHORITY), isSigner: false, isWritable: false },
      { pubkey: pk(GLOBAL_CONFIGURATION), isSigner: false, isWritable: false },
      { pubkey: pk(owner), isSigner: true, isWritable: true }, // payer
      { pubkey: pk(owner), isSigner: true, isWritable: false }, // trader
      { pubkey: pk(traderAccountPda(owner)), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

// --- evidence ----------------------------------------------------------------

const evidenceDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "evidence");

// Writes evidence/g<N>.json atomically: {gate, pass, signature?, slot?,
// measured?, artifact_note}. artifact_note ALWAYS attached — mandatory when
// the fork's artifact diverges from the suite's (GATE_ARTIFACT_NOTE), and
// kept as the v3-verify verdict otherwise.
export function writeEvidence(gate, fields) {
  const { mkdirSync, writeFileSync, renameSync } = require("node:fs");
  mkdirSync(evidenceDir, { recursive: true });
  const file = path.join(evidenceDir, `${gate.toLowerCase().replace("g-", "g")}.json`);
  const record = {
    gate,
    pass: !!fields.pass,
    ...(fields.signature ? { signature: fields.signature } : {}),
    ...(fields.slot !== undefined && fields.slot !== null ? { slot: fields.slot } : {}),
    ...(fields.measured ? { measured: fields.measured } : {}),
    artifact_note: ARTIFACT_NOTE,
    ...(fields.pending ? { pending: fields.pending } : {}),
  };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
  renameSync(tmp, file);
  return record;
}

// Every gate script ends with this: honest evidence even on failure, then a
// non-zero exit so the runner fails closed.
export async function runGate(gate, fn) {
  try {
    const result = await fn();
    const record = writeEvidence(gate, { ...result, pass: true });
    console.log(`${gate} PASS ${JSON.stringify(record)}`);
    process.exit(0);
  } catch (e) {
    const record = writeEvidence(gate, { pass: false, measured: `FAILED: ${String(e.message).split("\n")[0]}` });
    console.error(`${gate} FAIL ${JSON.stringify(record)}`);
    console.error(e.message);
    process.exit(1);
  }
}

// Fork preflight: the guardian program must be executable before any gate.
export async function preflight() {
  const info = await conn.getAccountInfo(pk(GUARDIAN));
  if (!info || !info.executable) {
    throw new Error(`guardian program not executable on ${rpcUrl} — run infra/fork/smoke.sh first`);
  }
}
