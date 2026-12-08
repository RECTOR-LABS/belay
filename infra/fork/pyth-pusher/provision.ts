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
// in place (global configuration, perp asset map) among the genesis account
// overrides written OUTSIDE the repo (the riskAuthority fix patches a FIELD
// of the already-overridden global configuration, no new account file —
// ELEVEN files; leg-5 2026-12-07 adds the TWELFTH: the spline-collection
// 8→1 maker genesis replacement, below) —
// the keypair in the per-repo secret store (~/Documents/secret/belay/), the
// genesis account JSONs (permission, global configuration, perp asset map,
// spline collection, 3× program + programdata pairs, guardian program +
// programdata) under ~/.local/share/belay-fork/accounts/. It touches the running fork only by
// READING its cloned accounts when FORK_MAINNET_RPC_URL is unset.
//
// Usage:  node --experimental-strip-types infra/fork/pyth-pusher/provision.ts
// Env:    ORACLE_PUSHER_KEYPAIR (keypair path; default secret-store path)
//         FORK_RISK_AUTHORITY_KEYPAIR (absolute path to the risk-authority
//         keypair, ~/Documents/secret/belay/risk-authority.json; required —
//         fail-closed if unset or missing)
//         FORK_MAKER_KEYPAIR (absolute path to the maker wallet keypair;
//         default ~/.local/share/belay-fork/timed/maker.json — the leg-5
//         spline override derives the trader PDA from it; fail-closed)
//         FORK_ACCOUNTS_DIR (output dir override for throwaway/verification
//         runs; default ~/.local/share/belay-fork/accounts — the dir the
//         boot's --account-dir loads)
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

