// services/tx-build.ts — unsigned transaction construction for the §8 build
// endpoints and the owner transition surfaces (SPEC-BE §8, PROGRAM-SPEC §3).
// Instructions are encoded straight from the committed IDL with the Anchor
// BorshCoder — the same wire path as tests/guardian/harness.ts — and account
// lists mirror the IDL order (verified by the harness against LiteSVM). Every
// builder returns an UNSIGNED serialized message for the wallet to sign: the
// API plane never holds keys and never signs. Guard reads (policy allowlist,
// trader-account position authority) decode account bytes fetched through the
// narrow injected RpcClient, so tests stub the RPC edge only.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { BN, BorshCoder } from "@coral-xyz/anchor";
import { Connection, ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import { buildRegisterTraderIx, type Authority, type TraderAddress } from "@ellipsis-labs/rise";
import { centsOf } from "../shared/usd.ts";

export const GUARDIAN_PROGRAM_ID = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";
export const PHOENIX_PROGRAM_ID = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
export const HAWKEYE_PROGRAM_ID = "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

// Phoenix fixed program addresses (phoenix-rise-ix constants, mainnet pins —
// same pins as tests/guardian/harness.ts).
const PHOENIX_LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
const PHOENIX_GLOBAL_CONFIGURATION = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";

// Delegated order packet CU request: the guardian ix CPIs Phoenix + Hawkeye —
// far past the 200k default. One constant request keeps built messages
// deterministic (the two-instruction shape the tests decode).
const COMPUTE_BUDGET_UNITS = 600_000;

const PROGRAM_ID_KEY = new PublicKey(GUARDIAN_PROGRAM_ID);
const PHOENIX_PROGRAM_KEY = new PublicKey(PHOENIX_PROGRAM_ID);
const SYSTEM_PROGRAM_KEY = new PublicKey(SYSTEM_PROGRAM);

// --- committed IDL + rise fixture (lab market registry) ----------------------
let cachedIdl: unknown = null;

export function guardianIdl(): unknown {
  if (cachedIdl === null) {
    // The committed copy under services/venue/idl (kept in-bundle; the
    // program/target copy is a build artifact).
    cachedIdl = JSON.parse(readFileSync(new URL("./venue/idl/guardian.json", import.meta.url), "utf8"));
  }
  return cachedIdl;
}

export interface RiseFixture {
  addresses: {
    perpAssetMap: string;
    globalTraderIndex: string[];
    activeTraderBuffer: string[];
  };
  markets: { symbol: string; orderbook: string; spline: string }[];
}

let cachedFixture: RiseFixture = null as unknown as RiseFixture;

export function riseFixture(): RiseFixture {
  if (cachedFixture === null) {
    const require = createRequire(import.meta.url);
    const fixturePath = path.join(
      path.dirname(require.resolve("@ellipsis-labs/rise/package.json")),
      "test-fixtures",
      "default-localnet.json",
    );
    cachedFixture = JSON.parse(readFileSync(fixturePath, "utf8")) as RiseFixture;
  }
  return cachedFixture;
}

export interface MarketTail {
  symbol: string;
  orderbook: string;
  spline: string;
}

/**
 * Resolves an §8 API market symbol to its lab tail (orderbook + spline). The
 * API plane speaks "SOL-PERP"-style symbols (§8 rope example) while the rise
 * fixture names markets bare ("SOL") — the -PERP suffix maps to the fixture.
 */
export function marketTail(symbol: string): MarketTail | null {
  const markets = riseFixture().markets;
  const market = markets.find((m) => m.symbol === symbol) ?? markets.find((m) => `${m.symbol}-PERP` === symbol);
  return market ? { symbol: market.symbol, orderbook: market.orderbook, spline: market.spline } : null;
}

// --- PDA derivations (pure, no RPC) ------------------------------------------
function publicKeyBytes(address: string): Buffer {
  return new PublicKey(address).toBuffer();
}

export function policyPda(ownerAddress: string): string {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), publicKeyBytes(ownerAddress)],
    PROGRAM_ID_KEY,
  )[0].toBase58();
}

export function authorityPda(ownerAddress: string): string {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("authority"), publicKeyBytes(ownerAddress)],
    PROGRAM_ID_KEY,
  )[0].toBase58();
}

export function traderAccountPda(ownerAddress: string): string {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("trader"), publicKeyBytes(ownerAddress), Buffer.from([0]), Buffer.from([0])],
    PHOENIX_PROGRAM_KEY,
  )[0].toBase58();
}

