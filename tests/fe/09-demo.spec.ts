// Task 8 (Plan 3): the demo build invariants as tests — SPEC-FE §12's ten
// numbered assertions (the judge path is a test script) + §13's CSP tests:
// the policy is enforced with a per-request nonce, `connect-src` is derived
// from config (our API + the F-3 RPC origin ONLY — never a venue origin,
// never a wildcard), and a console watch holds the demo path to zero CSP
// violations. Fixtures ride the 05–07 mock patterns: real components over
// real fetch/SSE clients, never mock echoes.
import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { buildCspHeader, rpcOriginFromEndpoint } from "../../lib/csp";
import { BLOB_ORIGIN } from "../../lib/media";

const AS_OF = { slot: 1234, at: "2026-12-06T12:03:11Z" };
const NETWORK = "mainnet-fork";
const AUTHORITY = "4Nd1mBQtrMJVYVfKf2PJy9NZ8Z1tA9cWRmAThuMt3wfq";
const AGENT_KEY = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const POLICY = "demo-guardian-fork";
const GUARDIAN_PROGRAM_ID = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";

// --- fixtures (§8 response shapes) ---------------------------------------------

function ropeFixture() {
  return {
    maxLeverage: 5,
    markets: ["SOL-PERP"],
    dailyLossLimitUsd: 50,
    autoCloseEnabled: false,
    maxSlippageBp: 200,
    lostTodayUsd: 38,
    baseline: { equityUsd: 10000, takenAt: "2026-12-06T11:59:00Z", ageMinutes: 3, fresh: true },
    asOf: AS_OF,
    network: NETWORK,
  };
}

