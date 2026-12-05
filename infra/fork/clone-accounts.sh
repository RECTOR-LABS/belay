#!/usr/bin/env bash
# Belay lab fork — production clone list (single source of truth).
#
# Every address below was verified present on mainnet-beta via RPC
# getMultipleAccounts on 2026-12-05 (sizes recorded in README.md).
# Programs are cloned with --clone-upgradeable-program (copies the program
# account AND its executable program-data from --url).
#
# Provenance markers used below:
#   [SNAPSHOT] live exchange snapshot https://perp-api.phoenix.trade/v1/exchange/snapshot
#              (the route @ellipsis-labs/rise 0.13.0 src/api/exchange/client.ts calls;
#              read 2026-12-05)
#   [PROBE-0]  Task 9 mainnet RPC readback of the production collateral-transfer
#              grant (task-9-report.md, "Probe 0" table)
#   [SDK]      @ellipsis-labs/rise 0.13.0 src/core/constants.ts (program/global
#              configuration constants; the fixture mirrors the production PDAs)
#   [VERSIONS] program/VERSIONS.md venue pins
#   [RULING]   docs/superpowers/plans/2026-12-05-belay-build-rulings.md §C Task 12
#
# Exchange-root note ([RULING] names the fixture root `CFupopDymBDnia6zh8vRxY6oKJp8WPaKahv4ooFebyEw`
# — the fixture's deterministic payer, seed `rise-sdk-localnet-v1-payer` per the
# fixture's keypairDerivation). The fork clones PRODUCTION state, where the
# exchange root authority is GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm
# ([PROBE-0] permission authority field, formula CONFIRMED; [SNAPSHOT]
# currentAuthorities.rootAuthority). It is cloned below; the root is also
# carried inside the cloned GlobalConfiguration (rootAuthority field).
#
# Not clonable (ABSENT on mainnet, nothing to clone — verified 2026-12-05):
#   Hy4AQXWUqWEqZiZK5w1Es1gr2LNNdMyA4fLvWrKm2xu1  flight collateral-transfer
#     authority PDA (["collateral_transfer_authority", phoenix] on Flight,
#     [PROBE-0]) — PDA that only signs, no account exists; derives identically
#     on the fork (same program id).
#   GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS  phoenix log authority ([SDK])
#     — PDA signer, no account exists.
#
# Demo trader / builder / policy accounts are NOT clones: they are created on
# the fork by the gate runner (Task 14) after boot — see README.md.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Accounts cloned with a single --clone flag (all verified present on mainnet).
FORK_CLONE_ACCOUNTS=(
  # --- Phoenix state -------------------------------------------------------
  "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ"  # GlobalConfiguration ([SDK]; fixture reuses the production address) — carries the exchange root authority
  "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC"  # Perp asset map — THE oracle surface (§3.9 oracle_price_account; [SNAPSHOT] exchange.perpAssetMap) [RULING A10]
  "csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu"   # Global vault (token account, [SNAPSHOT] exchange.globalVault)
  "3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K"  # Withdraw queue ([SNAPSHOT] exchange.withdrawQueue)
  "HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK"  # Global trader index — GTI leg of the delegated-order CPI ([SNAPSHOT]; fixture address identical)
  "2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok"  # Active trader buffer — ATB leg ([SNAPSHOT]; fixture address identical)
  "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2"  # SOL-PERP market / orderbook account ([SNAPSHOT] markets[symbol=SOL].marketPubkey)
  "EVhkquLbfm5rDRXtZu9FoyDSXX5mYq2EYU6yD8zfKEqM"  # SOL spline ([SNAPSHOT] markets[symbol=SOL].splinePubkey)
  "PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A"   # Canonical collateral mint, PhUSD ([SNAPSHOT] exchange.canonicalMint)
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"  # USDC mint ([SNAPSHOT] exchange.usdcMint) — collateral rail around the canonical mint
  # --- Permissions (G-3 critical) ------------------------------------------
  "J1sGrEMLTyvRHjqcYTJ6jscpvN2J4hc6t9HXZW4LVZhb"  # PRODUCTION permission account: PDA ["permission", GPgADQ…, flight CTA] on Phoenix, flags 0x8000 [PROBE-0] [RULING §C Task 12]
  "GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm"  # Exchange root authority — system account carrying the root key ([PROBE-0] authority field; [SNAPSHOT] currentAuthorities.rootAuthority)
)

