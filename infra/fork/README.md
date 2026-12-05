# Belay Lab Fork — cloned production Phoenix state behind a tunnel

`solana-test-validator` pinned to Agave 3.1.10, cloned from mainnet-beta: the
Phoenix Eternal, Hawkeye and Flight programs plus the production accounts the
guardian's delegated-order path reads — the SOL-PERP market/orderbook, the perp
asset map (the oracle surface), the global configuration (which carries the
exchange-root authority) and the **production collateral-transfer permission
account**. The guardian program
(`3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu`) is deployed on top — see
`program/DEPLOY.md`.

**This validator is a LAB environment.** It is labelled as a fork everywhere the
product surfaces it. It holds no real funds and nothing it runs broadcasts to
mainnet (clone reads are RPC GETs only).

## Contents

| File | Role |
| --- | --- |
| `clone-accounts.sh` | The clone list, single source of truth, every address cited (`check` = preflight against mainnet, `args` = validator args, `list` = addresses) |
| `Dockerfile` | Validator image pinned to the official Agave 3.1.10 release (sha256-verified download) |
| `docker-compose.yml` | Service: localhost-bound ports, named ledger volume, healthcheck, `restart: unless-stopped`, seccomp note |
| `docker-entrypoint.sh` | Assembles validator args from `clone-accounts.sh`, requires `FORK_MAINNET_RPC_URL` |
| `smoke.sh` | The fork test: polls `getMultipleAccounts` for every cloned account + program + the deployed guardian; exit 0 only when ALL present |

## Image pin

Built from the official Anza release binary (not a third-party image):

- `https://github.com/anza-xyz/agave/releases/download/v3.1.10/solana-release-x86_64-unknown-linux-gnu.tar.bz2`
- sha256 `a7205ff29bcf0f7199740225ecae2b85a28ea9668892d5ec21bd9749882984a1` (verified inside the Dockerfile build)
- Base: `debian:12-slim` pinned to the **linux/amd64 child manifest**
  `sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f`
  (the multi-arch index digest resolves platform-dependently and would build
  arm64 on an Apple Silicon host)
- Matches solana-cli 3.1.10 (program/VERSIONS.md toolchain pin).

## Which way to run (measured 2026-12-05 on the lab Mac)

Agave 3.1.x hard-asserts two host capabilities:

1. **io_uring on Linux** (unconditional assert, no flag — `fs/src/dirs.rs` at
   v3.1.10). Docker's DEFAULT seccomp profile returns ENOSYS for io_uring
   syscalls, so the container must run `seccomp=unconfined` (compose sets it).
   The colima **vz** VM kernel also lacks io_uring entirely.
2. **AVX on x86_64** (agave release binaries refuse without it). Rosetta and
   qemu-TCG both expose no AVX, and Agave 3.1.10 ships **no linux-aarch64**
   release — so the amd64 image cannot run on Apple Silicon at all.

Therefore:

- **x86_64 Linux host (or Rosetta-capable x86 Mac): Docker compose path.**
- **Apple Silicon macOS (this lab host): native path** with the pinned
  solana-cli 3.1.10 (aarch64-apple-darwin — already installed, VERSIONS.md),
  using the SAME clone list and flags.

## Prerequisites

1. Docker + compose v2 (x86 path) or solana-cli 3.1.10 (native path).
2. A mainnet RPC URL for the clone reads. The scripts read it from
   `FORK_MAINNET_RPC_URL` and never hardcode a key or default endpoint. House
   convention: repo-root `.env` symlinked to `~/Documents/secret/belay/.env`
   (the secret store; RECTOR places the Helius URL there). If `.env` does not
   exist yet:

   ```
   cp .env.example .env   # then set FORK_MAINNET_RPC_URL=<your Helius URL>
   ```

## Start — Docker compose (x86_64 Linux hosts)

Run from `infra/fork/`:

```
./clone-accounts.sh check          # preflight: every clone source present on mainnet
docker build --platform linux/amd64 -t belay-fork-validator:agave-v3.1.10 .
docker compose --env-file ../../.env up -d
```

Ports (all bound to localhost only): 8899 JSON RPC, 8900 RPC websocket,
9900 airdrop faucet (operator funding, `program/DEPLOY.md`). The first boot
clones ~3 MB of accounts plus the three program binaries, then serves RPC;
`docker compose ps` shows the healthcheck going healthy.