// --- guard decoders -----------------------------------------------------------
export interface PolicyRead {
  ownerWallet: string;
  delegateState: "wallet_authority" | "policy_pda";
  tripState: "armed" | "reduce_only" | "killed";
  maxSlippageBp: number;
  markets: string[];
  agents: string[];
}

// Byte offsets of the Policy account (state.rs `SPACE` composition): 8-byte
// Anchor discriminator + owner(32) + delegate_state(1) + max_leverage(2) +
// per-market bp(4) + total bp(4) + daily-loss(8) + slippage(2) + auto_close(1)
// + trip_state(1) + markets[8] + len(1) + agents[8] + len(1).
const POLICY_TRIP_STATE_OFFSET = 62;
const POLICY_MARKETS_OFFSET = 63;
const POLICY_MARKETS_LEN_OFFSET = 319;
const POLICY_AGENTS_OFFSET = 320;
const POLICY_AGENTS_LEN_OFFSET = 576;
const POLICY_MIN_LENGTH = 577;
const POLICY_DISCRIMINANT = anchorDiscriminant("account:Policy");

const TRIP_STATE_NAMES = ["armed", "reduce_only", "killed"] as const;

function anchorDiscriminant(name: string): Buffer {
  return createHash("sha256").update(name).digest().subarray(0, 8);
}

/** Decodes the on-chain Policy account per state.rs; null for foreign bytes. */
export function decodePolicyAccount(data: Buffer): PolicyRead | null {
  if (data.length < POLICY_MIN_LENGTH) return null;
  if (!data.subarray(0, 8).equals(POLICY_DISCRIMINANT)) return null;
  const tripState = TRIP_STATE_NAMES[data[POLICY_TRIP_STATE_OFFSET]];
  if (tripState === undefined) return null;
  const marketsLen = data[POLICY_MARKETS_LEN_OFFSET];
  const agentsLen = data[POLICY_AGENTS_LEN_OFFSET];
  if (marketsLen > 8 || agentsLen > 8) return null;
  const pubkeysAt = (offset: number, len: number): string[] =>
    Array.from({ length: len }, (_, i) =>
      new PublicKey(data.subarray(offset + 32 * i, offset + 32 * (i + 1))).toBase58(),
    );
  return {
    ownerWallet: new PublicKey(data.subarray(8, 40)).toBase58(),
    delegateState: data[40] === 0 ? "wallet_authority" : "policy_pda",
    tripState,
    maxSlippageBp: data.readUInt16LE(59),
    markets: pubkeysAt(POLICY_MARKETS_OFFSET, marketsLen),
    agents: pubkeysAt(POLICY_AGENTS_OFFSET, agentsLen),
  };
}

// Phoenix TraderHeader (repr(C)): discriminant u64 | sequence (u64,u64) |
// key [u8;32] | authority [u8;32] | trader_state 16 | padding 8 |
// max_positions u32 | preference_bits u32 | position_authority [u8;32].
const TRADER_AUTHORITY_OFFSET = 56;
const TRADER_POSITION_AUTHORITY_OFFSET = 120;
const TRADER_MIN_LENGTH = 152;
const ZERO_KEY = Buffer.alloc(32);

export function traderAuthority(data: Buffer): string | null {
  if (data.length < TRADER_MIN_LENGTH) return null;
  return new PublicKey(data.subarray(TRADER_AUTHORITY_OFFSET, TRADER_AUTHORITY_OFFSET + 32)).toBase58();
}

/** The trader account's position_authority; null = the wallet holds the seat. */
export function traderPositionAuthority(data: Buffer): string | null {
  if (data.length < TRADER_MIN_LENGTH) return null;
  const seat = data.subarray(TRADER_POSITION_AUTHORITY_OFFSET, TRADER_POSITION_AUTHORITY_OFFSET + 32);
  if (seat.equals(ZERO_KEY)) return null;
  return new PublicKey(seat).toBase58();
}

// --- RPC edge (narrow, injected; prod binds Helius via SOLANA_RPC_ENDPOINT) ---

/** Infra-class RPC failure (§10): the API plane maps this to 502 UpstreamFatal. */
export class RpcUnavailable extends Error {}

export interface RpcClient {
  getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  getAccountInfoBase64(pubkey: string): Promise<{ data: string; owner: string } | null>;
}

