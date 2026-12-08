# Belay Lab Fork — cloned production Phoenix state behind a tunnel

> **The demo environment.** This lab clones production Phoenix/Hawkeye/Flight state into a native agave 4.4.2 `solana-test-validator`, injects the guardian at genesis from its SBPFv3 build, and exposes a controllable oracle pusher so the venue tripwire can be exercised both ways. It is the environment every gate artifact in [`gates/evidence/`](gates/evidence/) was measured in. The parent [README](../../README.md) carries the product story; this file is the runbook.

**Contents:** [Validator version](#validator-version-supersession-measured-2026-12-0506) · [What runs where](#contents) · [Prerequisites](#prerequisites) · [Start (native)](#start--native-apple-silicon-lab-host-current-runbook) · [What is cloned](#what-is-cloned-citations-in-clone-accountssh) · [Oracle pusher](#oracle-pusher-task-13--the-g-7-instrument) · [Guardian deploy](#deploy-the-guardian-superseded--genesis-injected-see-provisionts) · [Health checks](#health-checks)

`solana-test-validator` **agave 4.4.2** (superseded from the 3.1.10 pin — see
"Validator version supersession" below), cloned from mainnet-beta: the Phoenix
Eternal, Hawkeye and Flight programs plus the production accounts the guardian's
delegated-order path reads — the SOL-PERP market/orderbook, the perp asset map
(the oracle surface), the global configuration (which carries the exchange-root
authority and the per-authority set the oracle update check reads) and the
**production collateral-transfer permission account**. The guardian program
(`3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu`) rides in at genesis from its
SBPFv3 build — see `program/DEPLOY.md`.

**This validator is a LAB environment.** It is labelled as a fork everywhere the
product surfaces it. It holds no real funds and nothing it runs broadcasts to
mainnet (clone reads are RPC GETs only).

## Validator version supersession (measured 2026-12-05/06)

The 3.1.10 pin is superseded: its loader refuses to execute the production
Phoenix/Hawkeye/Flight ELFs — they are SBPFv3-flagged with the pre-strict header
shape (`e_machine 247`, 3 program headers), and 3.1.10's sbpf (0.13.1) routes
V3 through the strict header parser, tombstoning every invocation as
`Program is not deployed` (agave 2.3.12 behaves the same; reproduced standalone
with solana-sbpf 0.11.1/0.13.1). agave 4.4.2 — mainnet's exact version —
executes the identical bytes (its sbpf 0.24.0 loads them as SBPFv3; verified
with a standalone probe and then live on the fork). Mainnet runs these programs
with SIMD-0178/0179/0189 (SBPFv3) INACTIVE — the fork clones that feature set
via `--clone-feature-set`, so execution parity is exact.

The 4.4.2 release lives at `~/.local/share/belay-fork/bin/solana-release-4.4.2/`
(downloaded from the official anza-xyz/agave v4.4.2 release, aarch64-apple-darwin).

## Contents

| File | Role |
| --- | --- |
| `clone-accounts.sh` | The clone list, single source of truth, every address cited (`check` = preflight against mainnet, `args` = validator args, `list` = addresses) |
| `Dockerfile` | (SUPERSEDED — 3.1.10 image; its loader cannot execute the production ELFs) Validator image pinned to the official Agave 3.1.10 release (sha256-verified download) |
| `docker-compose.yml` | (SUPERSEDED with the Dockerfile) Service: localhost-bound ports, named ledger volume, healthcheck, `restart: unless-stopped`, seccomp note |
| `docker-entrypoint.sh` | (SUPERSEDED with the Dockerfile) Assembles validator args from `clone-accounts.sh`, requires `FORK_MAINNET_RPC_URL` |
| `smoke.sh` | The fork test: polls `getMultipleAccounts` for every cloned account + program + the deployed guardian; exit 0 only when ALL present |

## Image pin (SUPERSEDED — see "Validator version supersession")

The 3.1.10 Docker image pin below is tombstoned: that release's loader cannot
execute the production ELFs the fork exists to run (see supersession section).
The fork now runs the **native agave 4.4.2 release** at
`~/.local/share/belay-fork/bin/solana-release-4.4.2/`. Historical record:

- `https://github.com/anza-xyz/agave/releases/download/v3.1.10/solana-release-x86_64-unknown-linux-gnu.tar.bz2`
- sha256 `a7205ff29bcf0f7199740225ecae2b85a28ea9668892d5ec21bd9749882984a1` (verified inside the Dockerfile build)
- Base: `debian:12-slim` pinned to the **linux/amd64 child manifest**
  `sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f`
  (the multi-arch index digest resolves platform-dependently and would build
  arm64 on an Apple Silicon host)
- Matched solana-cli 3.1.10 (program/VERSIONS.md toolchain pin — the BUILD
  toolchain pin stands for anchor builds; the RUNTIME version is a fork-side
  choice, superseded here).

## Which way to run (SUPERSEDED 2026-12-06 — native 4.4.2 is the only supported path)

The 2026-12-05 measurement below stands as history (3.1.x io_uring/AVX gates
made the Docker path impossible on this Mac), and the newer finding removes the
question entirely: no 3.1.x runtime — Docker or native — executes the production
ELFs (loader-level, not host-level). The fork is native agave 4.4.2.

1. **io_uring on Linux** (unconditional assert, no flag — `fs/src/dirs.rs` at
   v3.1.10). Docker's DEFAULT seccomp profile returns ENOSYS for io_uring
   syscalls, so the container must run `seccomp=unconfined` (compose sets it).
   The colima **vz** VM kernel also lacks io_uring entirely.
2. **AVX on x86_64** (agave release binaries refuse without it). Rosetta and
   qemu-TCG both expose no AVX, and Agave 3.1.10 ships **no linux-aarch64**
   release — so the amd64 image cannot run on Apple Silicon at all.

Therefore (2026-12-05 conclusion, superseded by the 4.4.2 finding):

- ~~x86_64 Linux host: Docker compose path~~ — tombstoned (see supersession).
- **Apple Silicon macOS (this lab host): native agave 4.4.2** — the current path.

## Prerequisites

1. Native agave 4.4.2 at `~/.local/share/belay-fork/bin/solana-release-4.4.2/`
   (anza-xyz/agave v4.4.2 release). The host solana-cli stays 3.1.10 for
   builds/CLI reads (VERSIONS.md); the fork's RUNTIME is the 4.4.2 binary.
2. A mainnet RPC URL for the clone reads. The scripts read it from
   `FORK_MAINNET_RPC_URL` and never hardcode a key or default endpoint. House
   convention: repo-root `.env` symlinked to `~/Documents/secret/belay/.env`
   (the secret store; RECTOR places the Helius URL there). If `.env` does not
   exist yet:

   ```
   cp .env.example .env   # then set FORK_MAINNET_RPC_URL=<your Helius URL>
   ```

## Start — native (Apple Silicon lab host, current runbook)

One-time provisioning (generates the oracle authority keypair into the secret
store and every genesis account override, including the patched global
configuration and the SBPFv3 guardian):

```
FORK_MAINNET_RPC_URL=<your mainnet RPC> \
  node --experimental-strip-types infra/fork/pyth-pusher/provision.ts
```

Boot (from `infra/fork/`; the 4.4.2 binary, the clone list EXCLUDING the perp
asset map / global configuration / the three programs / the guardian — those
ride in as genesis account overrides, see below — and `--clone-feature-set`
for mainnet execution parity):

```
V=~/.local/share/belay-fork/bin/solana-release-4.4.2/bin
set -a; source ../../.env; set +a   # FORK_MAINNET_RPC_URL — no endpoint is hardcoded here
ARGS=$(./clone-accounts.sh args | tr ' ' '\n' | \
  grep -v -e '^2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC$' \
          -e '^2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ$' \
          -e '^EVhkquLbfm5rDRXtZu9FoyDSXX5mYq2EYU6yD8zfKEqM$' \
          -e '^--clone-upgradeable-program$' \
          -e '^EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih$' \
          -e '^RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj$' \
          -e '^F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W$' | tr '\n' ' ')
rm -rf ~/.local/share/belay-fork/ledger   # genesis args apply only on a fresh ledger
rm -f  ~/.local/share/belay-fork/pusher-control.json   # control SURVIVES ledger wipes — fresh boot must not inherit a stale state:stopped (measured 2026-12-06 rehearsal)
nohup $V/solana-test-validator \
  --ledger ~/.local/share/belay-fork/ledger \
  --url "$FORK_MAINNET_RPC_URL" \
  $ARGS \
  --clone-feature-set \
  --account-dir ~/.local/share/belay-fork/accounts \
  --rpc-port 8899 --faucet-port 9900 \
  > ~/.local/share/belay-fork/fork.log 2>&1 & disown
```

`--account-dir` loads every file provision.ts wrote (each file carries its own
pubkey, so a regenerated oracle keypair needs NO boot-block edits — addresses
are never hardcoded here). The dir must contain ONLY provision.ts outputs.

Measured reasons behind the arg shape (2026-12-05/06):

- `--account` LOSES the ordering fight against `--clone` for the same address
  (measured on both 3.1.10 and 4.4.2), so the map and the global configuration
  must not be cloned — their (patched) bytes come from the provision files.
- agave's genesis program loaders (`--clone-upgradeable-program` AND
  `--upgradeable-program`) write programdata with deployment slot 0 on 3.1.10
  → every invocation fails `Program is not deployed`; byte-faithful account
  overrides with the slot rewritten to 1 are the fix.