// --- leg-5 spline-collection genesis override (controller ruling, 2026-12-07) ---
// The cloned production collection (EVhkquLb…) carries 8 stale production
// splines (leg-4: orders near the aligned mark are accepted-but-unmatchable;
// RegisterSpline is venue-admin-gated), so provisioning replaces slot 0 with
// ONE maker-owned spline whose regions cover the aligned mark's liquidity
// band and DEACTIVATES the 7 stale production splines. Address + layout:
const SPLINE_COLLECTION = "EVhkquLbfm5rDRXtZu9FoyDSXX5mYq2EYU6yD8zfKEqM";
const SOL_PERP_MARKET = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";
const MAKER_WALLET = "84u9hgR4hhhtka8pHePftx6oRyEUG9YDa3n4eL447mFS";
// SplineCollection layout — node_modules/@ellipsis-labs/rise
// src/accounts/SplineCollection/codec.ts + src/accounts/internal.ts
// get[Spline|TickRegion]Decoder; kit borsh, fields back-to-back (no repr(C)
// padding). Proven per-run by the decode cross-check AND the encode∘decode
// round-trip below; measured 2026-12-07 by timed/leg5-fetch-original.ts
// (10800 B = 112 + 8 × 1336, reserved gap + all padding zero).
const SC_NUM_SPLINES = 72; // u32
const SC_NUM_ACTIVE = 76; // u32
const SC_HEADER_LEN = 112; // disc 8 | market 32 | symbol 16 | seq 16 | 4+4 | reserved 32 [80..112)
const SC_SPLINE_LEN = 1336;
// Within one spline: trader @0 | isActive @32 | pad 7 | midPrice @40 |
// sequenceNumber @48 (u64×2) | userUpdateSlot @64 | bidOffset @72 |
// askOffset @80 | bidFilledAmount @88 | askFilledAmount @96 |
// bidNumRegions @104 | askNumRegions @112 | bidRegions[10] @120 |
// askRegions[10] @600 (48 B each) | userPriceSeq @1080 | userParamSeq @1088 |
// flags @1096 | leverageDecreaseInBps @1100 | maxPositionSizeLong @1104 |
// maxPositionSizeShort @1108 | bidBaseWidth @1112 | askBaseWidth @1120 |
// pad 208 [1128..1336).
const SP_MID_PRICE = 40;
const SP_BID_NUM_REGIONS = 104;
const SP_BID_REGIONS = 120;
const SP_ASK_REGIONS = 600;
// TickRegion: startOffset u64 | endOffset u64 | density u32 |
// topLevelHiddenTakeSize u32 | totalSize u64 | filledSize u32 |
// hiddenFilledSize u32 | lifespan u64.
const REGION_LEN = 48;
// Aligned mark + scale (grounded 2026-12-07, leg-5): ONE venue-tick scale
// everywhere — cloned book 6328/6104, production spline mid 6126–6165,
// mk-maker ladder = mapTicks ± 5/8 — all price×100 ($62.18 ↔ 6218). The
// pusher writes ×100 expo-4 inputs (PUSHER_PERP_TICKS=621800 = $62.18) and
// the venue NORMALIZES them on write: leg-4's config B (550500/500000)
// landed in the map's last-exchange fields as 5505/5000 (decoded live). So
// the brief's PUSHER_PERP_TICKS=621800 IS the correct boot value and puts
// the mark at ≈6218 in this scale.
const ALIGNED_MARK_TICKS = 6218n;
// Region coverage (course correction, controller 2026-12-07: the original
// [6328..6600]/[5900..6216] figures were cloned-book reachability, NOT ladder
// coverage). The ladder (mk-maker.ts: asks mark+5/+8, bids mark−5/−8) must
// stay matchable for ANY mark in the drift envelope [5300..6592] (pusher
// anchors 6218 at the boot, live SOL drifts down −4.6%/h, window to ~01:10Z):
// bid-side span [4000..6216], ask-side span [6220..8000] — widths 2218/1782,
// production-legal (cloned spans 6004/13672 wide). At the anchor these are
// exactly [4000..6216]/[6220..8000]; if the maker later refreshes the spline
// mid to the drifted mark (maker-signed UpdateSplinePrice — possible
// post-genesis, the maker owns the slot), the spans TRACK the mark and still
// cover the ladder everywhere in the envelope.
const BID_COVER = [4000n, 6216n];
const ASK_COVER = [6220n, 8000n];
// Offset↔price mapping (grounded, see report): region offsets are RELATIVE TO
// THE SPLINE'S OWN STORED midPrice — ask price = mid + offset, bid price =
// mid − offset, regions stored near-edge first (offsets ascending —
// production splines[0]: mid 6126 with offsets {1..2}…{95..145} bracketing
// the mid; absolute reading would price regions at $0.01–1.45, nonsense).
// The SDK ix surface agrees: UpdateSplinePrice {newMidPrice, refreshRegions}
// re-centers regions around the new mid. The guardian never parses regions
// (program/programs/guardian/src/instructions/order.rs — CPI passthrough
// only), so span validation is the venue's alone.
const DRIFT_LOW = 5450n; // envelope-low mark the ladder asserts cover (brief Verification 2)
const DRIFT_HIGH = 6592n; // envelope-high mark the ladder asserts cover
const LADDER_DELTAS = [-8n, -5n, 5n, 8n]; // mk-maker.ts:136-139 (bids −8/−5, asks +5/+8)

const keypairPath =
  process.env.ORACLE_PUSHER_KEYPAIR ||
  path.join(homedir(), "Documents", "secret", "belay", "belay-fork-oracle-authority.json");
// FORK_ACCOUNTS_DIR redirects the output for throwaway/verification runs
// (leg-5 verification boots a throwaway validator against a redirected copy;
// the default dir is the one the boot's --account-dir loads).
const outDir = process.env.FORK_ACCOUNTS_DIR ||
  path.join(homedir(), ".local", "share", "belay-fork", "accounts");
const splineFile = path.join(outDir, "spline-collection.json");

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

