// Oracle pusher provisioning for the lab fork (Task 13, G-7 instrument).
//
// MEASURED (2026-12-05/06, live fork + mainnet): the fork's oracle surface is
// the Phoenix perp asset map; fresh prices + publish slots are written via
// updateOraclePricesWithOrdering (disc a4000efa3ac61918) signed by an oracle
// registered in the map's per-entry oracle_data and holding a
// PermissionAccount PDA(["permission", parent, signer]) whose PARENT must equal
// GlobalConfiguration.currentAuthorities.oracleAuthority — the program compares
// the permission account's authority against that config field (decoded with
// @ellipsis-labs/rise decodeGlobalConfiguration; AuthoritySet order: root@40,
// risk@72, market@104, oracle@136). Production's oracleAuthority is
// Ellipsis-held (8wTcJdg4…), so provisioning re-points it at the OPERATOR
// ORACLE KEY and parents the permission at the same operator key — every key
// in the chain is operator-held. The guardian rides in at genesis from its
// SBPFv3 build with the PINNED guardian keypair (~/Documents/secret/belay/
// belay-guardian-keypair.json) as upgrade authority, matching DEPLOY.md.
//
// The lab answer (rulings §C Task 12, parent-authorized): the fork re-creates
// its OWN oracle surface from operator-held keys; two accounts are patched
// in place (global configuration, perp asset map) among the ELEVEN genesis
// account overrides written OUTSIDE the repo (the count is unchanged: the
// riskAuthority fix patches a FIELD of the already-overridden global
// configuration, no new account file) —
// the keypair in the per-repo secret store (~/Documents/secret/belay/), the
// genesis account JSONs (permission, global configuration, perp asset map,
// 3× program + programdata pairs, guardian program + programdata) under
// ~/.local/share/belay-fork/accounts/. It touches the running fork only by
// READING its cloned accounts when FORK_MAINNET_RPC_URL is unset.
//
// Usage:  node --experimental-strip-types infra/fork/pyth-pusher/provision.ts
// Env:    ORACLE_PUSHER_KEYPAIR (keypair path; default secret-store path)
//         FORK_RISK_AUTHORITY_KEYPAIR (absolute path to the risk-authority
//         keypair, ~/Documents/secret/belay/risk-authority.json; required —
//         fail-closed if unset or missing)
//         FORK_MAINNET_RPC_URL  (clone source for the account bytes; else the
//         running fork at FORK_RPC_URL, default http://127.0.0.1:8899)
// Output: the genesis account files + the exact boot lines (README "Start").
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { Keypair, PublicKey } = require("@solana/web3.js");

