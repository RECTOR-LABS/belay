// tests/be/11-proxy-gate.test.ts — API parked gate (2026-12-25): every
// /api/* request returns 410 parked before any handler runs, via the pure
// lib/api-gate.ts decision proxy.ts delegates to. Unset API_PARKED =
// parked; API_PARKED=0 disables the gate. Pages pass through.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parkedApiResponse } from "../../lib/api-gate.ts";

test("gate returns 410 parked body for /api/health by default", async () => {
  const res = parkedApiResponse("/api/health", undefined, undefined, "test");
  assert.ok(res !== null);
  assert.equal(res.status, 410);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src/);
  assert.deepEqual(await res.json(), {
    status: "parked",
    reason: "project parked — hackathon wind-down 2026-12-25",
  });
});

test("gate covers nested /api/orders/submit", async () => {
  const res = parkedApiResponse("/api/orders/submit", undefined, undefined, "test");
  assert.ok(res !== null);
  assert.equal(res.status, 410);
  assert.equal((await res.json()).status, "parked");
});

test("gate passes page requests through", () => {
  assert.equal(parkedApiResponse("/", undefined, undefined, "test"), null);
});

test("API_PARKED=0 disables the gate", () => {
  assert.equal(parkedApiResponse("/api/health", "0", undefined, "test"), null);
});
