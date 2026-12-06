// shared/registry.ts — the API market registry, pinned to the labelled lab
// fork's PRODUCTION snapshot (final-review I-1 fix wave).
//
// Every value below is COPIED VERBATIM from the fork truth — the accounts the
// gates actually run against (infra/fork/clone-accounts.sh + the read-only
// reference pins in infra/fork/gates/common.ts). App code never imports from
// infra/fork (the gate sequence executes live from those files); the values
// are duplicated here ON PURPOSE, with this comment as the change-sync note:
// when the fork clone list changes, re-pin this module in the same commit.
//
// Why the API plane must speak THESE addresses and not the
// @ellipsis-labs/rise test fixture (default-localnet.json): the fixture's
// SOL orderbook (CByKdU5zCv8Z6Wf99nv7AbfXiLk1fCptyhAkq7cTJgAD) and perp
// asset map (2yLiFHyZiTj6339LJfn8PJfZPNpxdtDsq6iXi8A7Xt67) exist only on a
// bare LOCALNET — they appear nowhere in the fork clone list, so any tx the
// API built from the fixture would abort on its first missing-account read.
// The fork clones the production snapshot, so the registry pins the
// production snapshot. Keep the rise fixture out of app code entirely.
//
// (Sources: clone-accounts.sh FORK_CLONE_ACCOUNTS/PROGRAMS, [SNAPSHOT]/
// [SDK]/[PROBE-0] labels there; gates/common.ts exports of the same pins.)

// --- programs (cloned upgradeable) -------------------------------------------
// Phoenix Eternal — the exchange program (§3.9 CPI target; tx-build pins the
// same id as PHOENIX_PROGRAM_ID).
export const EXCHANGE_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
// Hawkeye — risk views (ViewBbo / ViewMargin).
export const HAWKEYE_PROGRAM = "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj";
// Flight — proxy_instruction wrap (builder-fee tail; Task 9 pin).
export const FLIGHT_PROGRAM = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";

// --- Phoenix state (cloned accounts) ------------------------------------------
// SOL-PERP market / orderbook ([SNAPSHOT] markets[symbol=SOL].marketPubkey).
export const SOL_PERP_MARKET = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2";
// SOL spline ([SNAPSHOT] markets[symbol=SOL].splinePubkey).
export const SOL_SPLINE = "EVhkquLbfm5rDRXtZu9FoyDSXX5mYq2EYU6yD8zfKEqM";
// Perp asset map — THE §3.9 oracle surface (ruling A10).
export const PERP_ASSET_MAP = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC";
// GlobalConfiguration (fixture reuses the production address; carries the
// exchange root authority).
export const GLOBAL_CONFIGURATION = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ";
// Phoenix log authority (PDA signer — no account, derives identically).
export const LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS";
// Global vault token account ([SNAPSHOT] exchange.globalVault).
export const GLOBAL_VAULT = "csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu";
// Withdraw queue ([SNAPSHOT] exchange.withdrawQueue).
export const WITHDRAW_QUEUE = "3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K";
// Global trader index — GTI leg of the delegated-order CPI ([SNAPSHOT]; the
// rise fixture carries the identical address, which masked part of the I-1
// divergence).
export const GLOBAL_TRADER_INDEX = "HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK";
// Active trader buffer — ATB leg ([SNAPSHOT]; fixture address identical).
export const ACTIVE_TRADER_BUFFER = "2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok";

// --- collateral rails ----------------------------------------------------------
// Canonical collateral mint, PhUSD ([SNAPSHOT] exchange.canonicalMint).
export const COLLATERAL_MINT = "PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A";
// USDC mint ([SNAPSHOT] exchange.usdcMint) — collateral rail around the
// canonical mint.
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

// --- permissions ---------------------------------------------------------------
// Exchange root authority — system account carrying the root key
// ([PROBE-0] authority field; [SNAPSHOT] currentAuthorities.rootAuthority).
export const EXCHANGE_ROOT_AUTHORITY = "GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm";
// PRODUCTION permission account: PDA ["permission", EXCHANGE_ROOT_AUTHORITY,
// flight CTA] on Phoenix, flags 0x8000 [PROBE-0] [RULING §C Task 12].
export const EXCHANGE_PERMISSION = "J1sGrEMLTyvRHjqcYTJ6jscpvN2J4hc6t9HXZW4LVZhb";

// --- §8 symbol surface ----------------------------------------------------------
// The API plane speaks "SOL-PERP"-style symbols (§8 rope example); the fork
// snapshot names the market bare ("SOL"). One entry per tradable §8 symbol;
// extend append-only as the fork clone list grows.
export interface RegistryMarket {
  symbol: string;
  orderbook: string;
  spline: string;
}

export const REGISTRY_MARKETS: readonly RegistryMarket[] = [
  { symbol: "SOL-PERP", orderbook: SOL_PERP_MARKET, spline: SOL_SPLINE },
];

/** Resolves an §8 symbol ("SOL-PERP" or its bare form "SOL"); null unknown. */
export function registryMarket(symbol: string): RegistryMarket | null {
  const market =
    REGISTRY_MARKETS.find((m) => m.symbol === symbol) ?? REGISTRY_MARKETS.find((m) => m.symbol === `${symbol}-PERP`);
  return market ?? null;
}
