// tests/be/01-scaffold.test.ts — Task 1 contract tests: env() fails fast on
// missing var NAMES (SPEC-BE §1), /api/health returns the §8 shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { env } from "../../shared/env.ts";
import { GET } from "../../app/api/health/route.ts";
import { HealthResponse } from "../../shared/schemas/api.ts";

// env() contract: constructing the config in an environment where a required
// var name is absent must throw an error that NAMES the missing var. The
// deterministic pattern: env() accepts an explicit env source record, so the
// test passes a copy of process.env minus the var under test — the throw is
// triggered in a clean env regardless of the developer's shell.
test("env() throws naming DATABASE_URL when absent", () => {
  const without = { ...process.env };
  delete without.DATABASE_URL;
  assert.throws(
    () => env(without),
    (err: Error) => err.message.includes("DATABASE_URL"),
  );
});

test("env() returns parsed values when all required names present", () => {
  const parsed = env({
    DATABASE_URL: "postgres://u:p@localhost/db",
    UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "tok",
    SOLANA_RPC_ENDPOINT: "https://api.mainnet-beta.solana.com",
  });
  assert.equal(parsed.DATABASE_URL, "postgres://u:p@localhost/db");
});

test("health route returns the SPEC-BE §8 shape (honest values, no probes wired)", async () => {
  // Scrub the backends explicitly (same pattern as the env() tests): the
  // honest-values contract below assumes nothing is wired.
  const scrubbed = ["DATABASE_URL", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "SOLANA_RPC_ENDPOINT"];
  const saved = Object.fromEntries(scrubbed.map((k) => [k, process.env[k]]));
  for (const k of scrubbed) delete process.env[k];
  try {
    const res = await GET();
    assert.equal(res.status, 200);
    const body = await res.json();
    // §8: GET /api/health → 200 {ledgerLag, daemonHeartbeat, cursorLag, freshness}
    assert.deepEqual(Object.keys(body).sort(), [
      "cursorLag",
      "daemonHeartbeat",
      "freshness",
      "ledgerLag",
    ]);
    // Task 12 (honesty family): with NO backends configured the route still
    // answers 200 and NAMES the absence — never a fabricated green heartbeat,
    // never the old stub "unknown".
    assert.equal(body.ledgerLag, "unknown:db-unreachable");
    assert.equal(body.daemonHeartbeat, "absent:no-redis");
    assert.equal(body.cursorLag, "unknown:no-chain");
    assert.equal(body.freshness, "stale"); // no live heartbeat → stale
  } finally {
    for (const k of scrubbed) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("shared health schema validates the §8 shape", () => {
  const parsed = HealthResponse.parse({
    ledgerLag: "unknown",
    daemonHeartbeat: "unknown",
    cursorLag: "unknown",
    freshness: "stale",
  });
  assert.equal(parsed.freshness, "stale");
});