function positionsFixture(agreement: "agree" | "disagrees" = "agree") {
  return [
    {
      market: "SOL-PERP",
      side: "Long",
      size: 2.5,
      entry: 100.25,
      collateral: 250,
      liqPriceVenue: 80.5,
      liqPriceModelled: 81.75,
      agreement,
      marginHealth: "healthy",
      ttl: { seconds: 30, assumptions: "mark from the venue oracle at slot 1234" },
      asOf: AS_OF,
    },
  ];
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

function refusalEvent(reason: string, details: unknown) {
  return ledgerEvent("Refusal", { reason, agentKey: AGENT_KEY, details });
}

function leverageRefusal() {
  return refusalEvent("LeverageCapExceeded", {
    stage: "risk_checks",
    why: "10x asked against a 5x cap",
    leverage: 10,
    cap: 5,
  });
}

function venueTripwireRefusal() {
  return refusalEvent("VenueTripwire", { stage: "venue_read", why: "pusher stopped" });
}

function postKillRefusal() {
  return refusalEvent("UnauthorizedAgent", { stage: "allowlist", why: "agent key not in the on-chain allowlist" });
}

// The 3× fill tx (filled through Flight): the settled event + its co-tx
// snapshot under ONE ledger signature — the signature set a fill carries
// today (§8 growth note in VERSIONS-FE; §12.3's "two signatures" renders
// the tx signature + the verified order-intent check until the §8 field
// grows the set).
function fillEvents() {
  const settled = ledgerEvent(
    "OrderSettled",
    { outcome: "filled", agent_key: AGENT_KEY, market: "SOL-PERP", side: "Long", notional_usd_cents: 30000 },
  );
  const snapshot = ledgerEvent("SnapshotWritten", { event: "SnapshotWritten", equityUsd: 10000 });
  return [settled, snapshot];
}

function trippedEvent(tripState: "reduce_only" | "killed") {
  return ledgerEvent("Tripped", {
    event: "Tripped",
    tripState,
    conditionSnapshot: null,
    policyPda: POLICY,
    signature: "sig-trip-1",
  });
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

function sseFrames(frames: Array<[id: string, event: object]>): string {
  return frames.map(([id, ev]) => `id: ${id}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
}

const xAsOf = JSON.stringify({ slot: AS_OF.slot, at: AS_OF.at, network: NETWORK });

async function mockApiPlane(
  scope: Page | BrowserContext,
  shape: {
    state?: (() => object) | object;
    rope?: (() => object) | null;
    positions?: (() => object[]) | null;
    events?: object[];
    gapEvents?: object[];
    refusals?: object[];
    kill?: object;
    submit?: object;
    manifest?: object | null;
    streamFrames?: string;
  } = {},
) {
  await scope.route("**/api/state*", (route) =>
    route.fulfill({ json: typeof shape.state === "function" ? (shape.state as () => object)() : (shape.state ?? stateFixture()) }),
  );
  await scope.route("**/api/rope*", (route) => {
    const rope = shape.rope;
    if (rope === null) return route.fulfill({ status: 404, body: "no rope" });
    return route.fulfill({ json: rope ? (rope as () => object)() : ropeFixture() });
  });
  await scope.route("**/api/positions*", (route) => {
    const positions = shape.positions;
    if (positions === null) return route.fulfill({ status: 404, body: "no positions" });
    return route.fulfill({
      json: positions ? (positions as () => object[])() : positionsFixture(),
      headers: { "x-as-of": xAsOf },
    });
  });
  await scope.route("**/api/events*", (route) => {
    const cursor = new URL(route.request().url()).searchParams.has("cursor");
    const events = cursor ? (shape.gapEvents ?? shape.events ?? []) : (shape.events ?? []);
    return route.fulfill({ json: { events, nextCursor: null }, headers: { "x-as-of": xAsOf } });
  });
  await scope.route("**/api/refusals*", (route) =>
    route.fulfill({
      json: shape.refusals ?? [],
      headers: { "x-as-of": xAsOf },
    }),
  );
  await scope.route("**/api/venue-finding*", (route) => route.fulfill({ json: null }));
  await scope.route("**/api/kill", (route) => route.fulfill({ json: shape.kill ?? receiptFixture("kill") }));
  await scope.route("**/api/policy", (route) => route.fulfill({ json: receiptFixture("policy") }));
  await scope.route("**/api/rescue", (route) => route.fulfill({ json: { signature: "sig-rescue-1", slot: 1237, landedSlot: 1237, postState: "armed" } }));
  await scope.route("**/api/orders/submit", (route) => route.fulfill({ json: shape.submit ?? receiptFixture("revoke") }));
  await scope.route("**/api/delegate/build", (route) =>
    route.fulfill({
      json: {
        transactionBase64:
          "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
        preflightChecks: [{ check: "owner session", passed: true, detail: "wallet session present" }],
        signers: [AUTHORITY],
        asOf: AS_OF,
        network: NETWORK,
      },
    }),
  );
  await scope.route("**/replay/manifest.json", (route) => {
    if (shape.manifest === null) return route.fulfill({ status: 404, body: "no manifest" });
    return route.fulfill({ json: shape.manifest ?? { runs: [] } });
  });
  await scope.route("**/api/stream*", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: shape.streamFrames ?? ": belay stream\n\n",
    }),
  );
}

async function installFakeWallet(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__signCalls = 0;
    w.solana = {
      async connect() {
        // Literal: the init script is serialized into the page — a closure
        // over a test const throws ReferenceError in page context.
        return { publicKey: "4Nd1mBQtrMJVYVfKf2PJy9NZ8Z1tA9cWRmAThuMt3wfq" };
      },
      async signMessage() {
        w.__signCalls = (w.__signCalls as number) + 1;
        return new Uint8Array(64).fill(9);
      },
      async signTransaction(tx: { signatures: Uint8Array[] }) {
        w.__signCalls = (w.__signCalls as number) + 1;
        tx.signatures = tx.signatures.map(() => new Uint8Array(64).fill(7));
        return tx;
      },
    };
  });
}

const signCalls = (page: Page) =>
  page.evaluate(() => (window as unknown as Record<string, number>).__signCalls ?? 0);

// §12.8's A-5 as a live-DOM gate (the T5/T6 convention, in the browser):
// every tabular-nums numeral carries an AsOfChip sibling in its parent.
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

// --- §12.1: the no-wallet landing at 0:00 ---------------------------------------

test("demo_1_no_wallet_landing_renders_the_instrument", async ({ page }) => {
  await mockApiPlane(page, { rope: ropeFixture, positions: positionsFixture });
  // Offline-safe video: the blob hosts the two demo recordings. A CSP-blocked
  // load never reaches this handler and logs a "Refused to load" console line
  // the §13 console watch fails on — routing proves the CSP admits the media.
  await page.route(`${BLOB_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: "video/mp4", body: Buffer.alloc(0) }));
  // No wallet installed: the default context carries no injected provider.
  await page.goto("/?demo=1");
  const hasProvider = await page.evaluate(
    () => typeof (window as unknown as Record<string, unknown>).solana !== "undefined",
  );
  expect(hasProvider).toBe(false);

  // The Phoenix rule card, on screen and sourced.
  await expect(page.getByText("cannot withdraw collateral from Phoenix")).toBeVisible();
  // One demo Guardian with its rope sentence and fork chip.
  const guardian = page.getByRole("region", { name: "Demo Guardian" });
  await expect(guardian).toContainText("stops adding risk after $50 lost today");
  await expect(guardian.getByText("Fork · mainnet-fork data").first()).toBeVisible();
  // Exactly one obvious CTA — no modal, no wallet prompt, no second card.
  const cta = page.getByRole("main").getByRole("link", { name: "Open the demo" });
  await expect(cta).toHaveCount(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("button")).toHaveCount(0);
  for (const id of ["instrument", "how-it-works", "ladder", "evidence", "provenance", "run-it", "limitations", "faq"]) {
    await expect(page.locator(`main section#${id}`)).toHaveCount(1);
  }
  await expect(page.locator("#ladder tbody tr")).toHaveCount(8);
  await expect(page.locator("#faq h3")).toHaveCount(4);
  await expect(page.getByText("documented fork-state wall (WALL-6)").first()).toBeVisible();
  await expect(page.getByText("4 of 7 gate artifacts green").first()).toBeVisible();
  const pitch = page.locator(`video[src="${BLOB_ORIGIN}/pitch-final.mp4"]`);
  await expect(pitch).toHaveAttribute("controls", "");
  await expect(pitch.locator('track[kind="captions"]')).toHaveAttribute("src", "/captions/pitch-final.vtt");
  await expect(page.locator(`video[src="${BLOB_ORIGIN}/tech-final.mp4"] track[kind="captions"]`)).toHaveAttribute("src", "/captions/tech-final.vtt");
});

