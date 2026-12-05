#!/usr/bin/env bash
# Gate evidence runner (Task 14) — G-1..G-7 against the labelled lab fork.
#
# Exits 0 ONLY when: every executed gate passed AND all seven evidence files
# exist (infra/fork/gates/evidence/g{1..7}.json). Each gate script writes its
# own evidence file and fails closed; this runner never marks a gate itself.
#
# Selection:
#   (default)        the BASELINE-INDEPENDENT gates: G-1, G-4, G-5 — safe to
#                    run any time against the live fork.
#   --only g1,g4,g5  exactly the named gates (lowercase, comma-separated).
#   --all            all seven.
# The baseline-gated gates (G-2/G-3/G-6/G-7) run in the TIMED session
# (§B.1: arm + snapshot pre-midnight → post-midnight promote → gates after
# 00:00:01 UTC); each fail-closes with the missing staging item when the
# pre-seed is absent. Env: FORK_RPC_URL (default http://127.0.0.1:8899);
# the timed gates additionally need GATE_OWNER / GATE_AGENT_KEYPAIR.
#
# Usage: infra/fork/gates/run-gates.sh [--only g1,g4,g5 | --all]
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EVIDENCE_DIR="$SCRIPT_DIR/evidence"
ALL_GATES="g1 g2 g3 g4 g5 g6 g7"
BASELINE_INDEPENDENT="g1 g4 g5"

selected="$BASELINE_INDEPENDENT"
case "${1:-}" in
  "") ;;
  --only)
    selected="${2:-}"
    [ -n "$selected" ] || { echo "usage: run-gates.sh --only g1,g4,g5" >&2; exit 2; }
    selected="${selected// /}"
    ;;
  --all) selected="$ALL_GATES" ;;
  *) echo "usage: run-gates.sh [--only g1,g4,g5 | --all]" >&2; exit 2 ;;
esac

# Fork preflight: the runner refuses to start against a dead or undeployed fork.
if ! curl -sf -m 5 -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "${FORK_RPC_URL:-http://127.0.0.1:8899}" >/dev/null; then
  echo "run-gates: fork unreachable at ${FORK_RPC_URL:-http://127.0.0.1:8899} — boot per infra/fork/README.md (native 4.4.2 path)" >&2
  exit 1
fi

mkdir -p "$EVIDENCE_DIR"
failed=0
for gate in $selected; do
  script="$SCRIPT_DIR/$gate.ts"
  if [ ! -f "$script" ]; then
    echo "run-gates: no script for $gate" >&2
    failed=1
    continue
  fi
  echo "=== $gate ==="
  if node --experimental-strip-types "$script"; then
    :
  else
    echo "run-gates: $gate FAILED" >&2
    failed=1
  fi
done

# All-present check: seven evidence files must exist regardless of selection
# (the pre-created pending placeholders cover the unexecuted timed gates).
missing=0
for gate in $ALL_GATES; do
  [ -f "$EVIDENCE_DIR/$gate.json" ] || { echo "run-gates: evidence missing: $gate.json" >&2; missing=1; }
done

if [ "$failed" -ne 0 ] || [ "$missing" -ne 0 ]; then
  echo "run-gates: FAIL" >&2
  exit 1
fi
echo "run-gates: all executed gates passed; evidence complete in $EVIDENCE_DIR"