## Start — native (Apple Silicon lab host, current runbook)

Run from `infra/fork/`:

```
set -a; source ../../.env; set +a   # FORK_MAINNET_RPC_URL
./clone-accounts.sh check           # preflight
mkdir -p ~/.local/share/belay-fork
ARGS=$(./clone-accounts.sh args)
nohup solana-test-validator \
  --ledger ~/.local/share/belay-fork/ledger \
  --url "$FORK_MAINNET_RPC_URL" \
  $ARGS \
  --rpc-port 8899 --faucet-port 9900 \
  > ~/.local/share/belay-fork/fork.log 2>&1 & disown
```

- Log: `~/.local/share/belay-fork/fork.log`; ledger:
  `~/.local/share/belay-fork/ledger` (the lab's only state).
- Boot is fast natively (~seconds to healthy; the Docker path under emulation
  never got that far — see above).
- Keep-alive through judging (2026-12-15 23:59 UTC): `nohup … & disown`
  survives the terminal; for reboot survival install a launchd job with the
  same ProgramArguments (`launchctl bootstrap gui/$UID ~/Library/LaunchAgents/
  dev.rectorspace.belay-fork.plist`). The ledger persists across restarts —
  a restarted validator prints `--clone argument ignored, ledger already
  exists` and keeps the cloned + fork-local state (re-clone = delete the
  ledger dir; destroys fork-local trader/policy state too).
- **UTC-rollover capability (note for Task 14, per rulings §B.1):** the ledger
  persists across validator restarts, so a pre-midnight policy snapshot can be
  seeded, the fork stopped, the ledger directory copied (backup/restore =
  stop ▸ swap dir ▸ start). Choosing the restart-vs-snapshot approach for
  G-2/G-6 pre-seeding is Task 14's call; the fork does not assume LiteSVM
  clock control (wall-clock agave).

## What is cloned (citations in `clone-accounts.sh`)

- **Programs** (`--clone-upgradeable-program`): Phoenix Eternal
  `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`, Hawkeye
  `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj`, Flight
  `F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W`.
- **Phoenix state**: global configuration, perp asset map (the oracle surface
  per rulings A10), global vault, withdraw queue, global trader index, active
  trader buffer, SOL-PERP market/orderbook `71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2`
  + spline, PhUSD canonical collateral mint, USDC mint.
- **Permissions (G-3 critical)**: the production permission account
  `J1sGrEMLTyvRHjqcYTJ6jscpvN2J4hc6t9HXZW4LVZhb` (PDA
  `["permission", GPgADQ…, flight CTA]` on Phoenix, flags `0x8000`; Task 9
  Probe-0 readback) and the exchange root authority
  `GPgADQrhzGoUgLqxsZMKvSpwcLaJFVTq6gEixKhmcwpm` (system account; also carried
  in the cloned GlobalConfiguration). Without the permission account, G-3 on
  the fork re-hits `Authorized collateral transfer permission is not granted to
  signer`.
- **Exchange-root note**: the rulings §C Task-12 line names the FIXTURE root
  `CFupopDymBDnia6zh8vRxY6oKJp8WPaKahv4ooFebyEw` (the fixture's deterministic
  payer, seed `rise-sdk-localnet-v1-payer`). The fork clones production state,
  whose root authority is `GPgADQ…` (Probe-0 CONFIRMED + live snapshot
  `currentAuthorities.rootAuthority`, read 2026-12-05) — that is what is
  cloned, and the permission account's parent matches it.
- **Not clonable** (ABSENT on mainnet — PDAs that only sign, no account):
  flight CTA `Hy4AQXWUqWEqZiZK5w1Es1gr2LNNdMyA4fLvWrKm2xu1`, Phoenix log
  authority. They derive identically on the fork (same program ids).
- **Created on the fork, not cloned** (gate-runner setup after boot, Task 14):
  demo trader account + ATA, builder registration (Flight `register_builder`),
  policy + baseline snapshots. Flight's global state PDA is initialized
  once with Flight `global:init` if a gate path needs it.

Measured clone sizes (mainnet getMultipleAccounts 2026-12-05; fork verified
byte-space identical after boot): perp asset map 1,622,064 B, SOL-PERP
market/orderbook 1,185,216 B, withdraw queue 213,136 B, active trader buffer
82,904 B, global trader index 28,704 B, permission 168 B — no size workaround
needed on agave 3.1.10.

## Deploy the guardian

`program/DEPLOY.md` — operator keypair (separate from the program keypair!),
faucet/genesis funding, `solana program deploy`, upgrade-authority notes.
After deploy, `smoke.sh` turns fully green (the guardian leg of the poll is
the last to pass).

## Health checks

```
./smoke.sh                             # exit 0 = fork RPC live, every clone + guardian present
solana cluster-version -u http://127.0.0.1:8899
docker compose ps                      # (docker path) healthcheck status
tail ~/.local/share/belay-fork/fork.log   # (native path) validator log
```

`smoke.sh` env: `FORK_RPC_URL` (default `http://127.0.0.1:8899`),
`FORK_SMOKE_TIMEOUT_SECS` (default 300). Pre-deploy it FAILs with exactly one
missing line (`guardian …`) — expected until `program/DEPLOY.md` step 3 runs.

## Tunnel (operator action — cloudflared default)

The tunnel is RECTOR's action end to end (Cloudflare account + rectorspace.com
DNS are his; ADR-13, DR-2). The steps below are the documented default — do not
run them from CI or an agent session. Suggested lab hostname:
`belay-fork.rectorspace.com` (any lab subdomain works; Tasks 13–14 and Plan 2
consume the resulting URL as `FORK_RPC_URL`).

