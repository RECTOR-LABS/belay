// Task 4 (Plan 3): the §4 fetch layer + the row-11 SSE client. The fetch
// layer parses every response at the boundary with the shared Plan 2 schemas,
// retries transport failures only (≤ 3 retries, exponential backoff — schema
// violations and 4xx never retry, they render per §7), and exposes one
// function per §4 row. The SSE client pins the app's ONE permitted timer —
// the fixed 700 s scheduled reconnect (F-2, not the server `retry:` hint) —
// plus Last-Event-ID cursor bookkeeping, the missing-message detector
// (stream-id sequence gap ⇒ /api/events gap-fill from the last cursor) and
// the 1 s→30 s drop backoff with reset after 5 s live.
//
// Time is fully injected (manual clock + injectable `now`): no test below
// waits on the wall clock. The only real waits are `waitFor` condition polls
// — Playwright ships no fake-timer API, and the awaited condition is the
// code's own observable state, never a guessed duration.
import { test, expect } from "@playwright/test";
import { createApi } from "../../lib/api.ts";
import type {
  KillInput,
  OrderIntent,
  OwnerAction,
  RescueInput,
  SubmitInput,
} from "../../lib/api.ts";
import { createSse, isGap } from "../../lib/sse.ts";
import type { StreamStatus } from "../../lib/sse.ts";
import type { Receipt } from "../../shared/schemas/api.ts";
import type { LedgerEvent } from "../../shared/schemas/events.ts";

// --- fixtures (§8 response shapes, one per state) ----------------------------

let seq = 0;

function receipt(over: Partial<Receipt> = {}): Receipt {
  return {
    signature: `sig-${++seq}`,
    policyPda: "pda-1",
    kind: "delegate",
    outcome: "filled",
    refusalReason: null,
    slot: 100,
    landedSlot: 101,
    asOf: { slot: 101 },
    network: "mainnet-fork",
    checks: [],
    ...over,
  };
}

function ledgerEvent(eventId: string, slot: number, over: Partial<LedgerEvent> = {}): LedgerEvent {
  return {
    eventId,
    slot,
    kind: "OrderSettled",
    payload: {},
    digestSha256: `digest-${eventId}`,
    receivedAt: "2026-12-06T00:00:00Z",
    ...over,
  };
}

const ROPE = {
  maxLeverage: 5,
  markets: ["SOL-PEOPLE"],
  dailyLossLimitUsd: 250,
  autoCloseEnabled: true,
  maxSlippageBp: 150,
  lostTodayUsd: 0,
  baseline: { equityUsd: 1000, takenAt: "2026-12-06T00:00:00Z", ageMinutes: 3, fresh: true },
};

const POSITION = {
  market: "SOL-PEOPLE",
  side: "Long",
  size: 10,
  entry: 100.5,
  collateral: 250,
  liqPriceVenue: 80.1,
  liqPriceModelled: 79.9,
  agreement: "disagrees",
  marginHealth: "watch",
  ttl: { seconds: 2, assumptions: "per-second venue model" },
  asOf: { slot: 41, at: "2026-12-06T00:00:01Z" },
};

const INTENT: OrderIntent = {
  policy: "pol-1",
  owner: "own-1",
  order: { market: "SOL-PEOPLE", side: "Long", notionalUsd: 25, kind: "market" },
};

const ROPE_INPUT = {
  maxLeverage: 5,
  markets: ["SOL-PEOPLE"],
  dailyLossLimitUsd: 250,
  maxSlippageBp: 150,
  autoCloseEnabled: true,
};

const POLICY_INPUT: OwnerAction = {
  action: "setLimits",
  policy: "pol-1",
  owner: "own-1",
  ownerSignature: "c2ln",
  issuedAt: 1_700_000_000,
  limits: ROPE_INPUT,
};