export function heliusRpcClient(rpcEndpoint: string): RpcClient {
  const connection = new Connection(rpcEndpoint, "confirmed");
  const asUnavailable = (what: string, cause: unknown): RpcUnavailable =>
    new RpcUnavailable(`${what} failed at the RPC edge: ${String(cause)}`);
  return {
    async getLatestBlockhash() {
      try {
        return await connection.getLatestBlockhash();
      } catch (cause) {
        throw asUnavailable("getLatestBlockhash", cause);
      }
    },
    async getAccountInfoBase64(pubkey: string) {
      let info;
      try {
        info = await connection.getAccountInfo(new PublicKey(pubkey));
      } catch (cause) {
        throw asUnavailable("getAccountInfo", cause);
      }
      if (!info) return null;
      return { data: info.data.toString("base64"), owner: info.owner.toBase58() };
    },
  };
}

// --- instruction + transaction assembly --------------------------------------
type IxArgs = Record<string, unknown>;
interface AccountMetaSpec {
  address: string;
  isSigner?: boolean;
  isWritable?: boolean;
}

function guardianInstruction(name: string, args: IxArgs, accounts: AccountMetaSpec[]): TransactionInstruction {
  const coder = new BorshCoder(guardianIdl() as never);
  const data = coder.instruction.encode(name, args as never);
  return new TransactionInstruction({
    programId: PROGRAM_ID_KEY,
    keys: accounts.map((a) => ({
      pubkey: new PublicKey(a.address),
      isSigner: a.isSigner === true,
      isWritable: a.isWritable === true,
    })),
    data,
  });
}

function computeBudgetIx(): TransactionInstruction {
  return ComputeBudgetProgram.setComputeUnitLimit({ units: COMPUTE_BUDGET_UNITS });
}

/** Fetches a recent blockhash and serializes the UNSIGNED message (base64). */
export async function serializeUnsigned(
  rpc: RpcClient,
  feePayer: string,
  instructions: TransactionInstruction[],
): Promise<{ transactionBase64: string; blockhash: string }> {
  const { blockhash } = await rpc.getLatestBlockhash();
  // Explicit LEGACY compilation: Transaction.serializeMessage() may emit a
  // v0-prefixed buffer in web3.js 1.98, which legacy Transaction.from refuses.
  const message = new TransactionMessage({
    payerKey: new PublicKey(feePayer),
    recentBlockhash: blockhash,
    instructions,
  }).compileToLegacyMessage();
  // transactionBase64 is a serialized UNSIGNED TRANSACTION (wallet-signable
  // shape): compact-u16 signature count (0) + the message — not the bare
  // message, which Transaction.from would misread as a signature count.
  const unsignedTx = Buffer.concat([Buffer.from([0]), message.serialize()]);
  return { transactionBase64: unsignedTx.toString("base64"), blockhash };
}

// --- rope (§3.1/§3.2 RopeArgs) -------------------------------------------------
export interface RopeInput {
  maxLeverage: number;
  markets: string[];
  dailyLossLimitUsd: number;
  maxSlippageBp: number;
  autoCloseEnabled: boolean;
}

export function usdCents(usd: number): number {
  return centsOf(usd); // exact conversion (shared/usd.ts): Math.round + epsilon
}

function ropeArgs(rope: RopeInput, markets: MarketTail[]): IxArgs {
  return {
    max_leverage: rope.maxLeverage,
    max_slippage_bp: rope.maxSlippageBp,
    daily_loss_limit_usd_cents: new BN(usdCents(rope.dailyLossLimitUsd)),
    markets_allowlist: markets.map((m) => new PublicKey(m.orderbook)),
  };
}

// --- builders (each returns an UNSIGNED serialized message) -------------------
export interface BuildResult {
  transactionBase64: string;
  blockhash: string;
}

/** §3.1 create_policy_and_delegate (compute-budget + guardian ix, 2 ixs). */
export async function buildDelegateTx(
  rpc: RpcClient,
  owner: string,
  rope: RopeInput,
  markets: MarketTail[],
): Promise<BuildResult> {
  const ix = guardianInstruction(
    "create_policy_and_delegate",
    { rope: ropeArgs(rope, markets) },
    [
      { address: owner, isSigner: true, isWritable: true }, // payer
      { address: policyPda(owner), isWritable: true }, // created here
      { address: authorityPda(owner) },
      { address: traderAccountPda(owner), isWritable: true }, // Phoenix mutates
      { address: PHOENIX_PROGRAM_ID },
      { address: PHOENIX_LOG_AUTHORITY },
      { address: PHOENIX_GLOBAL_CONFIGURATION },
      { address: SYSTEM_PROGRAM },
    ],
  );
  return serializeUnsigned(rpc, owner, [computeBudgetIx(), ix]);
}

