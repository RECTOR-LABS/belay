#!/usr/bin/env bash
# Belay lab fork — smoke test.
#
# PASS (exit 0) only when EVERY cloned account and program is present on the
# fork RPC AND the guardian program is deployed+executable there.
# Polls RPC getMultipleAccounts (zero-length data slice — presence/owner/exec
# metadata only) until all present or FORK_SMOKE_TIMEOUT_SECS elapses.
#
# Env: FORK_RPC_URL (default http://127.0.0.1:8899), FORK_SMOKE_TIMEOUT_SECS
# (default 300). Reads the clone list from clone-accounts.sh in this directory.
# Does NOT need FORK_MAINNET_RPC_URL — it only talks to the fork.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=clone-accounts.sh
source "$SCRIPT_DIR/clone-accounts.sh"

FORK_RPC_URL="${FORK_RPC_URL:-http://127.0.0.1:8899}"
FORK_SMOKE_TIMEOUT_SECS="${FORK_SMOKE_TIMEOUT_SECS:-300}"
# Guardian program id — pin of record: program/VERSIONS.md.
GUARDIAN_PROGRAM="3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu"

ADDRS=("${FORK_CLONE_ACCOUNTS[@]}" "${FORK_CLONE_PROGRAMS[@]}" "$GUARDIAN_PROGRAM")
N_ACCOUNTS=${#FORK_CLONE_ACCOUNTS[@]}
N_PROGRAMS=${#FORK_CLONE_PROGRAMS[@]}

deadline=$((SECONDS + FORK_SMOKE_TIMEOUT_SECS))
while true; do
  addrs_json="$(printf '"%s", ' "${ADDRS[@]}")"
  addrs_json="[${addrs_json%, }]"
  resp="$(curl -fsS --max-time 30 -H 'Content-Type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getMultipleAccounts\",\"params\":[${addrs_json},{\"encoding\":\"base64\",\"dataSlice\":{\"offset\":0,\"length\":0}}]}" \
    "$FORK_RPC_URL" 2>/dev/null || echo '{}')"

  report=""
  poll_rc=0
  report="$(python3 - "$resp" "$N_ACCOUNTS" "$N_PROGRAMS" "${ADDRS[@]}" <<'PYEOF'
import json, sys

resp = json.loads(sys.argv[1])
n_accounts, n_programs = int(sys.argv[2]), int(sys.argv[3])
addrs = sys.argv[4:]
vals = (resp.get("result") or {}).get("value")
if not isinstance(vals, list) or len(vals) != len(addrs):
  print(f"  RPC error or shape mismatch: {str(resp)[:200]}")
  sys.exit(1)

missing, bad = [], []
kinds = ["account"] * n_accounts + ["program"] * n_programs + ["guardian"]
for kind, addr, v in zip(kinds, addrs, vals):
  if v is None:
    missing.append(f"  missing   {kind:<8} {addr}")
  elif kind != "account" and not v.get("executable"):
    bad.append(f"  not-exec  {kind:<8} {addr}")
for line in missing + bad:
  print(line)
sys.exit(1 if (missing or bad) else 0)
PYEOF
)" || poll_rc=$?

  if [[ $poll_rc -eq 0 ]]; then
    echo "fork smoke PASS: $FORK_RPC_URL"
    echo "  accounts present : $N_ACCOUNTS"
    echo "  programs present : $N_PROGRAMS (executable)"
    echo "  guardian present : $GUARDIAN_PROGRAM (executable)"
    exit 0
  fi

  if ((SECONDS >= deadline)); then
    echo "fork smoke FAIL: timeout after ${FORK_SMOKE_TIMEOUT_SECS}s at $FORK_RPC_URL" >&2
    echo "$report"
    exit 1
  fi
  sleep 2
done