const PHOENIX_PROGRAM_ID = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const PERP_ASSET_MAP = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";
const GLOBAL_CONFIGURATION = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";
// GlobalConfiguration.currentAuthorities.oracleAuthority byte offset — the
// field the updateOraclePrices check compares the permission account's
// authority against (decoded with @ellipsis-labs/rise decodeGlobalConfiguration;
// AuthoritySet order: root@40, risk@72, market@104, oracle@136). Production's
// value is Ellipsis-held (8wTcJdg4…), so provisioning re-points it at the
// operator oracle key and parents the permission there — every key in the
// chain is operator-held.
const CONFIG_ORACLE_AUTHORITY_OFFSET = 136;
// GlobalConfiguration.currentAuthorities.riskAuthority byte offset — the
// venue authority that gates collateral deposits (a fresh owner trader is
// seeded flags 0x6, lacking CAN_DEPOSIT). Production's value is Ellipsis-held
// (8wTcJdg4…), a PRODUCTION key the fork cannot hold, so provisioning
// re-points it at the secret-store risk-authority keypair (below).
const CONFIG_RISK_AUTHORITY_OFFSET = 72;
// Lab stand-in for the production riskAuthority: the RISK-AUTHORITY keypair
// held in the per-repo secret store (~/Documents/secret/belay/
// risk-authority.json; pubkey EWkau9nraAR3PeXKXv1s9on3acg1h1rAadTvpWoU3HnH).
// Provisioning loads it via FORK_RISK_AUTHORITY_KEYPAIR (absolute path) —
// same key-source pattern as the oracle-authority keypair, fail-closed if
// unset or missing. NEVER a hardcoded or freshly generated key here: the
// persisted file is what makes the authority reproducible across rebuilds.
const PRODUCTION_RISK_AUTHORITY = "8wTcJdg4Xw3wnvmBu7Sokn3c2UnnHUhuB5g9sfeCMidR";
// Cloned exchange root authority (Task 12 clone list; Probe-0 CONFIRMED).
const EXCHANGE_ROOT = "GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm";
// The three cloned programs must ride in as genesis account overrides too:
// agave 3.1.10's genesis loaders (--clone-upgradeable-program AND
// --upgradeable-program) write programdata with deployment slot 0 and every
// invocation then fails `Program is not deployed` — measured 2026-12-05 on
// this fork (mainnet programdata carries the real deployment slot; the
// byte-faithful override keeps it). The guardian deploys post-boot via the
// CLI, whose deploy path writes a live slot.
const PROGRAMS = [
  "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih", // Phoenix Eternal
  "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj", // Hawkeye
  "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W", // Flight
];
const BPF_LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
// PermissionAccount layout (phoenix-rise-accounts 0.17, repr(C), 168 B):
// discriminant u64 | authority [8..40) | user [40..72) | bump @72 |
// permission u64 [80..88) | expires i64 [88..96) | num_signer_actions i64 [96..104).
const PERMISSION_DISCRIMINANT = Buffer.from("b4ac6dd781a56126", "hex");
const PERMISSION_BITS_ORACLE = 1n; // production oracle permission bits, measured
const PERMISSION_ACTIONS_UNLIMITED = -1n;
const PERMISSION_LAMPORTS = 2060160n; // rent-exempt 168 B, measured on the fork

// Production geometry of the perp asset map (measured): 48-byte header +
// 1024 fixed 1584-byte entries; SOL is entry 0 on the production map.
const SOL_ENTRY = 48;
// Within an entry (SequenceNumber = 16 B, MarkPrice = 872 B, offsets measured
// against live bytes on the fork): mark price TicksAtSlot @+32,
// last_exchange_spot_price [TicksAtSlot;5] @+48, last_exchange_perp_price @+184,
// oracle_data [5 × (pubkey 32 + divergence u8 + pad 7)] @+624,
// oracle_last_updated_timestamps [u64;5] @+864, min_oracle_responses @+826.
const OFF_SPOT = 48;
const OFF_PERP = 184;
const OFF_ORACLE_DATA = 624;
const OFF_ORACLE_TS = 864;
const MAX_ORACLES = 5;

const keypairPath =
  process.env.ORACLE_PUSHER_KEYPAIR ||
  path.join(homedir(), "Documents", "secret", "belay", "belay-fork-oracle-authority.json");
const outDir = path.join(homedir(), ".local", "share", "belay-fork", "accounts");

const rpc = (method, params) =>
  fetch(process.env.FORK_MAINNET_RPC_URL || process.env.FORK_RPC_URL || "http://127.0.0.1:8899", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }).then((r) => r.json());

async function fetchMap() {
  const j = await rpc("getAccountInfo", [PERP_ASSET_MAP, { encoding: "base64" }]);
  if (!j.result?.value) throw new Error(`perp asset map not found on ${j.result ? "rpc" : "rpc (no value)"}`);
  return {
    data: Buffer.from(j.result.value.data[0], "base64"),
    lamports: BigInt(j.result.value.lamports),
  };
}