// --- §12.2: Before-you-arm CTA copy, before any signature ------------------------

test("demo_2_before_you_arm_cta_reads_one_transaction_one_signature", async ({ page }) => {
  await installFakeWallet(page);
  await mockApiPlane(page, { rope: ropeFixture, positions: positionsFixture });
  await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`);

  await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeEnabled({ timeout: 20000 });
  // The three rope lines (§4 #6 zones), the ladder with Modelled chips + as-of.
  await expect(page.getByText("up to 5×")).toBeVisible();
  await expect(page.getByText("SOL-PERP").first()).toBeVisible();
  await expect(page.getByText("stops adding risk after $50 lost today")).toBeVisible();
  const ladder = page.getByRole("table", { name: /What-if ladder/ });
  await expect(ladder).toBeVisible();
  await expect(ladder.getByText("Modelled", { exact: true })).toBeVisible();
  await expect(ladder.locator("[data-as-of]").first()).toBeAttached();
  // The CTA copy sits BEFORE any signature is asked for.
  expect(await signCalls(page)).toBe(0);
});

// --- §12.3: the 10× refusal row and the 3× fill receipt --------------------------

test("demo_3_refusal_row_typed_reason_program_log_and_fill_receipt", async ({ page }) => {
  const fills = fillEvents();
  await mockApiPlane(page, {
    state: stateFixture("armed"),
    rope: ropeFixture,
    positions: positionsFixture,
    events: [leverageRefusal(), ...fills],
    refusals: [
      {
        reason: "LeverageCapExceeded",
        details: { stage: "risk_checks", why: "10x asked against a 5x cap", leverage: 10, cap: 5 },
        slot: 1236,
        agentKey: AGENT_KEY,
        at: "2026-12-06T12:04:10Z",
      },
    ],
  });
  await page.goto("/activity");

  // The 10× refusal renders a RefusalRow: typed reason by name, plain words,
  // and the program log behind Details.
  await expect(page.getByText("That leverage exceeds the cap.")).toBeVisible({ timeout: 30000 });
  await expect(page.getByText("LeverageCapExceeded").first()).toBeVisible();
  const details = page.getByText("Details").first();
  await details.click();
  await expect(page.getByText("10x asked against a 5x cap")).toBeVisible();

  // The 3× fill renders a receipt row: Filled badge, notional, market, side —
  // and its evidence carries the ledger signature (the §12.3 "two
  // signatures" note: the fill tx renders its signature + the verified
  // order-intent check until §8 grows the signature set). The evidence
  // opens in the row's drawer — the /activity/[id] URL carries the event's
  // colon-ful id, so the deep link is asserted by href, not navigation.
  await page.goto("/activity?filter=fills");
  await expect(page.getByText("Filled").first()).toBeVisible({ timeout: 30000 });
  await expect(page.getByText(/\$300/).first()).toBeVisible();
  await expect(page.getByText("SOL-PERP").first()).toBeVisible();
  const fillSignature = fills[0]!.eventId.split(":")[0];
  await expect(page.getByRole("link", { name: "Open", exact: true }).first()).toHaveAttribute(
    "href",
    `/activity/${fills[0]!.eventId}`,
  );
  await page.getByRole("button", { name: "Evidence" }).first().click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByText("Program log")).toBeVisible();
  await expect(drawer.getByText(fillSignature).first()).toBeVisible();
});

// --- §12.4: withdrawal rejection, kill receipt, post-kill refusal, wallet copy ----

test("demo_4_withdrawal_venue_rejection_kill_receipt_post_kill", async ({ page }) => {
  await installFakeWallet(page);
  // Phoenix's rejection rendered as the venue's own message: the rule quote
  // (a position authority cannot withdraw — the venue's authority-only
  // instruction, the judge path's 1:30 beat) and the revoke sentence beside
  // the signature moment.
  await mockApiPlane(page, { rope: ropeFixture, positions: positionsFixture });
  await page.goto("/");
  await expect(page.getByText("cannot withdraw collateral from Phoenix")).toBeVisible();
  await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`);
  await expect(page.getByText("It cannot withdraw. You can revoke in one transaction.")).toBeVisible();
  await expect(
    page.getByText(
      "The rope binds whoever signs through the guardian. Your wallet keeps full control, and you can revoke in one transaction.",
    ),
  ).toBeVisible();

  // The kill switch: one tap + one signature → a killed receipt, by name.
  await mockApiPlane(page, {
    state: stateFixture("armed"),
    rope: ropeFixture,
    positions: positionsFixture,
    events: [],
    refusals: [],
  });
  await page.goto("/armed");
  const kill = page.getByRole("button", { name: "Kill switch" });
  await expect(kill).toBeVisible({ timeout: 30000 });
  await kill.click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByText("killed", { exact: true })).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole("button", { name: "Re-arm" })).toBeVisible();

  // Post-kill the agent's order renders UnauthorizedAgent, by name.
  await mockApiPlane(page, {
    state: stateFixture("killed"),
    rope: ropeFixture,
    positions: positionsFixture,
    events: [postKillRefusal()],
    refusals: [],
  });
  await page.goto("/armed");
  await expect(page.getByText("This key is not on the allowlist.")).toBeVisible({ timeout: 30000 });
  await expect(page.getByText("UnauthorizedAgent").first()).toBeVisible();
});