/** §3.8 revoke_delegation (compute-budget + guardian ix, 2 ixs). */
export async function buildRevokeTx(rpc: RpcClient, owner: string): Promise<BuildResult> {
  const ix = guardianInstruction("revoke_delegation", {}, [
    { address: owner, isSigner: true, isWritable: true },
    { address: policyPda(owner), isWritable: true },
    { address: authorityPda(owner) },
    { address: traderAccountPda(owner), isWritable: true },
    { address: PHOENIX_PROGRAM_ID },
    { address: PHOENIX_LOG_AUTHORITY },
    { address: PHOENIX_GLOBAL_CONFIGURATION },
  ]);
  return serializeUnsigned(rpc, owner, [computeBudgetIx(), ix]);
}

export interface OrderBuildSpec {
  owner: string; // the policy/trader owner — belt PDAs derive from this key
  market: MarketTail;
  side: "Long" | "Short";
  kind: "market" | "limit";
  limitPriceBp: string | null; // chain-level PRICE-BP decimal — the IDL field `limit_price_q64` is misleadingly named (order.rs uses it as expected_bp / limit_bp)
  notionalUsdCents: number;
}

/** §3.9 `order` — delegated order packet over the §3.9 account surface. */
export async function buildOrderTx(rpc: RpcClient, signer: string, order: OrderBuildSpec): Promise<BuildResult> {
  const tails = riseFixture().addresses;
  // BorshCoder expects the IDL's RUST variant names: OrderKind Market|Limit
  // (post_only can never appear here — the A1 gate refused it upstream).
  const kindVariant = order.kind === "market" ? { Market: {} } : { Limit: {} };
  const ix = guardianInstruction(
    "order",
    {
      o: {
        market: new PublicKey(order.market.orderbook),
        side: { [order.side]: {} }, // OrderSide: Long | Short
        notional_usd_cents: new BN(order.notionalUsdCents),
        risk_class: { RiskIncreasing: {} },
        kind: kindVariant,
        // Borsh arg NAME stays `limit_price_q64` (IDL wire contract); the VALUE
        // is price-bp per the program's own semantics (order.rs:374/905).
        limit_price_q64: order.limitPriceBp === null ? null : new BN(order.limitPriceBp),
      },
    },
    [
      { address: signer, isSigner: true }, // Owner or allowlisted Agent (S-1)
      { address: policyPda(order.owner), isWritable: true },
      { address: authorityPda(order.owner), isWritable: true },
      { address: traderAccountPda(order.owner), isWritable: true },
      { address: order.market.orderbook, isWritable: true },
      { address: tails.perpAssetMap, isWritable: true },
      { address: PHOENIX_LOG_AUTHORITY },
      { address: PHOENIX_GLOBAL_CONFIGURATION, isWritable: true },
      { address: HAWKEYE_PROGRAM_ID },
      { address: PHOENIX_PROGRAM_ID },
      { address: tails.globalTraderIndex[0], isWritable: true },
      { address: tails.activeTraderBuffer[0], isWritable: true },
      { address: order.market.spline, isWritable: true },
    ],
  );
  return serializeUnsigned(rpc, signer, [computeBudgetIx(), ix]);
}

export interface CloseSpec {
  market: MarketTail;
  maxSlippageBpOverride: number | null;
}

/** §3.10 reduce_only_close — permissionless close (owner signs as caller). */
export async function buildCloseTx(rpc: RpcClient, caller: string, owner: string, close: CloseSpec): Promise<BuildResult> {
  const tails = riseFixture().addresses;
  const ix = guardianInstruction(
    "reduce_only_close",
    {
      market: new PublicKey(close.market.orderbook),
      max_slippage_bp_override: close.maxSlippageBpOverride === null ? null : close.maxSlippageBpOverride,
    },
    [
      { address: caller, isSigner: true }, // permissionless signer
      { address: policyPda(owner), isWritable: true },
      { address: authorityPda(owner), isWritable: true },
      { address: traderAccountPda(owner), isWritable: true },
      { address: close.market.orderbook, isWritable: true },
      { address: tails.perpAssetMap, isWritable: true },
      { address: PHOENIX_LOG_AUTHORITY },
      { address: PHOENIX_GLOBAL_CONFIGURATION, isWritable: true },
      { address: HAWKEYE_PROGRAM_ID },
      { address: PHOENIX_PROGRAM_ID },
      { address: tails.globalTraderIndex[0], isWritable: true },
      { address: tails.activeTraderBuffer[0], isWritable: true },
      { address: close.market.spline, isWritable: true },
    ],
  );
  return serializeUnsigned(rpc, caller, [computeBudgetIx(), ix]);
}

