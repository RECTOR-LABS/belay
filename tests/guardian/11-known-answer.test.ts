// Task 11: the SPEC-BE §5.4 known-answer spine, CONSOLIDATED. Every §5.4
// scenario row and every S-9 negative has ONE named owning test in 02–10 —
// the full row → test mapping is program/TEST-COUNTS.md. This module IMPORTS
// the owning test modules, so one runner file executes the whole spine with
// zero duplicated test bodies (the consolidation mechanism per the rulings
// §C fan-out: `npm test` runs this file; per-file direct runs still work).
//
// Rows that had NO owning test were wired into their DOMAIN files, not here:
// - 09 `daily_loss_crossed_toggle_off_sends_no_close` — §5.4 "D crosses the
//   limit with auto-close off": the no-close leg (FR-04).
// - 10 `forged_snapshot_data_aborts` — §3.14's own S-4 check (the
//   snapshot-equity auth row in the path matrix).
//
// This file adds the S-4 fixture-binary acceptance proof (rulings §C): each
// committed fixture blob must reproduce bit-for-bit from its committed Rust
// source.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strictEqual } from "node:assert";
import test from "node:test";

import "./02-harness.test.ts";
import "./03-delegate.test.ts";
import "./04-owner-transitions.test.ts";
import "./05-order-bounds.test.ts";
import "./06-baseline.test.ts";
import "./07-tripwire.test.ts";
import "./08-exits.test.ts";
import "./09-trip-close.test.ts";
import "./10-cpi-auth.test.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

// The S-4 keystone acceptance (rulings §C): the negative suite in 10 runs on
// four committed .so blobs. A blob nobody can reproduce is an audit flag —
// each must rebuild from its committed crate to the exact committed bytes.
// `cargo build-sbf` is deterministic for these no_std crates (no timestamps,
// no allocator, pinned platform-tools), so sha256(build output) pins the
// provenance chain source → blob → deployed binary.
const FIXTURES = [
  { crate: "forger", bytes: 1264 },
  { crate: "invoker", bytes: 1336 },
  { crate: "responder", bytes: 1288 },
  { crate: "silent", bytes: 904 },
];

test("fixture binaries reproduce from committed source — sha256(build output) equals the committed blob (S-4 keystone acceptance)", () => {
  for (const { crate, bytes } of FIXTURES) {
    const source = path.join(here, crate, "src", "lib.rs");
    strictEqual(existsSync(source), true, `${crate}: committed Rust source missing`);
    const blob = path.join(here, "fixtures", `${crate}.so`);
    strictEqual(readFileSync(blob).length, bytes, `${crate}: committed blob size drifted`);
    const outDir = path.join(here, crate, "target", "acceptance");
    const built = spawnSync(
      "cargo",
      ["build-sbf", "--manifest-path", path.join(here, crate, "Cargo.toml"), "--sbf-out-dir", outDir],
      { stdio: "pipe", encoding: "utf8" },
    );
    strictEqual(built.status, 0, `${crate}: cargo build-sbf failed\n${built.stderr}`);
    strictEqual(
      createHash("sha256").update(readFileSync(path.join(outDir, `${crate}.so`))).digest("hex"),
      createHash("sha256").update(readFileSync(blob)).digest("hex"),
      `${crate}: rebuilt .so differs from the committed blob`,
    );
  }
});