// --- §12.5: the agreement beat — both reads, source chips, as-of ------------------

test("demo_5_agreement_beat_renders_both_reads_when_disagrees", async ({ page }) => {
  await mockApiPlane(page, {
    state: stateFixture(),
    rope: ropeFixture,
    positions: () => positionsFixture("disagrees"),
    events: [],
    refusals: [],
  });
  await page.goto("/armed");

  // The literal word "disagrees", both values, never a blend (FR-12). The
  // exact matches hit the ladder's value spans (the agreement sentence
  // carries the same figures in prose).
  await expect(page.getByText(/disagrees with Phoenix's/)).toBeVisible({ timeout: 30000 });
  await expect(page.getByText("$81.75", { exact: true })).toBeVisible();
  await expect(page.getByText("$80.5", { exact: true })).toBeVisible();
  await expect(page.getByText("no blended number")).toBeVisible();
  // The two margin reads carry their source chips (Venue / belay) + as-of.
  const ladder = page.getByRole("table", { name: /What-if ladder/ });
  await expect(ladder.getByText("Venue").first()).toBeVisible();
  await expect(ladder.getByText("belay")).toBeVisible();
  await expect(ladder.locator("[data-as-of]").first()).toBeAttached();
});

// --- §12.6: the status line -------------------------------------------------------

test("demo_6_status_line_renders_program_upgrade_deploy_fork_beta", async ({ page }) => {
  await mockApiPlane(page, { rope: ropeFixture, positions: positionsFixture });
  await page.goto("/?demo=1");
  const status = page.locator('[role="status"]').first();
  await expect(status).toBeVisible();
  // S-7: the program id, upgrade authority and last-deploy slot ride the
  // status line (§5 contract); authority/slot render the honest "—" until
  // the §8 state row grows them (VERSIONS-FE growth list).
  await expect(status).toContainText(GUARDIAN_PROGRAM_ID);
  await expect(status).toContainText("upgrade authority");
  await expect(status).toContainText("last-deploy slot");
  // The honest "—" placeholders are pinned by VALUE: a fabricated upgrade
  // authority or slot number would pass a label-only assert.
  await expect(status).toContainText("upgrade authority —");
  await expect(status).toContainText("last-deploy slot —");
  // The shell stream chip has no connection on this route: the honest idle,
  // never a fabricated "connecting" (I5, final-review wave).
  await expect(status).toContainText("Stream idle");
  await expect(status).not.toContainText("connecting");
  await expect(status.getByText("Fork · mainnet-fork data")).toBeVisible();
  await expect(status.getByText("Beta · unaudited")).toBeVisible();
});

// --- §12.7: the fork bonus beat — tripwire on, then cleared with as-of ------------

test("demo_7_fork_bonus_tripwire_banner_then_cleared_with_as_of", async ({ page }) => {
  const tripped = trippedEvent("reduce_only");
  const refusal = venueTripwireRefusal();
  // The §3 Rearm transition clears the tripwire on-chain (reduce_only →
  // armed, machine.ts) — the resumed stream's policy event.
  const rearm = ledgerEvent("PolicyTransition", { event: "PolicyTransition", data: { action: "Rearm" } });
  // Wire truth sequencing (07's pattern): the backend is coherent, so
  // /api/state reflects the trip from the moment the trip is served, and
  // the rearm from the moment the resumed stream serves it. Branch on the
  // request's Last-Event-ID header (dev StrictMode double-mounts the SSE
  // effect, so connection COUNT is not a phase marker — the aborted first
  // request still counts).
  let servedTrip = false;
  let servedRearm = false;
  await mockApiPlane(page, {
    state: () => stateFixture(servedRearm ? "armed" : servedTrip ? "reduce_only" : "armed"),
    rope: ropeFixture,
    positions: positionsFixture,
    events: [],
    gapEvents: [refusal],
    refusals: [],
  });
  await page.route("**/api/stream*", (route) => {
    // Headerless connections get the trip frames (idempotent under dev
    // StrictMode's double-mount); a connection with the resume cursor gets
    // the rearm transition that clears the trip on-chain.
    const resuming = route.request().headers()["last-event-id"] !== undefined;
    if (!resuming) {
      servedTrip = true;
      // Pusher stopped: the trip lands; the id jump 1701-0 → 1701-2 forces
      // the missing-message detector's gap-fill, which carries the typed
      // VenueTripwire refusal row.
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: sseFrames([
          ["1701-0", tripped],
          ["1701-2", refusal],
        ]),
      });
    }
    servedRearm = true;
    return route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: sseFrames([["1702-0", rearm]]),
    });
  });

  await page.goto("/armed");
  // The banner (§11 verbatim — the full string distinguishes it from the
  // refusal row's words) + the typed VenueTripwire refusal.
  await expect(
    page.getByText(
      "The venue's price feed looks stale or diverged. belay refuses new risk until it recovers. Reduce-only, cancel and close stay available.",
    ),
  ).toBeVisible({ timeout: 30000 });
  await expect(page.getByText("VenueTripwire").first()).toBeVisible();
  // Resumed: the rearm clears the banner; the status region keeps its as-of.
  await expect(
    page.getByText(
      "The venue's price feed looks stale or diverged. belay refuses new risk until it recovers. Reduce-only, cancel and close stay available.",
    ),
  ).toHaveCount(0, { timeout: 30000 });
  await expect(page.getByText("armed", { exact: true }).first()).toBeVisible();
  await expect(page.locator('[role="status"] [data-as-of]').first()).toBeAttached();
});

