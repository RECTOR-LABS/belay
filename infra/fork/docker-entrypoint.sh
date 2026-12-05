#!/usr/bin/env bash
# Belay lab fork — container entrypoint: assemble solana-test-validator args
# from the single clone list (clone-accounts.sh) and exec the validator.
set -euo pipefail

if [[ -z "${FORK_MAINNET_RPC_URL:-}" ]]; then
  echo "FORK_MAINNET_RPC_URL is not set — refusing to boot." >&2
  echo "Set it in the repo-root .env (see .env.example) and run:" >&2
  echo "  docker compose --env-file ../../.env up -d --build" >&2
  exit 2
fi

echo "cloning from: $FORK_MAINNET_RPC_URL"
VALIDATOR_ARGS=(--ledger /ledger --url "$FORK_MAINNET_RPC_URL")
while IFS= read -r line; do
  # shellcheck disable=SC2206
  VALIDATOR_ARGS+=($line)
done < <(/scripts/clone-accounts.sh args)

# `"$@"` carries extra validator flags from docker-compose.yml (ports, faucet).
exec solana-test-validator "${VALIDATOR_ARGS[@]}" "$@"