```
# 1. Authenticate (browser flow)
cloudflared tunnel login

# 2. Create + route the tunnel (RECTOR's Cloudflare account owns DNS)
cloudflared tunnel create belay-fork
cloudflared tunnel route dns belay-fork belay-fork.rectorspace.com

# 3. Ingress: proxy to the validator's localhost port
cat > ~/.cloudflared/belay-fork.json <<'EOF'
{
  "tunnel": "<TUNNEL-UUID>",
  "credentials-file": "<HOME>/.cloudflared/<TUNNEL-UUID>.json",
  "ingress": [
    { "hostname": "belay-fork.rectorspace.com", "service": "http://localhost:8899" },
    { "service": "http_status:404" }
  ]
}
EOF

# 4. Run (foreground test, then as a service for the judging window)
cloudflared tunnel --config ~/.cloudflared/belay-fork.json run belay-fork
cloudflared service install   # launchd service (macOS)
```

Verify from outside: `FORK_RPC_URL=https://belay-fork.rectorspace.com ./smoke.sh`.

## Teardown

```
# docker path
docker compose down        # stop + remove container; ledger volume KEPT
docker compose down -v     # destroy everything including the cloned ledger
docker rmi belay-fork-validator:agave-v3.1.10

# native path
pkill -f 'solana-test-validator --ledger .*belay-fork'
rm -rf ~/.local/share/belay-fork   # destroys the cloned ledger
```

## Troubleshooting

- **Boot fails cloning an account** — preflight first
  (`clone-accounts.sh check`); rate-limited or filtered RPC is the usual cause
  (getAccountInfo with full base64 data must be allowed). Retry with a
  stronger RPC URL in `.env`. Measured 2026-12-05: all 12 accounts clone
  fine; the largest (perp asset map 1.62 MB, SOL-PERP market 1.19 MB) present
  no size issue on agave 3.1.10.
- **`--clone` silently ignored** — the ledger already has state; clone args
  apply at genesis only. Wipe the ledger (docker: `down -v`; native: delete
  the ledger dir) to re-clone.
- **Docker on Apple Silicon** — measured dead end: agave 3.1 release binaries
  are AVX-gated (Rosetta/qemu expose no AVX) and there is no linux-aarch64
  release; the colima vz VM kernel additionally lacks io_uring. Use the
  native path there.
- **Docker exits at startup with `io_uring NOT supported`** — the container is
  running under a seccomp profile that masks io_uring; compose sets
  `seccomp=unconfined` for exactly this reason. Bare `docker run` needs
  `--security-opt seccomp=unconfined`.
- **Port conflicts** — 8899/8900/9900 are the classic localnet ports; stop any
  native `solana-test-validator` (or a prior fork instance) before starting.