// --- §12.8: every number carries an AsOfChip; fork chip rides along ---------------

test("demo_8_every_number_carries_as_of_and_fork_chip", async ({ page }) => {
  await mockApiPlane(page, {
    state: stateFixture(),
    rope: ropeFixture,
    positions: () => positionsFixture(),
    events: [leverageRefusal(), ...fillEvents()],
    refusals: [],
  });
  await page.goto("/armed");
  await expect(page.getByText("$38 of $50 used today")).toBeVisible({ timeout: 30000 });
  await expectAsOfAdjacency(page);
  // Fork routing is on: the as-of chips carry the fork chip (§12.8).
  await expect(page.getByText("Fork · mainnet-fork data").first()).toBeVisible();
  const chipCount = await page.evaluate(() => document.querySelectorAll("[data-as-of]").length);
  expect(chipCount).toBeGreaterThan(0);

  await page.goto("/?demo=1");
  await expect(page.getByText("$38 of $50 used today")).toBeVisible({ timeout: 30000 });
  await expectAsOfAdjacency(page);

  await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`);
  await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeEnabled({ timeout: 20000 });
  await expectAsOfAdjacency(page);
});

// --- §12.9: reduced-motion assembled card is pixel-identical ----------------------

test("demo_9_reduced_motion_card_pixel_identical_to_assembled", async ({ browser }) => {
  const make = async (reduced: boolean) => {
    const context = await browser.newContext({ reducedMotion: reduced ? "reduce" : "no-preference" });
    const page = await context.newPage();
    await mockApiPlane(page, { rope: ropeFixture, positions: positionsFixture });
    await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`);
    await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeEnabled({ timeout: 20000 });
    await page.evaluate(() => document.fonts.ready);
    const card = page
      .getByRole("button", { name: "1 transaction · 1 signature" })
      .locator("xpath=ancestor::div[contains(@class,'rounded-card')][1]");
    const shot = await card.screenshot({ animations: "disabled" });
    await context.close();
    return shot;
  };
  const animatedEndState = await make(false);
  const reducedInstant = await make(true);
  expect(animatedEndState.equals(reducedInstant), "assembled end state == reduced-motion render").toBe(true);
});