// Hand-encoder for SplineCollection — the SDK ships a decoder only (no
// encoder in src/accounts/SplineCollection), so re-encoding is byte-level
// hand work against the layout above. Writes EVERY field from the decoded
// shape plus the sha2 account discriminant ("account:spline_collection");
// the decoder-stripped reserved gap [80..112) and both padding fields are
// written zero — the round-trip assertion fails closed if a clone source
// ever carries non-zero bytes there (measured all-zero on the production
// account, leg5-fetch-original 2026-12-07). physicalSlots > numSplines
// zero-pads trailing slots so the account keeps its genesis footprint — the
// patched override stays 10800 B (8 physical slots, 1 live) because every
// venue account is fixed-size-with-reserved-space (permission 168 B, map
// 1024×1584, this account's 32-B gap + 208-B pad/spline) and the SDK has no
// realloc path for the collection; a shrunk 1448-B account risks failing
// program-side deserialization in EVERY order/cancel CPI.
function encodeSplineCollection(sc, physicalSlots = sc.numSplines) {
  const out = Buffer.alloc(SC_HEADER_LEN + physicalSlots * SC_SPLINE_LEN);
  out.set(createHash("sha256").update("account:spline_collection").digest().subarray(0, 8), 0);
  out.set(new PublicKey(sc.market).toBytes(), 8);
  const symbol = Buffer.from(sc.assetSymbol, "ascii");
  if (symbol.length > 16) throw new Error(`asset symbol "${sc.assetSymbol}" exceeds 16 bytes`);
  out.set(symbol, 40);
  out.writeBigUInt64LE(sc.sequenceNumber.sequenceNumber, 56);
  out.writeBigUInt64LE(sc.sequenceNumber.lastUpdateSlot, 64);
  out.writeUInt32LE(sc.numSplines, SC_NUM_SPLINES);
  out.writeUInt32LE(sc.numActive, SC_NUM_ACTIVE);
  sc.splines.forEach((sp, i) => {
    const b = SC_HEADER_LEN + i * SC_SPLINE_LEN;
    out.set(new PublicKey(sp.trader).toBytes(), b);
    out[b + 32] = sp.isActive ? 1 : 0;
    out.writeBigUInt64LE(sp.midPrice, b + SP_MID_PRICE);
    out.writeBigUInt64LE(sp.sequenceNumber.sequenceNumber, b + 48);
    out.writeBigUInt64LE(sp.sequenceNumber.lastUpdateSlot, b + 56);
    out.writeBigUInt64LE(sp.userUpdateSlot, b + 64);
    out.writeBigUInt64LE(sp.bidOffset, b + 72);
    out.writeBigUInt64LE(sp.askOffset, b + 80);
    out.writeBigUInt64LE(sp.bidFilledAmount, b + 88);
    out.writeBigUInt64LE(sp.askFilledAmount, b + 96);
    out.writeBigUInt64LE(sp.bidNumRegions, b + SP_BID_NUM_REGIONS);
    out.writeBigUInt64LE(sp.askNumRegions, b + 112);
    const writeRegions = (regions, at) => {
      regions.forEach((r, j) => {
        const o = b + at + j * REGION_LEN;
        out.writeBigUInt64LE(r.startOffset, o);
        out.writeBigUInt64LE(r.endOffset, o + 8);
        out.writeUInt32LE(Number(r.density), o + 16);
        out.writeUInt32LE(Number(r.topLevelHiddenTakeSize), o + 20);
        out.writeBigUInt64LE(r.totalSize, o + 24);
        out.writeUInt32LE(Number(r.filledSize), o + 32);
        out.writeUInt32LE(Number(r.hiddenFilledSize), o + 36);
        out.writeBigUInt64LE(r.lifespan, o + 40);
      });
    };
    writeRegions(sp.bidRegions, SP_BID_REGIONS);
    writeRegions(sp.askRegions, SP_ASK_REGIONS);
    out.writeBigUInt64LE(sp.userPriceSequenceNumber, b + 1080);
    out.writeBigUInt64LE(sp.userParameterSequenceNumber, b + 1088);
    out.writeUInt32LE(sp.flags, b + 1096);
    out.writeUInt32LE(Number(sp.leverageDecreaseInBps), b + 1100);
    out.writeUInt32LE(Number(sp.maxPositionSizeLong), b + 1104);
    out.writeUInt32LE(Number(sp.maxPositionSizeShort), b + 1108);
    out.writeBigUInt64LE(sp.bidBaseWidth, b + 1112);
    out.writeBigUInt64LE(sp.askBaseWidth, b + 1120);
  });
  return out;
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

// Controller ruling (2026-12-07, leg-4 ledger → leg-5 brief, as corrected by
// the controller's course correction the same day): LAB-FORK GENESIS
// FIDELITY — the cloned production spline collection carries 8 production
// splines whose region ladders are stale against any mark the fork can align
// at (leg-4 walls 5-6: orders near the mark accepted-but-unmatchable;
// RegisterSpline venue-admin-gated and unobtainable on the fork), so
// provisioning replaces slot 0 with the ONE maker-owned spline and
// DEACTIVATES the 7 stale production splines (isActive=false): trader =
// the maker wallet's trader PDA (traderAccountPda(maker, 0, 0)), regions
// re-scaled to cover the maker ladder across the drift envelope (bid span
// [4000..6216] → offsets [2..2218] below mid; ask span [6220..8000] →
// offsets [2..1782] above mid, at the 6218 anchor). Shape is venue-proven —
// see the probe-matrix comment at the patch below; the account keeps its
// full 8-slot production footprint (10800 B). Fail-closed before any patch:
// a decode-vs-offset cross-check at every byte the patch touches, then an
// encode(decode(source)) round-trip that must reproduce the source exactly.
// Deterministic/idempotent: derived from the clone-source bytes (never fork
// state); re-deriving from an already-patched source reproduces the same
// bytes (the maker spline IS splines[0] with the same params and spans).
{
  const rise = require("@ellipsis-labs/rise");
  const splineSrc = await (async () => {
    const j = await rpc("getAccountInfo", [SPLINE_COLLECTION, { encoding: "base64" }]);
    if (!j.result?.value) throw new Error("spline collection not found on the source rpc");
    if (j.result.value.owner !== PHOENIX_PROGRAM_ID) {
      throw new Error(`unexpected spline collection owner ${j.result.value.owner}`);
    }
    return { data: Buffer.from(j.result.value.data[0], "base64"), lamports: BigInt(j.result.value.lamports) };
  })();
  // The account is ALWAYS the 8-slot production footprint (the clone and the
  // patched override alike): numSplines is the live-slot count, not the
  // physical size. Run B reads the patched account (numSplines=1, 10800 B).
  if (splineSrc.data.length !== SC_HEADER_LEN + 8 * SC_SPLINE_LEN) {
    throw new Error(`unexpected spline collection size ${splineSrc.data.length} ≠ the ${SC_HEADER_LEN + 8 * SC_SPLINE_LEN} B 8-slot footprint`);
  }
  const physicalSlots = (splineSrc.data.length - SC_HEADER_LEN) / SC_SPLINE_LEN;
  const sc = rise.decodeSplineCollection(splineSrc.data);
  if (String(sc.market) !== SOL_PERP_MARKET) throw new Error(`spline collection market ${sc.market} ≠ ${SOL_PERP_MARKET}`);
  if (sc.assetSymbol !== "SOL") throw new Error(`spline collection symbol "${sc.assetSymbol}" ≠ SOL`);
  if (sc.numSplines < 1 || sc.splines.length !== sc.numSplines) {
    throw new Error(`spline collection numSplines ${sc.numSplines} vs decoded ${sc.splines.length}`);
  }
  // Decode-vs-offset cross-check: the patch edits by offset, so every offset
  // it touches must re-read exactly what the SDK decoded.
  const data = splineSrc.data;
  const u64at = (o) => data.readBigUInt64LE(o);
  if (data.readUInt32LE(SC_NUM_SPLINES) !== sc.numSplines || data.readUInt32LE(SC_NUM_ACTIVE) !== sc.numActive) {
    throw new Error("spline collection u32 header does not match the decoded counts — layout drift");
  }
  const s0base = SC_HEADER_LEN;
  if (new PublicKey(data.subarray(s0base, s0base + 32)).toBase58() !== String(sc.splines[0].trader)) {
    throw new Error("splines[0].trader offset cross-check failed — layout drift");
  }
  if (u64at(s0base + SP_MID_PRICE) !== sc.splines[0].midPrice) throw new Error("splines[0].midPrice offset cross-check failed");
  if (u64at(s0base + SP_BID_NUM_REGIONS) !== sc.splines[0].bidNumRegions) throw new Error("splines[0].bidNumRegions offset cross-check failed");
  if (u64at(s0base + SP_BID_REGIONS) !== sc.splines[0].bidRegions[0].startOffset) throw new Error("bidRegions[0].startOffset offset cross-check failed");
  if (u64at(s0base + SP_ASK_REGIONS) !== sc.splines[0].askRegions[0].startOffset) throw new Error("askRegions[0].startOffset offset cross-check failed");
  // Round-trip (A11 byte discipline): encode(decode(source)) MUST equal the
  // source before anything is patched — this is what proves the encoder
  // understands the layout.
  const firstDiff = (a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] !== b[i]) return i;
    }
    return a.length === b.length ? -1 : Math.min(a.length, b.length);
  };
  const diff = firstDiff(encodeSplineCollection(sc, physicalSlots), data);
  if (diff !== -1) throw new Error(`spline round-trip FAILS at byte ${diff} — layout drift, NOT writing an override`);

  // The maker: keypair loaded ONLY for its pubkey (contents never read into
  // output); the persisted file is what pins the authority across rebuilds.
  const makerKeypairPath = process.env.FORK_MAKER_KEYPAIR ||
    path.join(homedir(), ".local", "share", "belay-fork", "timed", "maker.json");
  if (!existsSync(makerKeypairPath)) {
    throw new Error(`maker keypair missing: ${makerKeypairPath} — restore the leg-4 maker wallet or export FORK_MAKER_KEYPAIR`);
  }
  const makerAddress = new PublicKey(
    Keypair.fromSecretKey(new Uint8Array(JSON.parse(readFileSync(makerKeypairPath, "utf8")))).publicKey.toBytes(),
  );
  if (makerAddress.toBase58() !== MAKER_WALLET) {
    throw new Error(`maker keypair at ${makerKeypairPath} is ${makerAddress.toBase58()}, not the leg-5 maker ${MAKER_WALLET} — revisit the spline override`);
  }
  const [makerTraderPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), makerAddress.toBytes(), Buffer.from([0]), Buffer.from([0])],
    new PublicKey(PHOENIX_PROGRAM_ID),
  );

  // Region params ride along unchanged (brief: keep every param without a
  // reason to change byte-identical; only the span scales). u32 params are
  // range-checked before the write.
  const scaledRegion = (src, startOffset, endOffset) => {
    for (const [name, value] of [
      ["density", src.density],
      ["topLevelHiddenTakeSize", src.topLevelHiddenTakeSize],
      ["filledSize", src.filledSize],
      ["hiddenFilledSize", src.hiddenFilledSize],
    ]) {
      if (value < 0n || value > 0xffffffffn) throw new Error(`region param ${name} ${value} exceeds u32 — layout drift`);
    }
    return {
      startOffset,
      endOffset,
      density: src.density,
      topLevelHiddenTakeSize: src.topLevelHiddenTakeSize,
      totalSize: src.totalSize,
      filledSize: src.filledSize,
      hiddenFilledSize: src.hiddenFilledSize,
      lifespan: src.lifespan,
    };
  };
  const ZERO_REGION = {
    startOffset: 0n,
    endOffset: 0n,
    density: 0n,
    topLevelHiddenTakeSize: 0n,
    totalSize: 0n,
    filledSize: 0n,
    hiddenFilledSize: 0n,
    lifespan: 0n,
  };
  const prod = sc.splines[0];
  const bidRegion = scaledRegion(prod.bidRegions[0], ALIGNED_MARK_TICKS - BID_COVER[1], ALIGNED_MARK_TICKS - BID_COVER[0]);
  const askRegion = scaledRegion(prod.askRegions[0], ASK_COVER[0] - ALIGNED_MARK_TICKS, ASK_COVER[1] - ALIGNED_MARK_TICKS);
  // Venue-proven shape (throwaway probe matrix E1-E7, 2026-12-07 — see the
  // leg-5 report): the count fields MUST match the physical slot array.
  // numSplines/numActive=1 over the 8-slot account PANICS the venue inside
  // spline/mod.rs on the first order/cancel CPI (probe E6: production bytes
  // with ONLY the counts rewritten → 1/1 panicked; E7: numSplines=8,
  // numActive=1 with the trailing production splines DEACTIVATED parses
  // cleanly). The ruling's literal 1/1 was authored without this constraint;
  // its intent — only the maker spline live and matchable — is realized by
  // replacing slot 0 and DEACTIVATING the stale production splines (their
  // regions can never match once isActive=false).
  if (sc.numSplines !== physicalSlots) {
    throw new Error(`clone numSplines ${sc.numSplines} ≠ physical ${physicalSlots} slots — the venue panics when the counts disagree with the slot array (probe E6); revisit the patch`);
  }
  const patched = {
    ...sc,
    numSplines: physicalSlots,
    numActive: 1,
    splines: [
      {
        ...prod,
        trader: makerTraderPda.toBase58(),
        isActive: true,
        midPrice: ALIGNED_MARK_TICKS,
        bidNumRegions: 1n,
        askNumRegions: 1n,
        bidRegions: [bidRegion, ...Array.from({ length: 9 }, () => ZERO_REGION)],
        askRegions: [askRegion, ...Array.from({ length: 9 }, () => ZERO_REGION)],
      },
      ...sc.splines.slice(1).map((sp) => ({ ...sp, isActive: false })),
    ],
  };
  const patchedBytes = encodeSplineCollection(patched, physicalSlots);
  if (patchedBytes.length !== SC_HEADER_LEN + physicalSlots * SC_SPLINE_LEN) {
    throw new Error(`patched collection is ${patchedBytes.length} B, not the ${SC_HEADER_LEN + physicalSlots * SC_SPLINE_LEN} B production footprint — the override must keep the cloned account's fixed size`);
  }
  // Post-patch shape assertions (decode the bytes we are about to write).
  const check = rise.decodeSplineCollection(patchedBytes);
  const cs = check.splines[0];
  if (check.numSplines !== physicalSlots || check.numActive !== 1) throw new Error(`patched collection is not ${physicalSlots}/1`);
  if (!cs.isActive || String(cs.trader) !== makerTraderPda.toBase58() || cs.midPrice !== ALIGNED_MARK_TICKS) {
    throw new Error("patched spline trader/mid/active mismatch");
  }
  if (check.splines.slice(1).some((sp) => sp.isActive)) {
    throw new Error("trailing production splines must all be DEACTIVATED — stale regions would stay matchable");
  }
  // Anchored spans: at mid = 6218 the stored offsets must reproduce the
  // ordered spans exactly ([4000..6216] bids, [6220..8000] asks).
  const bidStart = cs.bidRegions[0].startOffset;
  const bidEnd = cs.bidRegions[0].endOffset;
  const askStart = cs.askRegions[0].startOffset;
  const askEnd = cs.askRegions[0].endOffset;
  if (ALIGNED_MARK_TICKS - bidEnd !== BID_COVER[0] || ALIGNED_MARK_TICKS - bidStart !== BID_COVER[1]) {
    throw new Error("patched bid span ≠ [4000..6216] at the anchor");
  }
  if (ALIGNED_MARK_TICKS + askStart !== ASK_COVER[0] || ALIGNED_MARK_TICKS + askEnd !== ASK_COVER[1]) {
    throw new Error("patched ask span ≠ [6220..8000] at the anchor");
  }
  // Ladder coverage in the REFRESHED branch (mid := live mark — the only
  // branch the window operates in: the drift-refresh ruling mandates
  // refresh BEFORE every fill-bearing phase): with the spline refreshed to
  // M, the effective regions are [M−bidEnd..M−bidStart] bids /
  // [M+askStart..M+askEnd] asks, so every ladder price (M−8/M−5 bids,
  // M+5/M+8 asks) sits inside by construction — checked at the anchor 6218,
  // the envelope low 5450 (brief Verification 2) and the envelope high
  // 6592. (The ANCHORED branch covers the ladder only at the anchor itself:
  // mid pinned at 6218 means a drifted mark's asks leave [6220..8000] —
  // refresh-first is what makes the drifted marks safe.)
  const ladderCovered = (mark) =>
    LADDER_DELTAS.every((d) =>
      d < 0n
        ? mark + d >= mark - bidEnd && mark + d <= mark - bidStart
        : mark + d >= mark + askStart && mark + d <= mark + askEnd,
    );
  for (const mark of [ALIGNED_MARK_TICKS, DRIFT_LOW, DRIFT_HIGH]) {
    if (!ladderCovered(mark)) {
      throw new Error(`ladder not covered at mark ${mark}: bids [${mark - bidEnd}..${mark - bidStart}], asks [${mark + askStart}..${mark + askEnd}]`);
    }
  }
  // (The later genesis-account section also mkdirSync's outDir; the spline
  // write happens earlier, so a fresh FORK_ACCOUNTS_DIR needs it here too.)
  mkdirSync(outDir, { recursive: true });
  writeAccountJson(splineFile, SPLINE_COLLECTION, patchedBytes, splineSrc.lamports);
  const bidLadder = prod.bidRegions.slice(0, Number(prod.bidNumRegions));
  const askLadder = prod.askRegions.slice(0, Number(prod.askNumRegions));
  console.log(`spline collection  : ${sc.numSplines} production splines (splines[0] trader ${String(prod.trader)}, mid ${prod.midPrice}, ladder spans bid [${prod.midPrice - bidLadder[bidLadder.length - 1].endOffset}..${prod.midPrice - bidLadder[0].startOffset}] ask [${prod.midPrice + askLadder[0].startOffset}..${prod.midPrice + askLadder[askLadder.length - 1].endOffset}])`);
  console.log(`                     → maker spline in slot 0 (trader ${makerTraderPda.toBase58()}, mid ${ALIGNED_MARK_TICKS}, bids [${BID_COVER[0]}..${BID_COVER[1]}] = offsets [${ALIGNED_MARK_TICKS - BID_COVER[1]}..${ALIGNED_MARK_TICKS - BID_COVER[0]}] below mid, asks [${ASK_COVER[0]}..${ASK_COVER[1]}] = offsets [${ASK_COVER[0] - ALIGNED_MARK_TICKS}..${ASK_COVER[1] - ALIGNED_MARK_TICKS}] above mid; params byte-identical to production regions[0]; 9 unused region slots/side zeroed), production slots 1..${physicalSlots - 1} carried DEACTIVATED (isActive=false — venue-proven shape: the counts must match the 8-slot array), footprint ${patchedBytes.length} B`);
  console.log(`genesis accounts : ${splineFile} (TWELFTH override — spline collection genesis replacement, maker-active 1 of ${physicalSlots}, ${patchedBytes.length} B)`);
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
console.log(`boot (fresh ledger required; clone list must EXCLUDE the map, the spline collection and the three programs — --account LOSES the ordering fight against --clone for the same address, measured 2026-12-05/06):`);
console.log(`  --account ${permissionPda.toBase58()} ${permissionFile} \\`);
console.log(`  --account ${PERP_ASSET_MAP} ${mapFile} \\`);
console.log(`  --account ${SPLINE_COLLECTION} ${splineFile} \\`);
for (const [program, programFile, programdataAddress, programdataFile] of programFiles) {
  console.log(`  --account ${program} ${programFile} \\`);
  console.log(`  --account ${programdataAddress} ${programdataFile} \\`);
}
console.log(`  --account ${guardianProgram.toBase58()} ${guardianProgramFile} \\`);
console.log(`  --account ${guardianProgramdataAddress.toBase58()} ${guardianProgramdataFile} \\`);