# Upgradeable programs cloned with --clone-upgradeable-program.
FORK_CLONE_PROGRAMS=(
  "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"  # Phoenix Eternal (phoenixEternal) [VERSIONS]/[SDK]
  "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj"   # Hawkeye (risk views: ViewBbo / ViewMargin) [VERSIONS]
  "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W"  # Flight (proxy_instruction wrap, G-3 builder-fee tail) [Task 9 pin]
)

# Emit the raw solana-test-validator arguments (one line per flag group).
fork_validator_args() {
  local clone_flags="--clone"
  local a
  for a in "${FORK_CLONE_ACCOUNTS[@]}"; do
    clone_flags+=" $a"
  done
  echo "$clone_flags"
  local p
  for p in "${FORK_CLONE_PROGRAMS[@]}"; do
    echo "--clone-upgradeable-program $p"
  done
}

# Preflight: verify every listed account exists on the mainnet RPC before the
# validator tries to clone it. Uses FORK_MAINNET_RPC_URL (see README.md).
fork_preflight() {
  local rpc="${FORK_MAINNET_RPC_URL:-}"
  if [[ -z "$rpc" ]]; then
    echo "FORK_MAINNET_RPC_URL is not set." >&2
    echo "Setup: cp $SCRIPT_DIR/../../.env.example $SCRIPT_DIR/../../.env  (house convention: symlink .env -> ~/Documents/secret/belay/.env) and set FORK_MAINNET_RPC_URL=<your Helius/mainnet RPC URL>" >&2
    return 2
  fi
  local addr_file
  addr_file="$(mktemp)"
  printf '%s\n' "${FORK_CLONE_ACCOUNTS[@]}" "${FORK_CLONE_PROGRAMS[@]}" > "$addr_file"
  local rc=0
  python3 - "$rpc" "$addr_file" <<'PYEOF' || rc=$?
import json, sys, urllib.request

rpc, addr_file = sys.argv[1], sys.argv[2]
addrs = [line.strip() for line in open(addr_file) if line.strip()]
body = json.dumps({
  "jsonrpc": "2.0", "id": 1, "method": "getMultipleAccounts",
  "params": [addrs, {"encoding": "base64"}],
}).encode()
req = urllib.request.Request(rpc, body, {"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=60) as r:
  resp = json.load(r)
if "error" in resp:
  print(f"mainnet RPC error: {resp['error']}", file=sys.stderr)
  sys.exit(2)
missing = [a for a, v in zip(addrs, resp["result"]["value"]) if v is None]
for a in missing:
  print(f"MISSING on mainnet: {a}", file=sys.stderr)
sys.exit(1 if missing else 0)
PYEOF
  rm -f "$addr_file"
  return "$rc"
}

# CLI entry — only when executed, not when sourced by smoke.sh.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
  return 0 2>/dev/null || exit 0
fi

case "${1:-check}" in
  args)
    fork_validator_args
    ;;
  check)
    rc=0
    fork_preflight || rc=$?
    if [[ $rc -eq 0 ]]; then
      echo "preflight OK: all ${#FORK_CLONE_ACCOUNTS[@]} accounts + ${#FORK_CLONE_PROGRAMS[@]} programs present on mainnet"
    elif [[ $rc -eq 1 ]]; then
      echo "preflight FAIL: missing clone sources listed above" >&2
    fi
    exit "$rc"
    ;;
  list)
    for a in "${FORK_CLONE_ACCOUNTS[@]}"; do echo "account  $a"; done
    for p in "${FORK_CLONE_PROGRAMS[@]}"; do echo "program  $p"; done
    ;;
  *)
    echo "usage: $0 [check|args|list]" >&2
    exit 2
    ;;
esac