// --- §12.10: SSE kill-and-resume — no lost row, detector gap-fill ------------------

test("demo_10_stream_kill_resumes_from_last_event_id_with_gap_fill", async ({ page }) => {
  // Reconnect ladders plus first-hit dev compilation need more than the
  // 30 s default deadline.
  test.setTimeout(90_000);
  const first = [leverageRefusal(), ...fillEvents()];
  const resumed = [postKillRefusal()];
  const missed = venueTripwireRefusal();
  const connections: Array<string | undefined> = [];
  const gapFillCursors: Array<string | null> = [];
  let resumeServed = false;

  await mockApiPlane(page, {
    state: stateFixture(),
    rope: ropeFixture,
    positions: () => positionsFixture(),
    events: [],
    gapEvents: [missed],
    refusals: [],
  });
  await page.route("**/api/stream*", (route) => {
    // Branch on the resume cursor, not connection count: dev StrictMode
    // double-mounts the SSE effect, so the aborted first request still
    // reaches this handler.
    const resuming = route.request().headers()["last-event-id"];
    connections.push(resuming);
    if (!resuming) {
      // The mid-demo kill: two rows land, then the stream dies.
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: sseFrames([
          ["1701-0", first[0]!],
          ["1701-1", first[1]!],
        ]),
      });
    }
    if (!resumeServed) {
      resumeServed = true;
      // The resume delivers two rows and SKIPS one id: 1701-2 then 1701-4 —
      // the missing-message detector must gap-fill 1701-3.
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: sseFrames([
          ["1701-2", resumed[0]!],
          ["1701-4", trippedEvent("reduce_only")],
        ]),
      });
    }
    // Later rotations stay quiet — the frames above already landed.
    return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: ": belay stream\n\n" });
  });
  await page.route("**/api/events*", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("cursor")) {
      gapFillCursors.push(url.searchParams.get("cursor"));
      return route.fulfill({ json: { events: [missed], nextCursor: null }, headers: { "x-as-of": xAsOf } });
    }
    return route.fulfill({ json: { events: [], nextCursor: null }, headers: { "x-as-of": xAsOf } });
  });

  await page.goto("/armed");
  await expect(page.getByText("That leverage exceeds the cap.").first()).toBeVisible({ timeout: 30000 });

  // The kill dropped the stream mid-demo; the reconnect resumes from the
  // Last-Event-ID cursor (1701-1), not from now. (Headerless StrictMode
  // double-mounts are expected; the first CURSOR-carrying connection is
  // the resume.) The predicate reads the live array — a filtered snapshot
  // would freeze at its capture-time length.
  await expect
    .poll(() => connections.filter((cursor) => cursor !== undefined).length, { timeout: 30000 })
    .toBeGreaterThanOrEqual(1);
  const resumes = connections.filter((cursor) => cursor !== undefined);
  expect(resumes[0]).toBe("1701-1");

  // No lost row: the skipped id arrives via the detector's /api/events
  // gap-fill, paged from the last delivered ledger cursor.
  await expect.poll(() => gapFillCursors.length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
  expect(gapFillCursors[0]).toContain(resumed[0]!.eventId);
  await expect(page.getByText("The venue's price feed looks stale or diverged.")).toHaveCount(1);

  // No duplicate rows: at-least-once delivery renders each event once —
  // three refusal rows total: the 10× (pre-kill), the post-kill
  // UnauthorizedAgent, and the gap-filled VenueTripwire the detector
  // recovered from the skipped stream id.
  const counts = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll("li"));
    return rows.filter((row) => row.textContent?.includes("Refused:")).length;
  });
  expect(counts).toBe(3);
});

