// Task 7 (Plan 3): the live surfaces — SPEC-FE §7 over §2 rows 7–11 (/armed,
// /activity, /activity/[id], /agents, /replay), the §4 rows they consume
// (1–5, 8–11, 13) and the §12 demo invariants pinned on them (Review Focus
// #4; the storyboard's kill beat). Browser tests against `next dev` with the
// API plane mocked at the browser context. /armed's initial §4 fetches are
// server-side (SPEC-FE:187 first-paint pin) and therefore NOT mockable from
// Playwright: the server render shows the honest §4-row-1 degraded state,
// and the client refill after hydration carries the fixtures.
import { test, expect, type BrowserContext, type Page } from "@playwright/test";

// --- fixtures (§8 response shapes; §4 event entity) --------------------------

const AS_OF = { slot: 1234, at: "2026-12-06T12:03:11Z" };
const NETWORK = "mainnet-fork";
const AUTHORITY = "4Nd1mBQtrMJVYVfKf2PJy9NZ8Z1tA9cWRmAThuMt3wfq";
const AGENT_KEY = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const POLICY = "demo-guardian-fork";

// LedgerKind ordinals (services/ingest/pipeline.ts eventId composition).
const KIND_IX: Record<string, number> = {
  OrderSettled: 0,
  PolicyTransition: 1,
  Refusal: 2,
  SnapshotWritten: 3,
  Tripped: 4,
};

let eventSeq = 0;

function ledgerEvent(kind: string, payload: unknown, slot = 1236) {
  eventSeq += 1;
  const signature = `sig-${kind.toLowerCase()}-${eventSeq}`;
  return {
    eventId: `${signature}:${KIND_IX[kind]}:${kind}`,
    slot,
    kind,
    payload,
    digestSha256: "7f".repeat(32),
    receivedAt: "2026-12-06T12:04:10Z",
  };
}

function refusalEvent(reason = "UnauthorizedAgent") {
  return ledgerEvent("Refusal", {
    reason,
    agentKey: AGENT_KEY,
    details: { stage: "allowlist", why: "agent key not in the on-chain allowlist" },
  });
}

function trippedEvent(tripState: "reduce_only" | "killed" = "reduce_only") {
  return ledgerEvent("Tripped", {
    event: "Tripped",
    tripState,
    conditionSnapshot: null,
    policyPda: POLICY,
    signature: "sig-trip-1",
  });
}

function refusalRowFixture() {
  return {
    reason: "UnauthorizedAgent",
    details: { stage: "allowlist", why: "agent key not in the on-chain allowlist" },
    slot: 1236,
    agentKey: AGENT_KEY,
    at: "2026-12-06T12:04:10Z",
  };
}

function stateFixture(tripState: "armed" | "reduce_only" | "killed" = "armed") {
  return {
    policy: { delegate_state: "policy_pda", trip_state: tripState },
    rope: {},
    tripState,
    freshness: "live",
    ownerStatusLine: "Stops adding risk after $50 lost today.",
    asOf: AS_OF,
    network: NETWORK,
  };
}

function ropeFixture() {
  return {
    maxLeverage: 5,
    markets: ["SOL-PERP"],
    dailyLossLimitUsd: 50,
    autoCloseEnabled: false,
    maxSlippageBp: 200,
    lostTodayUsd: 38,
    baseline: {
      equityUsd: 10000,
      takenAt: "2026-12-06T11:59:00Z",
      ageMinutes: 3,
      fresh: true,
    },
    asOf: AS_OF,
    network: NETWORK,
  };
}

function positionsFixture() {
  return [
    {
      market: "SOL-PERP",
      side: "Long",
      size: 2.5,
      entry: 100.25,
      collateral: 250,
      liqPriceVenue: 80.5,
      liqPriceModelled: 81.75,
      agreement: "agree",
      marginHealth: "healthy",
      ttl: { seconds: 30, assumptions: "mark from the venue oracle at slot 1234" },
      asOf: AS_OF,
    },
  ];
}

