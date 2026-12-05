#!/bin/sh
# Builds the four S-4 fixture binaries from their committed crates
# (../forger, ../invoker, ../responder, ../silent) and refreshes the
# committed blobs ./forger.so ./invoker.so ./responder.so ./silent.so.
#
# The builds are reproducible: sha256(output) MUST equal the committed
# blob — tests/guardian/11-known-answer.test.ts asserts exactly that (the
# S-4 keystone acceptance, rulings §C). Run after editing any fixture's
# src/lib.rs; the same edit must land in 11's recorded hashes.
set -e
cd "$(dirname "$0")"
for crate in forger invoker responder silent; do
  cargo build-sbf --manifest-path "$crate/Cargo.toml" --sbf-out-dir "$crate/target/fixture-out" >/dev/null
  cp "$crate/target/fixture-out/$crate.so" "$crate.so"
  shasum -a 256 "$crate.so"
done