function loadOrCreateOracleKeypair() {
  if (existsSync(keypairPath)) {
    return Keypair.fromSecretKey(new Uint8Array(JSON.parse(require("node:fs").readFileSync(keypairPath, "utf8"))));
  }
  const kp = Keypair.generate();
  mkdirSync(path.dirname(keypairPath), { recursive: true });
  // solana-keygen format (64-byte secret array), owner-readable only.
  writeFileSync(keypairPath, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  console.log(`generated oracle authority keypair: ${keypairPath}`);
  return kp;
}

function writeAccountJson(file, address, data, lamports, { executable = false, owner = PHOENIX_PROGRAM_ID } = {}) {
  // The CLI dump schema carries rentEpoch = u64::MAX, which JSON.stringify
  // cannot express natively (BigInt throws; Number loses precision) — splice
  // the exact integer literal into the serialized form.
  const json = {
    pubkey: address,
    account: {
      lamports: Number(lamports),
      data: [data.toString("base64"), "base64"],
      owner,
      executable,
      rentEpoch: "u64max",
      space: data.length,
    },
  };
  writeFileSync(
    file,
    JSON.stringify(json, null, 2).replace('"rentEpoch": "u64max"', '"rentEpoch": 18446744073709551615'),
  );
}

const oracle = loadOrCreateOracleKeypair();
const oracleAddress = new PublicKey(oracle.publicKey.toBytes());
// The permission parent IS the config's oracleAuthority (patched below to the
// operator key), so the PDA derives from the operator key on both sides.
const [permissionPda, bump] = PublicKey.findProgramAddressSync(
  [Buffer.from("permission"), oracleAddress.toBytes(), oracleAddress.toBytes()],
  new PublicKey(PHOENIX_PROGRAM_ID),
);

const permission = Buffer.alloc(168);
PERMISSION_DISCRIMINANT.copy(permission, 0);
permission.set(oracleAddress.toBytes(), 8); // authority = oracleAuthority
permission.set(oracleAddress.toBytes(), 40); // user = the signing oracle
permission[72] = bump;
permission.writeBigUInt64LE(PERMISSION_BITS_ORACLE, 80);
permission.writeBigInt64LE(0n, 88); // never expires
permission.writeBigInt64LE(PERMISSION_ACTIONS_UNLIMITED, 96);

const { data: map, lamports } = await fetchMap();
if (map.length !== 1622064) throw new Error(`unexpected map size ${map.length}`);
if (map.readUInt8(SOL_ENTRY + 826) !== 1) throw new Error("SOL min_oracle_responses is not 1 — revisit the patch plan");

// Global configuration: re-point currentAuthorities.oracleAuthority at the
// operator oracle key (the updateOraclePrices check compares the permission
// account's authority against this field).
const cfg = await (async () => {
  const j = await rpc("getAccountInfo", [GLOBAL_CONFIGURATION, { encoding: "base64" }]);
  if (!j.result?.value) throw new Error("global configuration not found on the source rpc");
  return { data: Buffer.from(j.result.value.data[0], "base64"), lamports: BigInt(j.result.value.lamports) };
})();
if (cfg.data.length !== 2560) throw new Error(`unexpected global configuration size ${cfg.data.length}`);
cfg.data.set(oracleAddress.toBytes(), CONFIG_ORACLE_AUTHORITY_OFFSET);

// Controller ruling (2026-12-06, funding research): LAB-FORK GENESIS FIDELITY —
// the cloned config's riskAuthority is a PRODUCTION Ellipsis key (8wTcJdg4…)
// the fork cannot hold; the venue gates collateral deposits on it (the staged
// owner trader sits at flags 0x6, no CAN_DEPOSIT). Re-point it at the
// secret-store RISK-AUTHORITY keypair (FORK_RISK_AUTHORITY_KEYPAIR, loaded
// below). Asserted by value at the decoder-named offset — NOT a uniqueness
// scan, the production key also sits at marketAuthority @104 in the real
// clone (measured 2026-12-06); idempotent on re-runs against an
// already-patched config.
{
  const keypairPath = process.env.FORK_RISK_AUTHORITY_KEYPAIR;
  if (!keypairPath) {
    throw new Error("FORK_RISK_AUTHORITY_KEYPAIR unset — export the absolute path to the risk-authority keypair (~/Documents/secret/belay/risk-authority.json)");
  }
  if (!existsSync(keypairPath)) {
    throw new Error(`risk-authority keypair missing: ${keypairPath} — restore it from the secret store`);
  }
  const standIn = new PublicKey(
    Keypair.fromSecretKey(new Uint8Array(JSON.parse(readFileSync(keypairPath, "utf8")))).publicKey.toBytes(),
  );
  const current = new PublicKey(cfg.data.subarray(CONFIG_RISK_AUTHORITY_OFFSET, CONFIG_RISK_AUTHORITY_OFFSET + 32));
  if (current.toBase58() !== standIn.toBase58()) {
    // Assert by VALUE AT THE OFFSET, not by uniqueness scan: the production
    // riskAuthority bytes appear TWICE in the cloned config (riskAuthority
    // @72 AND marketAuthority @104 — measured on the real cloned account,
    // 2026-12-06), so a scan throws fail-closed. The offset is decoder-named
    // (AuthoritySet order: root@40, risk@72, market@104, oracle@136).
    if (current.toBase58() !== PRODUCTION_RISK_AUTHORITY) {
      throw new Error(`riskAuthority ${current.toBase58()} @${CONFIG_RISK_AUTHORITY_OFFSET}: neither production (${PRODUCTION_RISK_AUTHORITY}) nor the stand-in — revisit the patch`);
    }
    cfg.data.set(standIn.toBytes(), CONFIG_RISK_AUTHORITY_OFFSET);
    console.log(`riskAuthority ${PRODUCTION_RISK_AUTHORITY} → ${standIn.toBase58()} @${CONFIG_RISK_AUTHORITY_OFFSET} (lab-fork genesis fidelity, controller ruling; ${keypairPath})`);
  }
}

// Controller ruling (2026-12-06, ledger): LAB-FORK GENESIS FIDELITY —
// test-validator cannot reproduce mainnet restart history, so the cloned
// config's acknowledgedRestartSlot points at a restart the fork never had;
// the on-chain active-exchange loader ("Global configuration must be
// active") then refuses every fresh-trader instruction. Zero it to match the
// fork's LastRestartSlot sysvar (measured 0). Located by value with a
// uniqueness assertion — the layout offset is not worth hand-math.
{
  const rise = require("@ellipsis-labs/rise");
  const ackSlot = rise.decodeGlobalConfiguration(cfg.data).acknowledgedRestartSlot;
  if (ackSlot !== 0n) {
    const needle = Buffer.alloc(8);
    needle.writeBigUInt64LE(ackSlot, 0);
    const hits = [];
    for (let o = 0; o + 8 <= cfg.data.length; o += 8) {
      if (cfg.data.subarray(o, o + 8).equals(needle)) hits.push(o);
    }
    if (hits.length !== 1) {
      throw new Error(`acknowledgedRestartSlot ${ackSlot}: expected exactly one u64-aligned occurrence, found ${hits.length} — revisit the patch`);
    }
    cfg.data.writeBigUInt64LE(0n, hits[0]);
    console.log(`acknowledgedRestartSlot ${ackSlot} → 0 @${hits[0]} (lab-fork genesis fidelity, controller ruling)`);
  }
}

const nowMs = BigInt(Date.now());
map.set(oracleAddress.toBytes(), SOL_ENTRY + OFF_ORACLE_DATA); // oracle slot 0 = ours
map.fill(0, SOL_ENTRY + OFF_ORACLE_DATA + 40, SOL_ENTRY + OFF_ORACLE_DATA + 40 * MAX_ORACLES); // dead slots out
map.fill(0, SOL_ENTRY + OFF_PERP, SOL_ENTRY + OFF_PERP + 16 * MAX_ORACLES); // perp slots reset
map.fill(0, SOL_ENTRY + OFF_SPOT, SOL_ENTRY + OFF_SPOT + 16 * MAX_ORACLES); // spot slots reset
map.writeBigUInt64LE(nowMs, SOL_ENTRY + OFF_ORACLE_TS); // ts[0] = now, so the first update's walk stays cheap
for (let i = 1; i < MAX_ORACLES; i++) map.writeBigUInt64LE(0n, SOL_ENTRY + OFF_ORACLE_TS + i * 8);

mkdirSync(outDir, { recursive: true });
const permissionFile = path.join(outDir, "oracle-permission.json");
const mapFile = path.join(outDir, "perp-asset-map.json");
const configFile = path.join(outDir, "global-configuration.json");
writeAccountJson(permissionFile, permissionPda.toBase58(), permission, PERMISSION_LAMPORTS);
writeAccountJson(mapFile, PERP_ASSET_MAP, map, lamports);
writeAccountJson(configFile, GLOBAL_CONFIGURATION, cfg.data, cfg.lamports);

// Program + programdata account overrides (byte-faithful from mainnet).
const programFiles = [];
for (const program of PROGRAMS) {
  const prog = await rpc("getAccountInfo", [program, { encoding: "base64" }]);
  if (!prog.result?.value) throw new Error(`program ${program} not found on the source rpc`);
  const progData = Buffer.from(prog.result.value.data[0], "base64");
  const programdataAddress = new PublicKey(progData.subarray(4, 36)).toBase58();
  const pd = await rpc("getAccountInfo", [programdataAddress, { encoding: "base64" }]);
  if (!pd.result?.value) throw new Error(`programdata ${programdataAddress} not found on the source rpc`);
  const pdData = Buffer.from(pd.result.value.data[0], "base64");
  // The loader reads the programdata deployment slot: 0 means "not deployed"
  // and a slot above the fork's clock means "not yet deployed" (the mainnet
  // slot is astronomically ahead of a fresh fork) — measured live 2026-12-05.
  // Rewind it to the fork's first slot; every other byte stays mainnet-faithful.
  pdData.writeBigUInt64LE(1n, 4);
  const programFile = path.join(outDir, `program-${program}.json`);
  const programdataFile = path.join(outDir, `programdata-${program}.json`);
  writeAccountJson(programFile, program, progData, BigInt(prog.result.value.lamports), {
    executable: prog.result.value.executable === true,
    owner: BPF_LOADER,
  });
  writeAccountJson(programdataFile, programdataAddress, pdData, BigInt(pd.result.value.lamports), {
    owner: BPF_LOADER,
  });
  programFiles.push([program, programFile, programdataAddress, programdataFile]);
}

console.log(`oracle authority : ${oracleAddress.toBase58()} (${keypairPath})`);
console.log(`permission PDA   : ${permissionPda.toBase58()} (bump ${bump}, parent = config oracleAuthority = ${oracleAddress.toBase58()})`);
console.log(`genesis accounts : ${permissionFile}`);
console.log(`                   ${configFile} (oracleAuthority patched to the operator key)`);
console.log(`                   ${mapFile}`);
for (const [program, programFile, programdataAddress, programdataFile] of programFiles) {
  console.log(`                   ${programFile}`);
  console.log(`                   ${programdataFile} (programdata of ${program})`);
}

// The guardian: genesis-injected the same way, from its SBPFv3 build (the 4.4.2
// toolchain `--arch v3` output — v0 ELFs are not deployable/executable on
// agave 4.x). Injecting skips the deploy-time ELF validation that rejects v3
// while SIMD-0189 is inactive (mainnet parity); execution of v3-flagged
// programs is proven on this fork (the production Phoenix programs run).
const repoRootForProvision = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardianProgram = new PublicKey("3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu");
const guardianSo = path.join(repoRootForProvision(), "program", "target", "deploy", "guardian.so");
if (!existsSync(guardianSo)) throw new Error(`guardian build missing: ${guardianSo} (build with the 4.4.2 toolchain: cargo-build-sbf --arch v3)`);
const guardianElf = readFileSync(guardianSo);
if (guardianElf.readUInt32LE(48) !== 3) {
  throw new Error("guardian.so is not an SBPFv3 build — rebuild: cargo-build-sbf --arch v3 (4.4.2 toolchain)");
}
const [guardianProgramdataAddress] = PublicKey.findProgramAddressSync(
  [Buffer.from("belay-guardian-programdata"), guardianProgram.toBytes()],
  guardianProgram,
);
// Upgrade authority = the PINNED guardian keypair (program id 3MndzZr… itself,
// held at ~/Documents/secret/belay/belay-guardian-keypair.json via symlink) —
// matching program/DEPLOY.md's authority doctrine, not the oracle key.
const guardianKeypairPath =
  process.env.HOME + "/Documents/secret/belay/belay-guardian-keypair.json";
if (!existsSync(guardianKeypairPath)) {
  throw new Error(
    `pinned guardian keypair missing: ${guardianKeypairPath} — restore the pinned keypair (program/DEPLOY.md step 1)`,
  );
}
const guardianAuthority = new PublicKey(
  Keypair.fromSecretKey(
    new Uint8Array(JSON.parse(readFileSync(guardianKeypairPath, "utf8"))),
  ).publicKey.toBytes(),
);
if (guardianAuthority.toBase58() !== guardianProgram.toBase58()) {
  throw new Error(
    `pinned guardian keypair does not match the program id (${guardianAuthority.toBase58()} ≠ ${guardianProgram.toBase58()}) — restore the pinned keypair (program/DEPLOY.md step 1)`,
  );
}
const guardianProgramdataBytes = Buffer.alloc(45 + guardianElf.length);
guardianProgramdataBytes.writeUInt32LE(3, 0); // UpgradeableLoaderState::ProgramData
guardianProgramdataBytes.writeBigUInt64LE(1n, 4); // deployed at fork slot 1
guardianProgramdataBytes[12] = 1; // upgrade authority present
guardianProgramdataBytes.set(guardianAuthority.toBytes(), 13); // pinned upgrade authority
guardianProgramdataBytes.set(guardianElf, 45);
const guardianProgramAccount = Buffer.alloc(36);
guardianProgramAccount.writeUInt32LE(2, 0); // UpgradeableLoaderState::Program
guardianProgramAccount.set(guardianProgramdataAddress.toBytes(), 4);
const guardianProgramFile = path.join(outDir, "program-3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu.json");
const guardianProgramdataFile = path.join(outDir, "programdata-3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu.json");
const rent = (len) => BigInt((128 + len) * 6960);
writeAccountJson(guardianProgramFile, guardianProgram.toBase58(), guardianProgramAccount, rent(guardianProgramAccount.length), {
  executable: true,
  owner: BPF_LOADER,
});
writeAccountJson(guardianProgramdataFile, guardianProgramdataAddress.toBase58(), guardianProgramdataBytes, rent(guardianProgramdataBytes.length), {
  owner: BPF_LOADER,
});
console.log(`boot (fresh ledger required; clone list must EXCLUDE the map and the three programs):`);
console.log(`  --account ${permissionPda.toBase58()} ${permissionFile} \\`);
console.log(`  --account ${PERP_ASSET_MAP} ${mapFile} \\`);
for (const [program, programFile, programdataAddress, programdataFile] of programFiles) {
  console.log(`  --account ${program} ${programFile} \\`);
  console.log(`  --account ${programdataAddress} ${programdataFile} \\`);
}
console.log(`  --account ${guardianProgram.toBase58()} ${guardianProgramFile} \\`);
console.log(`  --account ${guardianProgramdataAddress.toBase58()} ${guardianProgramdataFile} \\`);