const RESCUE_INPUT: RescueInput = {
  policy: "pol-1",
  kind: "close",
  params: { market: "SOL-PEOPLE" },
  owner: "own-1",
  ownerSignature: "c2ln",
  issuedAt: 1_700_000_000,
};

const KILL_INPUT: KillInput = {
  policy: "pol-1",
  owner: "own-1",
  ownerSignature: "c2ln",
  issuedAt: 1_700_000_000,
};

const SUBMIT_INPUT: SubmitInput = { signedTxBase64: "AA==", policyPda: "pda-1", kind: "delegate" };

// --- helpers -----------------------------------------------------------------

interface Call {
  url: string;
  init: RequestInit;
}

function headersOf(call: Call): Record<string, string> {
  const h = call.init.headers;
  if (h === undefined) return {};
  if (h instanceof Headers) return Object.fromEntries(h.entries());
  if (Array.isArray(h)) return Object.fromEntries(h);
  return h;
}

function captureWarn(): { warnings: string[]; restore: () => void } {
  const warnings: string[] = [];
  const real = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.join(" "));
  };
  return { warnings, restore: () => { console.warn = real; } };
}

async function waitFor(when: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (!when()) {
    if (Date.now() - start > 2000) throw new Error(`condition not met: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Manual clock for the reconnect schedules — deterministic by construction:
 * nothing fires until the test fires it, and every pending delay is visible. */
function manualClock() {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  return {
    schedule: (fn: () => void, ms: number) => {
      pending.push({ fn, ms });
      return () => {
        const i = pending.findIndex((p) => p.fn === fn);
        if (i >= 0) pending.splice(i, 1);
      };
    },
    due: () => pending.map((p) => p.ms),
    fire: () => {
      for (const { fn } of pending.splice(0)) fn();
    },
  };
}

/** An SSE response whose stream the test drives directly: send frames, close
 * (clean server close) — always left open unless closed, so reads block. */
function openStream() {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      controller = null;
    },
  });
  return {
    response: () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    send: (chunk: string) => controller?.enqueue(enc.encode(chunk)),
    close: () => {
      try {
        controller?.close();
      } catch {
        // already closed
      }
    },
    error: () => {
      try {
        controller?.error(new Error("connection reset"));
      } catch {
        // already closed or errored
      }
    },
  };
}

function gapOk(events: LedgerEvent[]) {
  return {
    ok: true as const,
    data: { events, nextCursor: null },
    asOf: events.length > 0 ? { slot: events[events.length - 1]!.slot } : {},
    network: "mainnet-fork" as const,
  };
}

/** 200-with-body fetch that records every call; `body` may dispatch per call
 * and URL. */
function jsonFetch(calls: Call[], body: object | ((n: number, url: URL) => unknown)): {
  fetch: typeof fetch;
} {
  let n = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    n += 1;
    const url = new URL(String(input), "http://belay.test");
    calls.push({ url: url.toString(), init: init ?? {} });
    const value = typeof body === "function" ? body(n, url) : body;
    return Response.json(value);
  };
  return { fetch: fetchImpl };
}

// --- the fetch layer: boundary, retry, §4 rows -------------------------------

test("schema_violation_does_not_retry_renders_per_failure_ux", async () => {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const { fetch } = jsonFetch(calls, { policy: {}, junk: true }); // violates StateResponse
  const api = createApi({ fetch, sleep: async (ms) => { sleeps.push(ms); } });
  const res = await api.state("pol-1");
  // a boundary violation renders per §7 from the typed failure — it is never
  // retried (no retry loop, no backoff waited, no fabricated data)
  expect(res).toMatchObject({ ok: false, reason: "schema" });
  expect(calls.length).toBe(1);
  expect(sleeps).toEqual([]);
  expect(res.ok).toBe(false);
  if (!res.ok) expect(typeof res.detail).toBe("string");
});

test("network_error_retries_three_then_fails", async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  const api = createApi({
    fetch: async () => {
      attempts += 1;
      throw new Error("ECONNRESET");
    },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const res = await api.positions("pol-1");
  expect(attempts).toBe(4); // initial attempt + exactly 3 retries
  expect(sleeps).toEqual([500, 1000, 2000]); // exponential backoff
  expect(res).toMatchObject({ ok: false, reason: "transport" });
});

test("server_error_retries_three_then_fails", async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  const api = createApi({
    fetch: async () => {
      attempts += 1;
      return Response.json({ error: "VenueReadStale" }, { status: 503 });
    },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const res = await api.state("pol-1");
  expect(attempts).toBe(4);
  expect(sleeps).toEqual([500, 1000, 2000]);
  expect(res).toMatchObject({ ok: false, reason: "transport", status: 503 });
});

test("client_error_does_not_retry", async () => {
  let attempts = 0;
  const api = createApi({
    fetch: async () => {
      attempts += 1;
      return Response.json({ error: "bad_request" }, { status: 400 });
    },
    sleep: async () => {},
  });
  const res = await api.state("");
  expect(attempts).toBe(1); // 4xx is rendered, never retried
  expect(res).toMatchObject({ ok: false, reason: "rejected", status: 400 });
});

test("domain_refusal_is_product_data_200_never_an_http_error", async () => {
  const calls: Call[] = [];
  const { fetch } = jsonFetch(calls, {
    outcome: "refused",
    refusalReason: "MarketNotAllowed",
    details: { market: "SOL-PEOPLE" },
  });
  const api = createApi({ fetch, sleep: async () => {} });
  const res = await api.orderBuild(INTENT);
  expect(calls.length).toBe(1); // refusal is not retried either
  expect(res).toMatchObject({ ok: true, data: { outcome: "refused", refusalReason: "MarketNotAllowed" } });
});

test("receipts_parse_per_82_states_unknown_refused_filled", async () => {
  const calls: Call[] = [];
  const { fetch } = jsonFetch(calls, (_n, url) => {
    if (url.pathname === "/api/orders/submit") return receipt({ outcome: "unknown", refusalReason: null, landedSlot: null });
    if (url.pathname === "/api/policy") return receipt({ outcome: "refused", refusalReason: "OwnerOnly" });
    return receipt({ outcome: "filled" }); // /api/kill
  });
  const api = createApi({ fetch, sleep: async () => {} });
  const unknown = await api.orderSubmit(SUBMIT_INPUT);
  expect(unknown).toMatchObject({ ok: true, data: { outcome: "unknown", refusalReason: null, landedSlot: null, network: "mainnet-fork" } });
  const refused = await api.policy(POLICY_INPUT);
  expect(refused).toMatchObject({ ok: true, data: { outcome: "refused", refusalReason: "OwnerOnly" } });
  const filled = await api.kill(KILL_INPUT);
  expect(filled).toMatchObject({ ok: true, data: { outcome: "filled" } });
});

test("as_of_and_fork_network_survive_the_boundary_from_body_and_header", async () => {
  const calls: Call[] = [];
  const api = createApi({
    fetch: async (input, init) => {
      const url = new URL(String(input), "http://belay.test");
      calls.push({ url: url.toString(), init: init ?? {} });
      if (url.pathname === "/api/rope")
        return Response.json({ ...ROPE, asOf: { slot: 42, at: "2026-12-06T00:00:02Z" }, network: "mainnet-fork" });
      if (url.pathname === "/api/positions")
        return Response.json([POSITION], {
          headers: { "x-as-of": JSON.stringify({ slot: 43, at: "2026-12-06T00:00:03Z", network: "mainnet-fork" }) },
        });
      return Response.json({ ledgerLag: "unknown", daemonHeartbeat: "unknown", cursorLag: "unknown", freshness: "stale" });
    },
    sleep: async () => {},
  });
  const rope = await api.rope("pol-1");
  expect(rope).toMatchObject({ ok: true, asOf: { slot: 42, at: "2026-12-06T00:00:02Z" }, network: "mainnet-fork" });
  expect(rope).toMatchObject({ ok: true, data: { maxLeverage: 5, baseline: { fresh: true } } });
  // the envelope as-of rides the x-as-of header when the body is an array
  const positions = await api.positions("pol-1");
  expect(positions).toMatchObject({ ok: true, asOf: { slot: 43, at: "2026-12-06T00:00:03Z" }, network: "mainnet-fork" });
  expect(positions).toMatchObject({ ok: true, data: [{ agreement: "disagrees" }] });
  const health = await api.health();
  // honest absence: no asOf in body or header renders as an empty as-of
  expect(health).toMatchObject({ ok: true, asOf: {}, network: null });
});

test("get_rows_call_their_8_urls", async () => {
  const calls: Call[] = [];
  const { fetch } = jsonFetch(calls, {});
  const api = createApi({ fetch, sleep: async () => {} });
  await api.state("pol 1");
  await api.positions("p");
  await api.rope("p");
  await api.refusals("p");
  await api.events("p");
  await api.events("p", "10:ev-1");
  await api.events("p", "10:ev-1", 200);
  await api.account("auth 1");
  await api.venueFinding();
  await api.health();
  const urls = calls.map((c) => new URL(c.url));
  expect(urls.map((u) => u.pathname)).toEqual([
    "/api/state",
    "/api/positions",
    "/api/rope",
    "/api/refusals",
    "/api/events",
    "/api/events",
    "/api/events",
    "/api/account",
    "/api/venue-finding",
    "/api/health",
  ]);
  expect(urls[0]!.searchParams.get("policy")).toBe("pol 1");
  expect(urls[4]!.searchParams.get("cursor")).toBeNull();
  expect(urls[5]!.searchParams.get("cursor")).toBe("10:ev-1");
  expect(urls[6]!.searchParams.get("limit")).toBe("200");
  expect(urls[7]!.searchParams.get("authority")).toBe("auth 1");
  // never caches beyond the fetch in flight (§4 universal obligations)
  expect(calls.every((c) => c.init.cache === "no-store")).toBe(true);
});

test("post_rows_send_the_8_request_bodies", async () => {
  const calls: Call[] = [];
  const { fetch } = jsonFetch(calls, (_n, url) => {
    if (url.pathname === "/api/rescue")
      return { signature: "sig-r", slot: 100, landedSlot: 101, postState: "reduce_only" };
    if (url.pathname === "/api/orders/build" || url.pathname === "/api/delegate/build" || url.pathname === "/api/account/build")
      return { transactionBase64: "AA==", preflightChecks: [], signers: ["own-1"] };
    return receipt();
  });
  const api = createApi({ fetch, sleep: async () => {} });
  await api.orderBuild(INTENT);
  await api.delegateBuild("delegate", ROPE_INPUT, "own-1");
  await api.delegateBuild("revoke", undefined, "own-1");
  await api.accountBuild("own-1");
  await api.policy(POLICY_INPUT);
  await api.rescue(RESCUE_INPUT);
  await api.kill(KILL_INPUT);
  await api.orderSubmit(SUBMIT_INPUT);
  expect(calls.every((c) => c.init.method === "POST")).toBe(true);
  const bodies = calls.map((c) => JSON.parse(String(c.init.body)));
  expect(bodies[0]).toEqual({ policy: "pol-1", owner: "own-1", order: { market: "SOL-PEOPLE", side: "Long", notionalUsd: 25, kind: "market" } });
  expect(bodies[1]).toEqual({ mode: "delegate", owner: "own-1", rope: ROPE_INPUT });
  expect(bodies[2]).toEqual({ mode: "revoke", owner: "own-1" });
  expect(bodies[3]).toEqual({ owner: "own-1" });
  expect(bodies[4]).toEqual(POLICY_INPUT);
  expect(bodies[5]).toEqual(RESCUE_INPUT);
  expect(bodies[6]).toEqual(KILL_INPUT);
  expect(bodies[7]).toEqual(SUBMIT_INPUT);
});

test("submit_is_single_flight_double_submit_blocked", async () => {
  let calls = 0;
  const { promise: gate, resolve: release } = Promise.withResolvers<Response>();
  const api = createApi({
    fetch: async (input) => {
      calls += 1;
      const isSubmit = new URL(String(input), "http://belay.test").pathname === "/api/orders/submit";
      if (!isSubmit) return Response.json(receipt());
      if (calls === 1) return gate; // held in flight until the test releases it
      return Response.json(receipt({ outcome: "filled" }));
    },
    sleep: async () => {},
  });
  const first = api.orderSubmit(SUBMIT_INPUT);
  const blocked = await api.orderSubmit(SUBMIT_INPUT);
  // row 7: submit is single-flight — the double submit never hits the wire
  expect(blocked).toMatchObject({ ok: false, reason: "in-flight" });
  expect(calls).toBe(1);
  release(Response.json(receipt({ outcome: "pending" })));
  expect(await first).toMatchObject({ ok: true, data: { outcome: "pending" } });
  const again = await api.orderSubmit(SUBMIT_INPUT);
  expect(calls).toBe(2);
  expect(again).toMatchObject({ ok: true });
});

// --- the SSE client: the app's one permitted timer ---------------------------

test("sse_reconnects_at_700s_and_gap_fills", async () => {
  const { warnings, restore } = captureWarn();
  const calls: Call[] = [];
  const clock = manualClock();
  const ev1 = ledgerEvent("sig-1:0", 10);
  const ev2 = ledgerEvent("sig-2:0", 12);
  const evGap = ledgerEvent("sig-1:5", 11);
  const gapFillCalls: Array<{ policy: string; cursor: string | null }> = [];
  const stream1 = openStream();
  const stream2 = openStream();
  let opens = 0;
  const sse = createSse({
    fetch: async (input, init) => {
      opens += 1;
      calls.push({ url: String(input), init: init ?? {} });
      return opens === 1 ? stream1.response() : stream2.response();
    },
    schedule: clock.schedule,
    gapFill: async (policy, cursor) => {
      gapFillCalls.push({ policy, cursor });
      return gapOk([evGap]);
    },
  });
  const events: LedgerEvent[] = [];
  const statuses: StreamStatus[] = [];
  const handle = sse.connect("pol-1", (e) => events.push(e), { onStatus: (s) => statuses.push(s) });
  try {
    stream1.send(`retry: 5000\n\n`);
    stream1.send(`: as-of {"at":"2026-12-06T00:00:00Z","network":"mainnet-fork"}\n\n`);
    stream1.send(`id: 1000-0\ndata: ${JSON.stringify(ev1)}\n\n`);
    stream1.send(`id: 1000-2\ndata: ${JSON.stringify(ev2)}\n\n`);
    await waitFor(() => events.length >= 2, "live frames delivered");
    // F-2: the fixed client schedule is armed at exactly 700 s; the server
    // `retry:` hint is never adopted
    expect(clock.due()).toEqual([700_000]);
    // missing-message detector: a sequence jump inside one ms is a gap
    expect(isGap("1000-0", "1000-1")).toBe(false);
    expect(isGap("1000-0", "1000-2")).toBe(true);
    expect(isGap("1000-0", "1002-0")).toBe(false);
    expect(isGap("1000-0", "1002-1")).toBe(true);
    expect(isGap(null, "5-0")).toBe(false);
    // the gap forces GET /api/events from the last delivered event's cursor
    await waitFor(() => gapFillCalls.length === 1, "gap-fill called");
    expect(gapFillCalls[0]).toEqual({ policy: "pol-1", cursor: "10:sig-1:0" });
    await waitFor(() => events.length === 3, "gap-fill delivered");
    expect(events.map((e) => e.eventId)).toEqual(["sig-1:0", "sig-2:0", "sig-1:5"]);
    expect(statuses).toContain("resuming");
    expect(statuses).toContain("connected");
    // the first (page-load) request carries no Last-Event-ID
    expect(headersOf(calls[0]!)["last-event-id"]).toBeUndefined();
    // the 700 s scheduled reconnect resumes from the last frame id — past
    // skipped stream entries included
    clock.fire();
    await waitFor(() => calls.length === 2, "scheduled reconnect");
    expect(headersOf(calls[1]!)["last-event-id"]).toBe("1000-2");
    expect(warnings).toEqual([]);
  } finally {
    handle.close();
    restore();
  }
});

test("page_reload_without_last_event_id_resumes_from_now", async () => {
  const calls: Call[] = [];
  const clock = manualClock();
  const ev = ledgerEvent("sig-9:0", 20);
  const gapFillCalls: Array<{ policy: string; cursor: string | null }> = [];
  const stream1 = openStream();
  const stream2 = openStream();
  let opens = 0;
  const sse = createSse({
    fetch: async (input, init) => {
      opens += 1;
      calls.push({ url: String(input), init: init ?? {} });
      return opens === 1 ? stream1.response() : stream2.response();
    },
    schedule: clock.schedule,
    gapFill: async (policy, cursor) => {
      gapFillCalls.push({ policy, cursor });
      return gapOk([]);
    },
  });
  const events: LedgerEvent[] = [];
  const handle = sse.connect("pol-2", (e) => events.push(e));
  try {
    await waitFor(() => calls.length === 1, "initial connect");
    // a page reload carries no Last-Event-ID: the server resolves `$`
    // (live-from-now) and the snapshot refetch is the truth — the client's
    // obligation is to send no cursor header on the first connect
    expect(headersOf(calls[0]!)["last-event-id"]).toBeUndefined();
    stream1.send(`id: 2000-0\ndata: ${JSON.stringify(ev)}\n\n`);
    await waitFor(() => events.length === 1, "frame delivered");
    expect(clock.due()).toEqual([700_000]);
    // the first frame is never a gap, and a live frame triggers no fill
    expect(gapFillCalls.length).toBe(0);
    clock.fire();
    await waitFor(() => calls.length === 2, "scheduled reconnect");
    expect(headersOf(calls[1]!)["last-event-id"]).toBe("2000-0");
  } finally {
    handle.close();
  }
});

test("stream_drop_backoff_is_1s_to_30s_and_resets_after_5s_live", async () => {
  const calls: Call[] = [];
  const clock = manualClock();
  let now = 0;
  const stream3 = openStream();
  let opens = 0;
  const sse = createSse({
    fetch: async (input, init) => {
      opens += 1;
      calls.push({ url: String(input), init: init ?? {} });
      if (opens <= 2) throw new Error(`network down ${opens}`);
      return stream3.response();
    },
    schedule: clock.schedule,
    gapFill: async () => gapOk([]),
    now: () => now,
    liveResetMs: 30, // shrunken seam for the same 5 s rule
  });
  const statuses: StreamStatus[] = [];
  const handle = sse.connect("pol-3", () => {}, { onStatus: (s) => statuses.push(s) });
  try {
    await waitFor(() => clock.due().length === 1, "first backoff armed");
    expect(clock.due()[0]).toBe(1000); // 1 s
    clock.fire();
    await waitFor(() => opens === 2 && clock.due().length === 1, "second backoff armed");
    expect(clock.due()[0]).toBe(2000); // exponential
    clock.fire();
    await waitFor(() => statuses.includes("connected"), "third connection live");
    // a connection that stayed live past the reset window was healthy: the
    // next drop starts the ladder over at 1 s (5 s live in production). The
    // reset is exercised with a genuine mid-stream reset — a clean EOF from
    // a lived connection would take the healthy-rotation branch instead
    // (pinned separately below).
    stream3.send(`id: 3000-0\ndata: ${JSON.stringify(ledgerEvent("sig-3:0", 30))}\n\n`);
    now = 50; // the connection has now lived 50 ms of the 30 ms reset window
    stream3.error(); // genuine reset — the ladder path, never the rotation
    await waitFor(() => clock.due().includes(1000), "reset backoff armed");
    expect(clock.due()).toEqual([1000]);
    expect(statuses).toContain("offline");
  } finally {
    handle.close();
  }
});

test("schema_violated_frames_are_skipped_never_rendered_and_never_stall", async () => {
  const { warnings, restore } = captureWarn();
  const stream = openStream();
  const sse = createSse({
    fetch: async () => stream.response(),
    schedule: manualClock().schedule,
    gapFill: async () => gapOk([]),
  });
  const events: LedgerEvent[] = [];
  const handle = sse.connect("pol-4", (e) => events.push(e));
  try {
    // a malformed JSON frame and a schema-violated frame are skipped — never
    // fabricated, never rendered — and the stream keeps working past them
    stream.send(`id: 3000-0\ndata: {"nope":true}\n\n`);
    stream.send(`id: 3000-1\ndata: ${JSON.stringify({ ...ledgerEvent("sig-3:0", 30), kind: "Bogus" })}\n\n`);
    stream.send(`id: 3000-2\ndata: ${JSON.stringify(ledgerEvent("sig-3:0", 30))}\n\n`);
    stream.send(`id: 3000-3\ndata: ${JSON.stringify(ledgerEvent("sig-4:0", 31))}\n\n`);
    await waitFor(() => events.length === 2, "valid frames delivered");
    expect(events.map((e) => e.eventId)).toEqual(["sig-3:0", "sig-4:0"]);
    expect(warnings.length).toBeGreaterThanOrEqual(2); // honest: skips are logged
  } finally {
    handle.close();
    restore();
  }
});

// --- fix round 1: rotation-vs-ladder routing, per-row retry, gap-fill guard --

test("clean_eof_while_live_rotates_immediately_without_offline", async () => {
  const calls: Call[] = [];
  const clock = manualClock();
  const ev = ledgerEvent("sig-10:0", 40);
  const stream1 = openStream();
  const stream2 = openStream();
  let opens = 0;
  let now = 0;
  const sse = createSse({
    fetch: async (input, init) => {
      opens += 1;
      calls.push({ url: String(input), init: init ?? {} });
      return opens === 1 ? stream1.response() : stream2.response();
    },
    schedule: clock.schedule,
    gapFill: async () => gapOk([]),
    now: () => now,
    liveResetMs: 30,
  });
  const statuses: StreamStatus[] = [];
  const events: LedgerEvent[] = [];
  const handle = sse.connect("pol-5", (e) => events.push(e), { onStatus: (s) => statuses.push(s) });
  try {
    stream1.send(`id: 4000-0\ndata: ${JSON.stringify(ev)}\n\n`);
    await waitFor(() => events.length === 1, "frame delivered");
    now = 60; // lived 60 ms of the 30 ms window: a healthy, live connection
    // the relay's own 700 s soft-close winning the race lands here as a
    // clean EOF — it must join the healthy rotation, not the ladder
    stream1.close();
    await waitFor(() => calls.length === 2, "immediate rotation reconnect");
    expect(statuses).not.toContain("offline");
    // the rotation resumes from the last frame id and arms the next fixed
    // 700 s schedule — no backoff entry anywhere
    expect(headersOf(calls[1]!)["last-event-id"]).toBe("4000-0");
    expect(clock.due()).toEqual([700_000]);
  } finally {
    handle.close();
  }
});

test("clean_eof_before_the_live_window_still_takes_the_ladder", async () => {
  const calls: Call[] = [];
  const clock = manualClock();
  const stream1 = openStream();
  const stream2 = openStream();
  let opens = 0;
  const sse = createSse({
    fetch: async (input, init) => {
      opens += 1;
      calls.push({ url: String(input), init: init ?? {} });
      return opens === 1 ? stream1.response() : stream2.response();
    },
    schedule: clock.schedule,
    gapFill: async () => gapOk([]),
    now: () => 0, // the connection never lives past the reset window
    liveResetMs: 30,
  });
  const statuses: StreamStatus[] = [];
  const handle = sse.connect("pol-6", () => {}, { onStatus: (s) => statuses.push(s) });
  try {
    await waitFor(() => statuses.includes("connected"), "first connection open");
    // an abnormally early clean close is a drop, not a rotation
    stream1.close();
    await waitFor(() => clock.due().includes(1000), "ladder armed");
    expect(clock.due()).toEqual([1000]);
    expect(statuses).toContain("offline");
  } finally {
    handle.close();
  }
});

test("mid_stream_reset_still_takes_the_ladder", async () => {
  const calls: Call[] = [];
  const clock = manualClock();
  let now = 0;
  const stream1 = openStream();
  const sse = createSse({
    fetch: async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return stream1.response();
    },
    schedule: clock.schedule,
    gapFill: async () => gapOk([]),
    now: () => now,
    liveResetMs: 30,
  });
  const statuses: StreamStatus[] = [];
  const handle = sse.connect("pol-7", () => {}, { onStatus: (s) => statuses.push(s) });
  try {
    stream1.send(`id: 5000-0\ndata: ${JSON.stringify(ledgerEvent("sig-11:0", 50))}\n\n`);
    await waitFor(() => statuses.includes("connected"), "connection live");
    now = 60; // lived past the window — a THROW still must not rotate
    stream1.error();
    await waitFor(() => clock.due().includes(1000), "ladder armed");
    expect(clock.due()).toEqual([1000]);
    expect(statuses).toContain("offline");
    expect(statuses.filter((s) => s === "connected").length).toBe(1); // no silent rotation
  } finally {
    handle.close();
  }
});

test("health_row_retries_exactly_two", async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  const api = createApi({
    fetch: async () => {
      attempts += 1;
      return Response.json({ error: "VenueReadStale" }, { status: 503 });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const res = await api.health();
  // §4 row 12 pins /api/health at 5xx ×2 — every other row stays ×3
  expect(attempts).toBe(3); // initial attempt + exactly 2 retries
  expect(sleeps).toEqual([500, 1000]);
  expect(res).toMatchObject({ ok: false, reason: "transport", status: 503 });
});

test("null_cursor_gap_fill_is_skipped_snapshot_is_the_truth", async () => {
  const { warnings, restore } = captureWarn();
  const stream = openStream();
  const gapFillCalls: Array<{ policy: string; cursor: string | null }> = [];
  const sse = createSse({
    fetch: async () => stream.response(),
    schedule: manualClock().schedule,
    gapFill: async (policy, cursor) => {
      gapFillCalls.push({ policy, cursor });
      return gapOk([]);
    },
  });
  const events: LedgerEvent[] = [];
  const handle = sse.connect("pol-8", (e) => events.push(e));
  try {
    // the first frame's payload fails the schema: the stream id advances but
    // no event is ever delivered, so the later gap has no ledger cursor
    stream.send(`id: 6000-0\ndata: ${JSON.stringify({ ...ledgerEvent("sig-12:0", 60), kind: "Bogus" })}\n\n`);
    stream.send(`id: 6000-2\ndata: ${JSON.stringify(ledgerEvent("sig-12:1", 61))}\n\n`);
    await waitFor(() => events.length === 1, "valid frame delivered");
    // row 11's truth rule: without a delivered event there is no cursor to
    // fill from — paging /api/events would read the OLDEST page, not the gap
    expect(gapFillCalls.length).toBe(0);
  } finally {
    handle.close();
    restore();
  }
});