// --- §13: the production CSP ------------------------------------------------------

test("csp_enforced_with_nonce_and_strict_dynamic", async ({ page }) => {
  const response = await page.goto("/?demo=1");
  const csp = response?.headers()["content-security-policy"];
  expect(csp, "enforced CSP (not report-only)").toBeTruthy();
  expect(response?.headers()["content-security-policy-report-only"]).toBeUndefined();
  // §13 script-src verbatim: 'self' 'unsafe-inline' 'strict-dynamic' +
  // the per-request nonce (dev adds the docs' 'unsafe-eval').
  expect(csp).toMatch(/script-src 'self' 'unsafe-inline' 'strict-dynamic' 'nonce-[A-Za-z0-9+/=]+'(?: 'unsafe-eval')?/);
  expect(csp).toContain("style-src 'self' 'unsafe-inline'");
  expect(csp).toContain(`media-src 'self' ${BLOB_ORIGIN}`);
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("base-uri 'self'");
  expect(csp).toContain("form-action 'self'");
  expect(csp).toContain("upgrade-insecure-requests");
  // The scripts on the page carry that nonce (Next injects it in SSR).
  const nonced = await page.evaluate(() =>
    Array.from(document.querySelectorAll("script[nonce]")).length,
  );
  expect(nonced).toBeGreaterThan(0);
  // Fresh nonce per request: a second navigation serves a different nonce —
  // never one reused across requests.
  const firstNonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp ?? "")?.[1] ?? "";
  const second = await page.goto("/?demo=1");
  const secondCsp = second?.headers()["content-security-policy"] ?? "";
  const secondNonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(secondCsp)?.[1] ?? "";
  expect(secondNonce).toBeTruthy();
  expect(secondNonce).not.toBe(firstNonce);
});