/** §3.7 kill (compute-budget + kill ix, 2 ixs). Owner signs in the wallet. */
export async function buildKillTx(rpc: RpcClient, owner: string): Promise<BuildResult> {
  const ix = guardianInstruction("kill", {}, [
    { address: owner, isSigner: true, isWritable: true },
    { address: policyPda(owner), isWritable: true },
  ]);
  return serializeUnsigned(rpc, owner, [computeBudgetIx(), ix]);
}

export type PolicyAction =
  | "addAgent"
  | "revokeAgent"
  | "setLimits"
  | "setAutoClose"
  | "rearm";

export type PolicyActionSpec =
  | { action: "addAgent"; agent: string }
  | { action: "revokeAgent"; agent: string }
  | { action: "setLimits"; limits: { rope: RopeInput; markets: MarketTail[] } }
  | { action: "setAutoClose"; autoClose: boolean }
  | { action: "rearm" };

/** Builds the §3.2–§3.6 owner policy-transition ix for `action`. */
export async function buildPolicyActionTx(
  rpc: RpcClient,
  owner: string,
  spec: PolicyActionSpec,
): Promise<BuildResult> {
  const ownerMeta: AccountMetaSpec = { address: owner, isSigner: true, isWritable: true };
  const policyMeta: AccountMetaSpec = { address: policyPda(owner), isWritable: true };
  let ix: TransactionInstruction;
  switch (spec.action) {
    case "addAgent":
      ix = guardianInstruction("add_agent", { agent_key: new PublicKey(spec.agent) }, [ownerMeta, policyMeta]);
      break;
    case "revokeAgent":
      ix = guardianInstruction("revoke_agent", { agent_key: new PublicKey(spec.agent) }, [ownerMeta, policyMeta]);
      break;
    case "setLimits":
      ix = guardianInstruction("set_limits", { rope: ropeArgs(spec.limits.rope, spec.limits.markets) }, [ownerMeta, policyMeta]);
      break;
    case "setAutoClose":
      ix = guardianInstruction("set_auto_close", { enabled: spec.autoClose }, [ownerMeta, policyMeta]);
      break;
    case "rearm":
      ix = guardianInstruction("rearm", {}, [ownerMeta, policyMeta]);
      break;
  }
  return serializeUnsigned(rpc, owner, [computeBudgetIx(), ix]);
}

export interface AccountBuildResult extends BuildResult {
  traderAccount: string;
}

// The rise SDK brands plain base58 strings (Authority/TraderAddress) with a
// phantom symbol and exports no constructor; a PublicKey-validated base58
// string satisfies the runtime contract, so validate-then-cast is the only
// import path.
function asAuthority(address: string): Authority {
  new PublicKey(address); // throws on anything but valid base58 ed25519 points
  return address as Authority;
}

/** Phoenix trader-account creation (rise SDK ix; §8 account/build). */
export async function buildAccountTx(rpc: RpcClient, owner: string): Promise<AccountBuildResult> {
  const traderAccount = traderAccountPda(owner);
  // Phantom-branded base58 (see asAuthority): the PDA derivation guarantees a
  // valid address, and rise exposes no constructor for the brand.
  const traderAccountAddress = traderAccount as TraderAddress;
  const kitIx = buildRegisterTraderIx({
    payer: asAuthority(owner),
    trader: asAuthority(owner),
    traderAccount: traderAccountAddress,
    maxPositions: 16n,
    traderPdaIndex: 0,
    traderSubaccountIndex: 0,
  });
  // kit ix shape → web3.js ix (role bitmask: writable = 1, signer = 2).
  const ix = new TransactionInstruction({
    programId: new PublicKey(kitIx.programAddress),
    keys: kitIx.accounts.map((meta) => ({
      pubkey: new PublicKey(meta.address),
      isSigner: (meta.role & 2) !== 0,
      isWritable: (meta.role & 1) !== 0,
    })),
    data: Buffer.from(kitIx.data),
  });
  const built = await serializeUnsigned(rpc, owner, [computeBudgetIx(), ix]);
  return { ...built, traderAccount };
}