function receiptFixture(kind: string) {
  return {
    signature: `sig-${kind}-1`,
    policyPda: "",
    kind,
    outcome: "filled",
    refusalReason: null,
    slot: 1237,
    landedSlot: 1237,
    asOf: { slot: 1237, at: "2026-12-06T12:04:00Z" },
    network: NETWORK,
    checks: [{ check: "owner_verified", passed: true, detail: "S-6 shadow verified" }],
  };
}

function manifestFixture() {
  return {
    runs: [
      {
        id: "fork-run-1",
        network: NETWORK,
        label: "Recorded judge-path run",
        beats: [
          {
            n: 1,
            title: "10× refused",
            summary: "The agent asked for 10× leverage; the guardian refused on-chain.",
            event: refusalEvent("LeverageCapExceeded"),
          },
          {
            n: 2,
            title: "Kill switch",
            summary: "The owner flipped the kill switch; the agent was refused entirely.",
            event: trippedEvent("killed"),
          },
        ],
      },
    ],
  };
}

// A raw SSE body: (id, data) frames the lib/sse.ts parser consumes.
function sseFrames(frames: Array<[id: string, event: object]>): string {
  return frames.map(([id, ev]) => `id: ${id}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
}

// --- API-plane mock (browser-context only; see the file header) --------------

async function mockApiPlane(scope: Page | BrowserContext,
  shape: {
    state?: object;
    rope?: object;
    positions?: object[];
    events?: object[];
    gapEvents?: object[];
    refusals?: object[];
    kill?: object;
    policy?: object;
    rescue?: object;
    delegateBuild?: object;
    submit?: object;
    manifest?: object | null;
    streamFrames?: string;
  } = {},
) {
  let killCalls = 0;
  let policyCalls = 0;
  let rescueCalls = 0;
  const xAsOf = JSON.stringify({ slot: AS_OF.slot, at: AS_OF.at, network: NETWORK });

  await scope.route("**/api/state*", (route) =>
    route.fulfill({ json: shape.state ?? stateFixture() }),
  );
  await scope.route("**/api/rope*", (route) =>
    route.fulfill({ json: shape.rope ?? ropeFixture() }),
  );
  await scope.route("**/api/positions*", (route) =>
    route.fulfill({ json: shape.positions ?? positionsFixture(), headers: { "x-as-of": xAsOf } }),
  );
  await scope.route("**/api/events*", (route) => {
    const url = new URL(route.request().url());
    // Gap-fill pages carry the ledger cursor; the initial load does not.
    const events = url.searchParams.has("cursor")
      ? (shape.gapEvents ?? shape.events ?? [])
      : (shape.events ?? []);
    return route.fulfill({ json: { events, nextCursor: null }, headers: { "x-as-of": xAsOf } });
  });
  await scope.route("**/api/refusals*", (route) =>
    route.fulfill({ json: shape.refusals ?? [], headers: { "x-as-of": xAsOf } }),
  );
  await scope.route("**/api/kill", (route) => {
    killCalls += 1;
    return route.fulfill({ json: shape.kill ?? receiptFixture("kill") });
  });
  await scope.route("**/api/policy", (route) => {
    policyCalls += 1;
    return route.fulfill({ json: shape.policy ?? receiptFixture("policy") });
  });
  await scope.route("**/api/rescue", (route) => {
    rescueCalls += 1;
    return route.fulfill({
      json: shape.rescue ?? { signature: "sig-rescue-1", slot: 1237, landedSlot: 1237, postState: "armed" },
    });
  });
  await scope.route("**/api/delegate/build", (route) =>
    route.fulfill({
      json:
        shape.delegateBuild ??
        // A real build response: the minimal v0 tx fixture (the T6 bytes)
        // deserializes in the sign bridge when a flow reaches it.
        {
          transactionBase64:
            "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
          preflightChecks: [{ check: "owner session", passed: true, detail: "wallet session present" }],
          signers: [AUTHORITY],
          asOf: AS_OF,
          network: NETWORK,
        },
    }),
  );
  await scope.route("**/api/orders/submit", (route) =>
    route.fulfill({ json: shape.submit ?? receiptFixture("revoke") }),
  );
  await scope.route("**/replay/manifest.json", (route) => {
    if (shape.manifest === null || shape.manifest === undefined)
      return route.fulfill({ status: 404, body: "no manifest" });
    return route.fulfill({ json: shape.manifest });
  });
  await scope.route("**/api/stream*", (route) => {
    const body = shape.streamFrames ?? ": belay stream\n\n";
    return route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body,
    });
  });

  return {
    killCalls: () => killCalls,
    policyCalls: () => policyCalls,
    rescueCalls: () => rescueCalls,
  };
}

// The injected wallet (G-1 demo surface) extended for owner actions: owner
// actions sign canonical MESSAGES (window.solana.signMessage), not
// transactions — the S-6 shadow contract of POST /api/{kill,policy,rescue}.
async function installFakeWallet(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__signCalls = 0;
    w.solana = {
      async connect() {
        return { publicKey: "4Nd1mBQtrMJVYVfKf2PJy9NZ8Z1tA9cWRmAThuMt3wfq" };
      },
      async signMessage(message: Uint8Array) {
        w.__signCalls = (w.__signCalls as number) + 1;
        void message;
        return new Uint8Array(64).fill(9);
      },
    };
  });
}

const signCalls = (page: Page) =>
  page.evaluate(() => (window as unknown as Record<string, number>).__signCalls ?? 0);

// §12 A-5 as a live-DOM gate: every tabular-nums element carries a data-as-of
// sibling in the same parent (the T5/T6 gate convention, in the browser).
async function expectAsOfAdjacency(page: Page) {
  const bare = await page.evaluate(() => {
    const out: string[] = [];
    document.querySelectorAll(".tabular-nums").forEach((el) => {
      const parent = el.parentElement;
      if (!parent || !parent.querySelector("[data-as-of]")) out.push(el.textContent ?? "");
    });
    return out;
  });
  expect(bare).toEqual([]);
}

// --- SPEC-FE:187 server-fetch pin: degraded SSR, client refill ---------------

test("armed_server_fetch_renders_degraded_then_hydrates", async ({ page, request }) => {
  await mockApiPlane(page.context(), { state: stateFixture(), rope: ropeFixture() });

  // The server render (no browser JS — the pure SSR HTML): /armed fetched
  // its §4 rows server-side (SPEC-FE:187); in this DB-less environment the
  // upstream honestly fails, so first paint is the §4-row-1 degraded state —
  // never blank, never baked numbers.
  const ssr = await request.get("/armed");
  expect(ssr.status()).toBe(200);
  const html = await ssr.text();
  expect(html).toContain("Armed");
  expect(html).toContain("Status unavailable");
  // The rendered markup carries no baked numbers. The RSC flight payload in
  // the bootstrap scripts is row-id tokens ("$38" is a serialized row
  // reference, not the lost-today value) — strip scripts so the assert
  // tests the rendered server HTML, not flight internals.
  expect(html.replace(/<script[\s\S]*?<\/script>/g, "")).not.toContain("$38");

  // Hydration: the client refills from the §4 rows and the live screen assembles.
  await page.goto("/armed");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Armed");
  await expect(page.getByText("$38 of $50 used today")).toBeVisible({ timeout: 20000 });
  // §3 zone 7: the honest line while auto-close is off — binding copy.
  await expect(
    page.getByText("Limit stops new risk. It does not close positions."),
  ).toBeVisible();
  // The three owner controls (SPEC-UIUX §4 #7): Reduce-only · Kill switch · Revoke.
  await expect(page.getByRole("button", { name: "Reduce-only" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Kill switch" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Revoke" })).toBeVisible();
  await expectAsOfAdjacency(page);
});

// --- Review Focus #4: one event, both surfaces, exactly once -----------------

test("tripwire_event_updates_both_surfaces_once", async ({ browser }) => {
  const context = await browser.newContext();
  const tripped = trippedEvent("reduce_only");
  // The stream delivers the SAME event three times: an at-least-once
  // duplicate (same id) and a fresh id that leaves a sequence gap — which
  // forces the missing-message detector's /api/events gap-fill of the same
  // event. Dedupe by event_id must render it ONCE per surface.
  const frames = sseFrames([
    ["1701-0", tripped],
    ["1701-0", tripped],
    ["1701-2", tripped],
  ]);
  // The backend is coherent: the trip has fired on-chain, so GET /api/state
  // reflects trip_state reduce_only from the moment the trip is served —
  // the §4-row-1 refetch (row 1: state follows any policy event) converges
  // the machine even when the stream frame beats the initial snapshot home.
  let servedTrip = false;
  const shape: Parameters<typeof mockApiPlane>[1] = {
    rope: ropeFixture(),
    events: [],
    gapEvents: [tripped],
    streamFrames: frames,
  };
  // Registered AFTER the plane mock: Playwright routes are LIFO, these two
  // override the defaults.
  await mockApiPlane(context, shape);
  await context.route("**/api/state*", (route) =>
    route.fulfill({ json: stateFixture(servedTrip ? "reduce_only" : "armed") }),
  );
  await context.route("**/api/stream*", (route) => {
    servedTrip = true;
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: frames });
  });

  const armed = await context.newPage();
  await armed.goto("/armed");
  // §11 tripwire banner verbatim; the §3 machine rode the event exactly once
  // (armed → reduce_only — no flip-flopping back).
  await expect(
    armed.getByText("The venue's price feed looks stale or diverged"),
  ).toBeVisible({ timeout: 20000 });
  await expect(armed.getByText("Reduce-only, cancel and close stay available.")).toBeVisible();
  // Three deliveries, one row — dedupe by event_id before entering state.
  await expect(armed.getByText("The venue tripwire tripped.")).toHaveCount(1);

  const activity = await context.newPage();
  await activity.goto("/activity");
  await expect(activity.getByText("The venue tripwire tripped.")).toHaveCount(1, {
    timeout: 20000,
  });
  await context.close();
});

// --- §12 beat 4: the kill switch ---------------------------------------------

test("kill_switch_receipt_sets_killed", async ({ page }) => {
  await installFakeWallet(page);
  const counters = await mockApiPlane(page.context(), {
    state: stateFixture("armed"),
    rope: ropeFixture(),
    events: [],
    kill: receiptFixture("kill"),
  });
  await page.goto("/armed");
  const kill = page.getByRole("button", { name: "Kill switch" });
  await expect(kill).toBeVisible({ timeout: 20000 });
  await kill.click();

  // §11 confirm copy verbatim, before any signature is asked for.
  await expect(
    page.getByText("Stop the agent? It will be refused entirely. Your wallet is unaffected."),
  ).toBeVisible();
  const signedBefore = await signCalls(page);

  await page.getByRole("button", { name: "Confirm" }).click();

  // One owner message signature, one POST /api/kill, receipt sets killed.
  await expect.poll(() => signCalls(page), { timeout: 15000 }).toBe(signedBefore + 1);
  expect(counters.killCalls()).toBe(1);
  await expect(page.getByText("killed", { exact: true })).toBeVisible({ timeout: 15000 });
  // §12 beat: the owner's own wallet keeps full control — stated plainly.
  await expect(page.getByText("Your wallet keeps full control")).toBeVisible();
  // The switch state changed: no second kill; the owner-signed way back is Re-arm.
  await expect(page.getByRole("button", { name: "Kill switch" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Re-arm" })).toBeVisible();
  await expectAsOfAdjacency(page);
});

// --- §12 beat 4: post-kill the agent is refused -------------------------------

test("post_kill_agent_order_renders_unauthorizedagent_row", async ({ page }) => {
  const refusal = refusalEvent("UnauthorizedAgent");
  await mockApiPlane(page.context(), {
    state: stateFixture("killed"),
    rope: ropeFixture(),
    events: [refusal],
  });
  await page.goto("/armed");

  await expect(page.getByText("This key is not on the allowlist.")).toBeVisible({
    timeout: 20000,
  });
  // Closed enums render by name (§11); the row links the detail route.
  await expect(page.getByText("UnauthorizedAgent")).toBeAttached();
  await expect(page.getByText("Your wallet keeps full control")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Open", exact: true }).first(),
  ).toHaveAttribute("href", `/activity/${refusal.eventId}`);
  // Killed is terminal for the agent: the kill switch is gone; the owner's
  // controls remain (Reduce-only close + Revoke) with the owner-signed way back.
  await expect(page.getByRole("button", { name: "Kill switch" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Re-arm" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reduce-only" })).toBeVisible();
});

// --- §6 honest empty on /activity ---------------------------------------------

test("activity_empty_is_honest", async ({ page }) => {
  await mockApiPlane(page.context(), { events: [], refusals: [] });
  await page.goto("/activity");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Activity");
  await expect(
    page.getByText("No refusals. Every order signed through the guardian passed the rope."),
  ).toBeVisible({ timeout: 20000 });

  // Per filter, honest words (§6) — the refusals filter is the pinned string.
  await page.goto("/activity?filter=refusals");
  await expect(
    page.getByText("No refusals. Every order signed through the guardian passed the rope."),
  ).toBeVisible({ timeout: 20000 });
});

// --- §5: the drawer anchored to the triggering row ----------------------------

test("activity_row_opens_anchored_evidence_drawer", async ({ page }) => {
  await mockApiPlane(page.context(), { events: [refusalEvent("UnauthorizedAgent")] });
  await page.goto("/activity");

  const row = page.getByRole("listitem").filter({
    hasText: "This key is not on the allowlist.",
  });
  await expect(row).toBeVisible({ timeout: 20000 });
  // The trigger lives IN the triggering row (§5 anchor) and owns the sheet.
  const trigger = row.getByRole("button", { name: "Evidence" });
  await expect(trigger).toHaveCount(1);
  await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  await trigger.click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  // The summary renders twice inside the drawer (sheet title + body lead).
  await expect(dialog.getByText("The guardian refused an order.").first()).toBeVisible();
  await expect(dialog.getByText("Program log")).toBeVisible();
  // Ledger events carry no network label — §8.3: no provenance claim at all.
  await expect(dialog.getByText("fork transaction — verify via the replay manifest")).toHaveCount(0);
  await expect(dialog.getByRole("link", { name: "Verify on explorer" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

// --- §10: the allowlist — add / revoke over POST /api/policy ------------------

test("agents_allowlist_add_revoke_renders_owner_signature_flow", async ({ page }) => {
  await installFakeWallet(page);
  const shape: Parameters<typeof mockApiPlane>[1] = {
    state: stateFixture(),
    rope: ropeFixture(),
    events: [],
    refusals: [],
    policy: receiptFixture("addAgent"),
  };
  const counters = await mockApiPlane(page.context(), shape);
  await page.goto("/agents");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Agent allowlist");

  // §6 honest empty while no ledger record mentions a key.
  await expect(
    page.getByText("No agents yet. Your wallet is the only signer."),
  ).toBeVisible({ timeout: 20000 });
  // §4 screen #10's pinned line.
  await expect(page.getByText("Revoking takes effect at the next order")).toBeVisible();

  // Add: one tap, one owner signature, receipt renders.
  await page.getByLabel("Agent key").fill(AGENT_KEY);
  await page.getByRole("button", { name: "Add agent" }).click();
  await expect(page.getByText("Filled")).toBeVisible({ timeout: 15000 });
  expect(counters.policyCalls()).toBe(1);

  // A key the ledger has records for renders with its last order; revoke is
  // one tap + one signature and takes effect at the next order (§4 #10).
  shape.refusals = [refusalRowFixture()];
  await page.reload();
  const row = page.getByRole("listitem").filter({ hasText: AGENT_KEY });
  await expect(row).toBeVisible({ timeout: 20000 });
  await expect(row.getByText("UnauthorizedAgent")).toBeAttached();
  await row.getByRole("button", { name: "Revoke" }).click();
  await expect(
    page.getByText("Revoke this key? It takes effect at the next order."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect.poll(() => counters.policyCalls(), { timeout: 15000 }).toBe(2);
});

// --- §2 row 11: replay is recorded evidence, read-only -------------------------

test("replay_is_read_only", async ({ page }) => {
  const shape: Parameters<typeof mockApiPlane>[1] = { manifest: null };
  await mockApiPlane(page.context(), shape);

  await page.goto("/replay");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Replay");
  // §6: run registry empty → the honest empty, never a fabricated run.
  await expect(page.getByText("No recorded runs yet")).toBeVisible({ timeout: 20000 });

  // A recorded run renders beat by beat, fork-labelled, with zero write
  // affordances — replay presents evidence, never re-simulates (§3 flow C).
  shape.manifest = manifestFixture();
  await page.goto("/replay?run=fork-run-1&beat=2");
  await expect(page.getByRole("heading", { name: "Kill switch" })).toBeVisible({
    timeout: 20000,
  });
  await expect(page.getByText("The owner flipped the kill switch")).toBeVisible();
  await expect(page.getByText("The venue tripwire tripped.")).toBeVisible();
  await expect(page.getByText("Fork · mainnet-fork data").first()).toBeVisible();
  await expect(page.getByText("fork transaction — verify via the replay manifest")).toBeVisible();
  await expect(page.getByRole("main").getByRole("button")).toHaveCount(0);
  // The beat list navigates by links (?run=&beat= deep links, §2 URL state).
  await expect(
    page.getByRole("link", { name: "10× refused" }),
  ).toHaveAttribute("href", "/replay?run=fork-run-1&beat=1");
});

// --- §4 row 9: requested ≠ landed on the rescue row ---------------------------

test("rescue_receipt_renders_landed_without_the_waiting_line", async ({ page }) => {
  await installFakeWallet(page);
  await mockApiPlane(page.context(), {
    state: stateFixture("armed"),
    rope: ropeFixture(),
    positions: positionsFixture(),
  });
  // The close POST parks in flight until the test releases it — the waiting
  // state is observable.
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.context().route("**/api/rescue", async (route) => {
    await gate;
    return route.fulfill({
      json: { signature: "sig-rescue-1", slot: 1237, landedSlot: 1237, postState: "armed" },
    });
  });

  await page.goto("/armed");
  await page.getByRole("button", { name: "Reduce-only" }).click({ timeout: 20000 });
  await page.getByRole("button", { name: "Confirm" }).click();

  // In flight: the pinned requested line; nothing claims landed.
  await expect(page.getByText("Rescue requested — waiting to land")).toBeVisible({
    timeout: 15000,
  });
  await expect(page.getByText("Landed at slot")).toHaveCount(0);

  release?.();
  // Receipt lands: the landed line alone — the waiting line is gone, never
  // both (§4 row 9: never claimed landed and requested at once).
  await expect(page.getByText("Landed at slot")).toBeVisible({ timeout: 15000 });
  await expect(page.getByText("Rescue requested — waiting to land")).toHaveCount(0);
});

// --- owner identity: injected wallets expose PublicKey objects ----------------

test("connect_owner_normalizes_public_key_object", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).solana = {
      // Standard injected wallets expose a PublicKey OBJECT, not a string —
      // the owner session must normalize it, never guess.
      async connect() {
        return { publicKey: { toString: () => "4Nd1mBQtrMJVYVfKf2PJy9NZ8Z1tA9cWRmAThuMt3wfq" } };
      },
      async signMessage() {
        return new Uint8Array(64).fill(9);
      },
    };
  });
  await mockApiPlane(page.context(), { policy: receiptFixture("addAgent") });
  let ownerInBody: string | null | undefined;
  await page.context().route("**/api/policy", async (route) => {
    const body = route.request().postDataJSON() as { owner?: unknown };
    ownerInBody = typeof body.owner === "string" ? body.owner : null;
    return route.fulfill({ json: receiptFixture("addAgent") });
  });

  await page.goto("/agents");
  await page.getByLabel("Agent key").fill(AGENT_KEY);
  await page.getByRole("button", { name: "Add agent" }).click();

  await expect(page.getByText("Filled")).toBeVisible({ timeout: 15000 });
  await expect.poll(() => ownerInBody, { timeout: 15000 }).toBe(AUTHORITY);
});
