# Belay — pinned stack (Task 1, 2026-12-05)

Generated once with `anchor init` (Anchor 1.0.2) and trimmed to the program-core
workspace. Program id generated ONCE and pinned; never regenerate.

## Program id

| Program | Id |
| --- | --- |
| guardian | `3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu` |

Pinned in `program/Anchor.toml`, `program/programs/guardian/src/lib.rs`
(`declare_id!`), and the build keypair `program/target/deploy/guardian-keypair.json`
(gitignored). The canonical keypair copy lives in the iCloud-encrypted store at
`~/Documents/secret/belay/belay-guardian-keypair.json`, with a symlink back at
`~/.config/solana/belay-guardian-keypair.json` (pubkey verified `3MndzZr…` =
the pinned id); after `anchor clean` / `cargo clean`
/ a fresh clone, restore it before building or anchor will auto-generate a new
keypair and fail the id-mismatch check (`anchor keys sync` would overwrite the
pinned id — never do that):

    cp ~/.config/solana/belay-guardian-keypair.json program/target/deploy/guardian-keypair.json

Publish path per S-7: this id, its upgrade authority and last-deploy
slot are published in the UI status line once deployed.

## Toolchain

| Component | Version |
| --- | --- |
| anchor-cli | 1.0.2 (via avm; pinned via `anchor_version = "1.0.2"` in program/Anchor.toml — the pin of record for the CLI since no official npm anchor-cli distribution exists, so root package.json carries no anchor entry; anchor-line TS deps, when they land in Task 2+, will be pinned exact there) |
| anchor-lang (crate) | 1.0.2 (pinned exact: `anchor-lang = "=1.0.2"`; Cargo.lock locks 1.0.2) |
| solana-cli / cargo-build-sbf | 3.1.10 (platform-tools v1.52, sbf rustc 1.89.0) |
| rustc (host) | 1.94.1 |
| node | 26.14.0 (native TS type stripping, no ts-node/tsx) |
| npm | workspace package manager (`[toolchain] package_manager = "npm"`) |

## Rust dependencies

| Crate | Version | Notes |
| --- | --- | --- |
| anchor-lang | 1.0.2 (pinned exact `"=1.0.2"`) | |
| phoenix-rise | 0.17.0 | `default-features = false, features = ["cpi"]` — default features (`api`, `sdk`, `ws`) pull RPC/decoder crates that require rustc ≥ 1.97, unsupported by the sbf toolchain (1.89.0); `cpi` alone is the on-chain line. The brief's `features = ["cpi"]` is honored; `default-features = false` is the mechanical addition that makes it build. |

## Test stack

| Component | Version | Notes |
| --- | --- | --- |
| phoenix-rise-litesvm-test | 0.17.0 (crates.io) | Fixture source: `test-fixtures/default-localnet.json`. Verified byte-identical (sha256 `20c1b873dae14b356ec0adf61ebf409f96e4a2948125ebf32a19c1347605f21f`) to the copy shipped in `@ellipsis-labs/rise` 0.13.0, which is what TS tests consume via `require.resolve`. |
| @ellipsis-labs/rise | 0.13.0 (npm) | Client-side typed SDK + ships the byte-identical `test-fixtures/default-localnet.json` |
| litesvm | ^1.6.3 (npm) | Test VM; real Phoenix binaries dumped from mainnet RPC into `.cache/binaries/` (gitignored, cached) |
| @solana/web3.js | ^1.98.4 (npm) | Test harness base |
| @solana/kit | 8.6.0 (npm, exact) | v0 transaction build/sign against litesvm 1.6.3 (kit-based API) |
| @coral-xyz/anchor | 0.32.1 (npm, exact) | TS client line, pinned exact per the anchor-line ruling; `BorshCoder` over the generated IDL. Note: anchor-cli is 1.0.2 while the latest npm `@coral-xyz/anchor` is 0.32.1 — the TS coder consumes the generated IDL JSON, which is the contract that carries version skew |
| Test runner | `node:test` | Native runner over Node 26 TS stripping — no mocha/ts-mocha/chai needed |

## Fixture / venue pins (from `default-localnet.json`, schemaVersion 1)

| Program | Id |
| --- | --- |
| Phoenix (phoenixEternal) | `EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih` |
| Hawkeye | `RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj` |