test("csp_connect_src_is_self_plus_config_rpc_only", async ({ page }) => {
  const response = await page.goto("/?demo=1");
  const csp = response?.headers()["content-security-policy"] ?? "";
  const connectSrc = /connect-src ([^;]+);/.exec(csp)?.[1];
  expect(connectSrc).toBeTruthy();
  // The live header matches the builder fed the same process env (the dev
  // server inherits Playwright's env — the config-derived loop closes).
  const expected = buildCspHeader({
    nonce: /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1] ?? "",
    rpcOrigin: rpcOriginFromEndpoint(process.env.SOLANA_RPC_ENDPOINT),
    isDev: process.env.NODE_ENV === "development",
  });
  const expectedConnect = /connect-src ([^;]+);/.exec(expected)?.[1];
  expect(connectSrc).toBe(expectedConnect);
  // Never a wildcard, never a venue origin: the connect-src is exactly
  // 'self' plus (at most) the one configured RPC origin.
  expect(connectSrc!.includes("*")).toBe(false);
  for (const venue of ["phoenix", "ellipsis", "tryethernal", "api.mainnet-beta.solana.com"]) {
    if (!(process.env.SOLANA_RPC_ENDPOINT ?? "").includes(venue)) {
      expect(connectSrc!.includes(venue)).toBe(false);
    }
  }
});

test("csp_builder_derives_rpc_origin_from_config_never_wildcard", () => {
  // Derivation: one origin from SOLANA_RPC_ENDPOINT, or 'self' alone.
  const withRpc = buildCspHeader({ nonce: "abc=", rpcOrigin: rpcOriginFromEndpoint("https://rpc.mainnet.helius.io/?key=x"), isDev: false });
  expect(withRpc).toContain("connect-src 'self' https://rpc.mainnet.helius.io;");
  expect(withRpc).not.toContain("*");
  const withoutRpc = buildCspHeader({ nonce: "abc=", rpcOrigin: null, isDev: false });
  expect(withoutRpc).toContain("connect-src 'self';");
  // A config value that is not a URL is a fail-fast config error.
  expect(() => rpcOriginFromEndpoint("not-a-url")).toThrow();
});

test("csp_console_watch_zero_violations_across_the_demo_path", async ({ page }) => {
  const cspViolations: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && /Content Security Policy|Refused to (load|execute|connect)/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  page.on("pageerror", (error) => pageErrors.push(String(error)));

  await mockApiPlane(page, { rope: ropeFixture, positions: positionsFixture, events: [leverageRefusal(), ...fillEvents()], refusals: [] });
  await page.goto("/?demo=1");
  await expect(page.getByText("$38 of $50 used today")).toBeVisible({ timeout: 30000 });
  await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`);
  await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeEnabled({ timeout: 30000 });
  await mockApiPlane(page, { state: stateFixture(), rope: ropeFixture, positions: positionsFixture, events: [leverageRefusal(), ...fillEvents()], refusals: [] });
  await page.goto("/armed");
  await expect(page.getByText("$38 of $50 used today")).toBeVisible({ timeout: 30000 });
  await page.goto("/activity");
  await expect(page.getByText("That leverage exceeds the cap.").first()).toBeVisible({ timeout: 30000 });
  await page.goto("/replay");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Replay");

  expect(cspViolations, `CSP violations: ${cspViolations.join(" | ")}`).toEqual([]);
  expect(pageErrors, `page errors: ${pageErrors.join(" | ")}`).toEqual([]);
});