- `--clone-feature-set` mirrors mainnet's feature state (SBPFv3 INACTIVE —
  exactly mainnet's state — yet production v3-flagged ELFs execute, proven live).

- Log: `~/.local/share/belay-fork/fork.log`; ledger:
  `~/.local/share/belay-fork/ledger` (the lab's only state).
- Funding after each fresh boot (genesis resets balances):
  `solana airdrop 100 <operator> && solana airdrop 2 <oracle-authority> --url http://127.0.0.1:8899`.
- Keep-alive through judging (2026-12-15 23:59 UTC): `nohup … & disown`
  survives the terminal; for reboot survival install a launchd plist (e.g.
  `~/Library/LaunchAgents/dev.rectorspace.belay-fork.plist` carrying the same
  ProgramArguments as the boot block above) and
  `launchctl bootstrap gui/$UID ~/Library/LaunchAgents/dev.rectorspace.belay-fork.plist`. The ledger persists across restarts —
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

## Oracle pusher (Task 13 — the G-7 instrument)

`infra/fork/pyth-pusher/` holds the controllable oracle publisher: it pushes
fresh publish slots (constant price) into the perp asset map's SOL entry every
1 s via Phoenix's `updateOraclePricesWithOrdering`, signed by the
**operator-held oracle authority** (`~/Documents/secret/belay/
belay-fork-oracle-authority.json`, generated by provision.ts — never committed).

- **Fresh-ledger funding (measured 2026-12-06):** the oracle authority is the
  pusher's FEE PAYER, and a fresh ledger leaves it at 0 lamports — every
  publish then times out unconfirmed and the map slot stays frozen at 0 with
  the pusher alive. After any reboot, fund it once from the faucet (≈1 SOL)
  and confirm `control.sh status` shows `last_published_slot` ADVANCING (two
  reads a few seconds apart) before any gate run.
- **Pusher control state (measured 2026-12-06 rehearsal):** the wiped ledger
  does NOT reset the pusher — `pusher-control.json` sits beside it and a
  fresh boot inherits the previous run's `state: stopped` with a frozen slot.
  After boot + funding: `control.sh resume`, then re-read `status` twice and
  only proceed when `last_published_slot` advances.
- **CLI flag (4.4.2, measured):** resolving an address from a keypair file
  needs the flag form — `solana address -k <path>`; the positional
  `solana address <path>` errors out.
- The permission chain is lab-owned end to end: the provisioned config sets
  `currentAuthorities.oracleAuthority` := the operator oracle key, and the
  permission account is `PDA(["permission", <oracleAuthority>, <oracle key>])`
  with the oracle bit — every key in the chain is operator-held.
- The provisioned config also re-points `currentAuthorities.riskAuthority`
  (offset 72) from the production Ellipsis key (`8wTcJdg4…`, unholdable on the
  fork; the venue gates collateral deposits on it) to the secret-store
  RISK-AUTHORITY keypair (`~/Documents/secret/belay/risk-authority.json`,
  pubkey `EWkau9nraAR3PeXKXv1s9on3acg1h1rAadTvpWoU3HnH`) — loaded via
  `FORK_RISK_AUTHORITY_KEYPAIR` (absolute path), fail-closed if unset or
  missing; the persisted file makes the authority reproducible across
  rebuilds. Field patch only: the genesis-override file count stayed ELEVEN
  for this patch — leg-5 (2026-12-07) added the TWELFTH override, the
  spline-collection 8→1 maker genesis replacement (`spline-collection.json`).
- Control: `infra/fork/pyth-pusher/control.sh stop | resume | status` — writes
  `~/.local/share/belay-fork/pusher-control.json`
  (`{state, last_published_slot, pid, …}`), which Task 14's gate script and
  Plan 2 read. Stopped = frozen publish slot = the venue tripwire fires (G-7
  stopped leg); resumed = fresh slots = orders land.
- Tests: `ORACLE_PUSHER_KEYPAIR=… node --test infra/fork/pyth-pusher/pusher.test.ts`
  — `publishes_and_advances_publish_time`, `stop_freezes_publish_time`,
  `resume_restarts`, run LIVE against the fork; they leave the pusher running
  and resumed.
- Run the pusher detached: `ORACLE_PUSHER_KEYPAIR=… nohup node
  --experimental-strip-types infra/fork/pyth-pusher/pusher.ts >
  ~/.local/share/belay-fork/pusher.log 2>&1 & disown` (log: pusher.log).

## Deploy the guardian (SUPERSEDED — genesis-injected, see provision.ts)

The guardian rides in at genesis from its **SBPFv3 build** (4.4.2 toolchain
`cargo-build-sbf --arch v3` → `program/target/deploy/guardian.so`, emitted as
`--account` overrides by `provision.ts`). Two measured reasons this replaced
the CLI deploy:

- agave 4.x REJECTS the v0 ELF at deploy (`sbpf_version … not enabled` /
  `invalid file header` — v0 deployment is discontinued) while v3-flagged
  production ELFs execute fine on the same validator;
- SIMD-0178/0179/0189 (SBPFv3) is inactive on mainnet and on this fork, so
  fresh v3 DEPLOYS are rejected too — genesis injection bypasses deploy-time
  validation and reproduces mainnet's byte-exact behavior (production programs
  ride in the same way).

Rebuild + re-provision after program changes: build with the 4.4.2 toolchain
`cargo-build-sbf --arch v3 --sbf-out-dir target/deploy`, then re-run
`provision.ts` and reboot the fork (fresh ledger). The program id and upgrade
authority are unchanged — the pinned keypair stays the upgrade authority in the
injected programdata. `smoke.sh` turns fully green once every override is
present (the guardian leg of the poll is the last to pass).

## Health checks

```
./smoke.sh                             # exit 0 = fork RPC live, every clone + guardian present
solana cluster-version -u http://127.0.0.1:8899
docker compose ps                      # (docker path — SUPERSEDED, native 4.4.2)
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
# docker path (SUPERSEDED — native 4.4.2 is the fork)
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
