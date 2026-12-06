# Guardian Deployment — lab fork (this document) vs mainnet (D-4, not covered)

Deploys the guardian program
`3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu` onto the **lab fork**
(`infra/fork/README.md`). This path never touches mainnet: the fork is a local
native `solana-test-validator` (agave 4.4.2 — the former Docker 3.1.10 line is
superseded, see the fork README's "Validator version supersession"); deploying,
funding and airdropping there is all lab-local.

**SUPERSEDED for the lab fork (2026-12-06):** the guardian is no longer CLI-
deployed there — agave 4.x rejects the v0 ELF at deploy and fresh v3 deploys
while SIMD-0189 is inactive. The guardian rides in at genesis from the
4.4.2-toolchain `cargo-build-sbf --arch v3` build via
`infra/fork/pyth-pusher/provision.ts` (fork README "Deploy the guardian").
The CLI deploy steps below remain valid for any agave 2.3-era localnet and for
the MAINNET publish decision (D-4).

The MAINNET publish is decision D-4 (stretch): that goes through the Squads
multisig and is RECTOR's call — it is NOT covered by this document.

## Prerequisites

1. Fork running and healthy: `infra/fork/README.md` ("Start"), then
   `infra/fork/smoke.sh` — everything except the guardian leg green (the
   guardian account appears after this deploy).
2. Program built: from `program/`, `anchor build` (or reuse
   `program/target/deploy/guardian.so` from the latest build). Building on a
   fresh clone first requires the keypair restore in the next step.
3. solana-cli 3.1.10 on the operator host (program/VERSIONS.md).

## Deploy

The **operator** (tx payer) and the **program id / upgrade authority** are
DIFFERENT keys. The program address must have NO account on the fork — an
airdrop to it creates a system account there and deploy refuses with
`Account ... is not an upgradeable program or already in use` (measured). If
that happens, drain it (see Troubleshooting).

```
export FORK_RPC_URL=http://127.0.0.1:8899
solana cluster-version -u $FORK_RPC_URL          # sanity: fork reachable

# 1. Restore the pinned program keypair (never regenerate — VERSIONS.md):
cp ~/.config/solana/belay-guardian-keypair.json program/target/deploy/guardian-keypair.json
solana-keygen pubkey program/target/deploy/guardian-keypair.json
#   must print 3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu

# 2. Fund the OPERATOR (any fresh keypair; NOT the program keypair):
OP=~/.local/share/belay-fork/operator-keypair.json
[ -f $OP ] || solana-keygen new -o $OP --no-bip39-passphrase --force
solana airdrop 10 $(solana-keygen pubkey $OP) --url $FORK_RPC_URL
#   (the test-validator genesis also funds the host's default CLI keypair with
#   500 SOL — ~/.config/solana/id.json works as the payer too)

# 3. Deploy — operator pays, pinned keypair is program id AND upgrade authority:
solana program deploy program/target/deploy/guardian.so \
  --url $FORK_RPC_URL \
  --keypair $OP \
  --program-id ~/.config/solana/belay-guardian-keypair.json \
  --upgrade-authority ~/.config/solana/belay-guardian-keypair.json

# 4. Verify + smoke:
solana program show 3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu --url $FORK_RPC_URL
infra/fork/smoke.sh    # PASS: cloned accounts + programs + deployed guardian
```

Measured on the lab fork 2026-12-05: deploy cost 3.07568664 SOL (441,736-byte
program data), authority `3MndzZr…` (the pinned keypair itself).

### Builder-authority swap (trip_close — any non-fork build)

`trip_close.rs`'s `BUILDER_AUTHORITY` constant is compiled into the ELF and
pins the ONLY builder an auto-close may pay (S-5 identity leg: the passed
builder authority must EQUAL the constant or the close legs abort). The
committed value is the TEST FIXTURE's stand-in (`4aGbsgmM…`); the fork keeps
it because the fixture registers that exact key as its builder (G-3). Before
any build meant for a real deployment (D-4), swap the constant FIRST:

1. Replace the pubkey in
   `program/programs/guardian/src/instructions/trip_close.rs`
   (`BUILDER_AUTHORITY`) with the product builder authority.
2. `anchor build` from `program/` (the ELF changes), then re-run the deploy
   step above — reuses the program account, no second rent.
3. Register that authority on the target venue before any auto-close can
   land (Phoenix `register_builder`, exchange-wide 100 bp cap; fork-side
   precedent: `infra/fork/gates/trip-close.ts` `global:init` +
   `register_builder 100`). The close re-derives the builder-state PDA from
   the constant, so an unregistered/mismatched builder aborts fail-closed.
4. Fork artifacts stay as-is: `infra/fork/gates/common.ts`
   (`BUILDER_AUTHORITY`) and the fixture registration keep the stand-in.

## Troubleshooting

- **`Account 3Mndz… is not an upgradeable program or already in use`** — the
  program address was funded (e.g. by airdropping the operator funds to it).
  Drain it and the empty account vanishes:

  ```
  OP=~/.local/share/belay-fork/operator-keypair.json
  KP=~/.config/solana/belay-guardian-keypair.json
  solana transfer --from $KP --fee-payer $OP \
    $(solana-keygen pubkey $OP) ALL --url $FORK_RPC_URL
  ```

## Upgrade authority

- The upgrade authority is the pinned guardian keypair
  (`~/Documents/secret/belay/belay-guardian-keypair.json`, symlinked at
  `~/.config/solana/belay-guardian-keypair.json`). Upgrades re-run step 3 with
  the same `--upgrade-authority` (the loader reuses the account, no rent is
  paid twice; close leftover buffers with `solana program close --buffers`).
- Never regenerate the keypair or run `anchor keys sync` — that would move the
  program id off the pin (VERSIONS.md).
- Publish duty (S-7): once deployed, the UI status line carries the program id,
  its upgrade authority and the last-deploy slot — keep that triple in sync on
  every redeploy.
- Losing the keypair freezes the program permanently (upgradeable programs
  without an authority cannot be upgraded or closed). The canonical copy lives
  in the iCloud-encrypted secret store; `~/.config/solana/` holds a symlink.
