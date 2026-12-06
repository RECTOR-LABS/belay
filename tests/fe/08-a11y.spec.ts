// Task 8 (Plan 3): accessibility — SPEC-FE §9 (WCAG 2.1 AA) + the §13
// header-presence check that rides the same twelve-route table. axe scans
// zero violations on every §2 route (the twelfth row renders as the
// not-found screen — the App Router has no /404 URL); a keyboard-only
// walkthrough completes the judge journey: skip-to-main from the shell, the
// arming form path, the three owner controls in one tab pass with Enter
// confirming, and the log's roving focus row → evidence drawer. The API
// plane is mocked at the browser context (the T6/T7 pattern) so axe scans
// the assembled UI, not skeletons. The Next dev overlay is excluded from
// scans: it is dev-only scaffolding (`nextjs-portal`), never product DOM.
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const AS_OF = { slot: 1234, at: "2026-12-06T12:03:11Z" };
const NETWORK = "mainnet-fork";
const AUTHORITY = "4Nd1mBQtrMJVYVfKf2PJy9NZ8Z1tA9cWRmAThuMt3wfq";
const AGENT_KEY = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

// --- fixtures (the §8 response shapes, per the 06/07 convention) -------------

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

function ledgerEvent(kind: string, payload: unknown, eventId = `sig-ev-${++eventSeq}:${KIND_IX[kind]}:${kind}`) {
  return {
    eventId,
    slot: 1236,
    kind,
    payload,
    digestSha256: "7f".repeat(32),
    receivedAt: "2026-12-06T12:04:10Z",
  };
}

function refusalEvent(reason = "LeverageCapExceeded") {
  return ledgerEvent("Refusal", {
    reason,
    agentKey: AGENT_KEY,
    details: { stage: "risk_checks", why: "10x asked against a 5x cap", leverage: 10, cap: 5 },
  });
}

function fillEvent() {
  return ledgerEvent("OrderSettled", {
    outcome: "filled",
    agent_key: AGENT_KEY,
    market: "SOL-PERP",
    side: "Long",
    notional_usd_cents: 30000,
  });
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
            event: refusalEvent(),
          },
        ],
      },
    ],
  };
}

const xAsOf = JSON.stringify({ slot: AS_OF.slot, at: AS_OF.at, network: NETWORK });

// §8.2 receipt + §4-row-14 build shapes: the owner-action endpoints are
// stubbed with PARSEABLE bodies (the keyboard journey exercises them for
// real — an unparsable stub renders the honest failure notice, not killed).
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

// A minimal valid serialized versioned transaction (the T6 fixture) — the
// sign bridge decodes it client-side.
const TX_BASE64 =
  "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

function buildFixture() {
  return {
    transactionBase64: TX_BASE64,
    preflightChecks: [{ check: "wallet session", passed: true, detail: "wallet session present" }],
    signers: [AUTHORITY],
    asOf: AS_OF,
    network: NETWORK,
  };
}

// The §4 rows across all twelve scans; every leg optional per route.
async function mockApiPlane(
  scope: Page,
  shape: {
    state?: object;
    rope?: (() => object) | null;
    positions?: (() => object[]) | null;
    events?: object[];
    refusals?: object[];
    manifest?: object | null;
    streamFrames?: string;
  } = {},
) {
  await scope.route("**/api/state*", (route) => route.fulfill({ json: shape.state ?? stateFixture() }));
  await scope.route("**/api/rope*", (route) => {
    const rope = shape.rope;
    if (rope === null) return route.fulfill({ status: 404, body: "no rope" });
    return route.fulfill({ json: rope ? rope() : ropeFixture() });
  });
  await scope.route("**/api/positions*", (route) => {
    const positions = shape.positions;
    if (positions === null) return route.fulfill({ status: 404, body: "no positions" });
    return route.fulfill({
      json: positions ? positions() : positionsFixture(),
      headers: { "x-as-of": xAsOf },
    });
  });
  await scope.route("**/api/events*", (route) =>
    route.fulfill({ json: { events: shape.events ?? [], nextCursor: null }, headers: { "x-as-of": xAsOf } }),
  );
  await scope.route("**/api/refusals*", (route) =>
    route.fulfill({ json: shape.refusals ?? [], headers: { "x-as-of": xAsOf } }),
  );
  await scope.route("**/api/venue-finding*", (route) => route.fulfill({ json: null }));
  await scope.route("**/api/kill", (route) => route.fulfill({ json: receiptFixture("kill") }));
  await scope.route("**/api/policy", (route) => route.fulfill({ json: receiptFixture("policy") }));
  await scope.route("**/api/rescue", (route) =>
    route.fulfill({ json: { signature: "sig-rescue-1", slot: 1237, landedSlot: 1237, postState: "armed" } }),
  );
  await scope.route("**/api/orders/submit", (route) => route.fulfill({ json: receiptFixture("revoke") }));
  await scope.route("**/api/account*", (route) =>
    route.fulfill({ json: { traderAccount: null, authority: AUTHORITY } }),
  );
  await scope.route("**/api/delegate/build", (route) => route.fulfill({ json: buildFixture() }));
  await scope.route("**/api/account/build", (route) => route.fulfill({ json: buildFixture() }));
  await scope.route("**/replay/manifest.json", (route) => {
    if (shape.manifest === null) return route.fulfill({ status: 404, body: "no manifest" });
    return route.fulfill({ json: shape.manifest ?? manifestFixture() });
  });
  await scope.route("**/api/stream*", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: shape.streamFrames ?? ": belay stream\n\n",
    }),
  );
}

// Fake injected wallet (G-1 demo surface) — the arming journey signs. The
// init script is serialized into the page, so the key is a literal there
// (a closure over a test const throws ReferenceError in page context).
async function installFakeWallet(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__signCalls = 0;
    w.solana = {
      async connect() {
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

// --- keyboard helpers (§9: every flow keyboard-complete) ----------------------

function describeActive(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const inMain = el instanceof Element && el.closest("main") !== null;
    if (!(el instanceof HTMLElement)) return { tag: "", text: "", id: "", inMain };
    return {
      tag: el.tagName,
      text: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim(),
      id: el.id,
      inMain,
    };
  });
}

/** Keyboard-only focus movement: Tab until activeElement matches, then
 * prove the browser treats it as keyboard focus (:focus-visible). `inMain`
 * scopes the match to main content (the top bar repeats some labels). */
async function tabTo(
  page: Page,
  want: { tag?: string; text?: string | RegExp; id?: string; inMain?: boolean },
  maxSteps = 40,
) {
  let last = await describeActive(page);
  for (let i = 0; i < maxSteps; i++) {
    await page.keyboard.press("Tab");
    last = await describeActive(page);
    const textOk =
      want.text === undefined ||
      (typeof want.text === "string" ? last.text.includes(want.text) : want.text.test(last.text));
    if ((want.tag === undefined || last.tag === want.tag) && textOk && (want.id === undefined || last.id === want.id) && (want.inMain === undefined || last.inMain === want.inMain)) {
      return last;
    }
  }
  throw new Error(`focus never reached ${JSON.stringify(want)}; landed on ${JSON.stringify(last)}`);
}

async function expectFocusVisible(page: Page) {
  const visible = await page.evaluate(() => {
    const el = document.activeElement;
    return el instanceof Element && el.matches(":focus-visible");
  });
  expect(visible, "keyboard focus lands in :focus-visible state").toBe(true);
}

// --- the twelve-route axe + CSP-header table (§2 rows 1–12) --------------------

type ScanRoute = {
  path: string;
  ready: (page: Page) => Promise<void>;
  mocks?: Parameters<typeof mockApiPlane>[1];
};

const SCAN_ROUTES: ScanRoute[] = [
  {
    path: "/",
    mocks: { rope: ropeFixture, positions: positionsFixture },
    ready: async (page) => {
      await expect(page.getByRole("heading", { level: 2, name: "Demo Guardian" })).toBeVisible({ timeout: 20000 });
      await expect(page.getByText("$38 of $50 used today")).toBeVisible();
    },
  },
  {
    path: "/connect",
    ready: async (page) => {
      await expect(page.getByRole("button", { name: "Connect a wallet" })).toBeVisible();
    },
  },
  {
    path: `/account/new?authority=${AUTHORITY}`,
    ready: async (page) => {
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Create trader account");
    },
  },
  {
    path: "/setup/rope?step=1",
    ready: async (page) => {
      await expect(page.getByText("Max leverage")).toBeVisible();
    },
  },
  {
    path: "/setup/limits?step=2",
    ready: async (page) => {
      await expect(page.getByText("Daily loss limit (USD)")).toBeVisible();
    },
  },
  {
    path: `/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`,
    mocks: { rope: ropeFixture, positions: positionsFixture },
    ready: async (page) => {
      // The assembled signature moment scans; the stagger must be done.
      await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeEnabled({ timeout: 20000 });
    },
  },
  {
    path: "/armed",
    mocks: { state: stateFixture(), rope: ropeFixture, positions: positionsFixture, events: [fillEvent()], refusals: [] },
    ready: async (page) => {
      await expect(page.getByRole("button", { name: "Kill switch" })).toBeVisible({ timeout: 30000 });
      await expect(page.getByText("$38 of $50 used today")).toBeVisible();
    },
  },
  {
    path: "/activity",
    mocks: { state: stateFixture(), rope: ropeFixture, positions: positionsFixture, events: [refusalEvent(), fillEvent()], refusals: [] },
    ready: async (page) => {
      await expect(page.getByText("That leverage exceeds the cap.").first()).toBeVisible({ timeout: 30000 });
    },
  },
  {
    path: "/activity/evt-demo-1",
    mocks: { events: [ledgerEvent("Refusal", { reason: "LeverageCapExceeded", agentKey: AGENT_KEY, details: { why: "10x asked" } }, "evt-demo-1")] },
    ready: async (page) => {
      await expect(page.getByText("Program log")).toBeVisible({ timeout: 30000 });
    },
  },
  {
    path: "/agents",
    mocks: { state: stateFixture(), events: [fillEvent()], refusals: [{ reason: "UnauthorizedAgent", details: null, slot: 1236, agentKey: AGENT_KEY, at: "2026-12-06T12:04:10Z" }] },
    ready: async (page) => {
      await expect(page.getByText(AGENT_KEY).first()).toBeVisible({ timeout: 30000 });
    },
  },
  {
    path: "/replay",
    mocks: {},
    ready: async (page) => {
      await expect(page.getByRole("heading", { name: "10× refused" })).toBeVisible({ timeout: 20000 });
    },
  },
  {
    path: "/no-such-route",
    ready: async (page) => {
      // §2 row 12: the error surface renders at the App Router's not-found.
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Page not found");
    },
  },
];

for (const route of SCAN_ROUTES) {
  test(`axe_zero_violations_and_csp_header_${route.path.replace(/[^a-z0-9]+/gi, "_")}`, async ({ page }) => {
    if (route.mocks) await mockApiPlane(page, route.mocks);
    const response = await page.goto(route.path);
    await route.ready(page);

    // §13: the production CSP header is present and ENFORCED (not
    // report-only) on every route. The full policy assertions live in 09.
    const csp = response?.headers()["content-security-policy"];
    expect(csp, "Content-Security-Policy header present and enforced").toBeTruthy();
    expect(csp).toContain("default-src 'self'");

    // §9: axe — WCAG 2.0/2.1 A+AA only (the §9 pin; WCAG 2.2 rules are out
    // of scope for this gate). Violations are listed in the failure.
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag21a", "wcag2aa", "wcag21aa"])
      .exclude("nextjs-portal") // dev-only overlay scaffolding, never shipped
      .analyze();
    expect(
      results.violations.map(
        (v) =>
          `${v.id} (${v.impact}): ${v.nodes
            .slice(0, 4)
            .map((n) => `${n.target.join(" ")} — ${n.failureSummary?.split("\n")[0] ?? ""}`)
            .join(" | ")}`,
      ),
    ).toEqual([]);
  });
}

// --- keyboard-only judge journey (§9) ------------------------------------------

test("keyboard_only_arming_journey_with_skip_link", async ({ page }) => {
  await installFakeWallet(page);
  await mockApiPlane(page, { rope: ropeFixture, positions: positionsFixture });

  // Skip-to-main from the shell (§9): first Tab reaches the skip link.
  await page.goto("/");
  await page.keyboard.press("Tab");
  const skip = await describeActive(page);
  expect(skip.text).toContain("Skip to main content");
  await expectFocusVisible(page);
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeVisible();
  await page.keyboard.press("Enter");
  const afterSkip = await describeActive(page);
  expect(afterSkip.id, "skip link moves focus into main").toBe("main");

  // The arming journey is a linear form path (§9): /connect → identity.
  await page.goto("/connect");
  await tabTo(page, { text: "Connect wallet", tag: "BUTTON", inMain: true });
  await expectFocusVisible(page);
  await page.keyboard.press("Enter"); // the fake wallet connects → /account/new

  // /account/new — the build/sign CTA is keyboard-reachable, Enter confirms.
  await expect(page).toHaveURL(new RegExp(`/account/new\\?authority=${AUTHORITY}`));
  await tabTo(page, { text: "Create trader account (1 signature)" });
  await expectFocusVisible(page);

  // /setup/rope — the leverage marks are a real radio group: arrow keys move
  // the selection; the market checkbox takes Space. The rope sentence only
  // assembles once BOTH the leverage and a market are set (the draft rule).
  await page.goto("/setup/rope?step=1");
  await tabTo(page, { tag: "INPUT" });
  await expectFocusVisible(page);
  await page.keyboard.press("ArrowRight");
  const sentence = page.getByText(/Your agent may open up to/);
  for (let stops = 0; (await sentence.count()) === 0 && stops < 10; stops++) {
    await tabTo(page, { tag: "INPUT" });
    await page.keyboard.press("Space");
  }
  await expect(sentence).toBeVisible();

  // /setup/limits — labelled inputs accept typed values by keyboard.
  await page.goto("/setup/limits?step=2");
  await tabTo(page, { id: "daily-loss" });
  await expectFocusVisible(page);
  await page.keyboard.type("50");
  await expect(page.getByText("Stops adding risk after $50 lost today")).toBeVisible();
  await tabTo(page, { id: "auto-close" });
  await page.keyboard.press("Space"); // the toggle toggles by keyboard
  await tabTo(page, { text: "Continue to Before you arm" });
  await expectFocusVisible(page);
  await page.keyboard.press("Enter");

  // /setup/confirm — the signature moment assembles, Enter confirms the arm.
  await expect(page).toHaveURL(/\/setup\/confirm\?step=3/);
  await mockApiPlane(page, { rope: ropeFixture, positions: positionsFixture });
  await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`);
  await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeEnabled({ timeout: 20000 });
  const signCallsBefore = await page.evaluate(() => (window as unknown as Record<string, number>).__signCalls ?? 0);
  await tabTo(page, { text: "1 transaction · 1 signature" });
  await expectFocusVisible(page);
  await page.keyboard.press("Enter");
  // Preflight checks render before the wallet is asked (§4 row 14); the fake
  // wallet signs; the §11 arming status line follows (never a spinner).
  await expect(page.getByText("Arming — signature submitted.")).toBeVisible({ timeout: 20000 });
  expect(await page.evaluate(() => (window as unknown as Record<string, number>).__signCalls ?? 0)).toBeGreaterThan(
    signCallsBefore,
  );
});

test("keyboard_three_owner_controls_one_tab_pass_enter_confirms", async ({ page }) => {
  await installFakeWallet(page);
  await mockApiPlane(page, {
    state: stateFixture("armed"),
    rope: ropeFixture,
    positions: positionsFixture,
    events: [],
    refusals: [],
  });
  await page.goto("/armed");
  await expect(page.getByRole("button", { name: "Reduce-only" })).toBeVisible({ timeout: 30000 });

  // The three owner controls sit in ONE consecutive tab pass (§9), each one
  // tap + one signature: Reduce-only → Kill switch → Revoke.
  await tabTo(page, { text: "Reduce-only", tag: "BUTTON" });
  await expectFocusVisible(page);
  await page.keyboard.press("Tab");
  expect((await describeActive(page)).text).toContain("Kill switch");
  await page.keyboard.press("Tab");
  expect((await describeActive(page)).text).toContain("Revoke");

  // Enter confirms: back to Kill switch (Shift+Tab), open the confirm row.
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alertdialog", { name: "Confirm" })).toBeVisible();
  await expect(
    page.getByText("Stop the agent? It will be refused entirely. Your wallet is unaffected."),
  ).toBeVisible();
  await tabTo(page, { text: "Confirm", tag: "BUTTON" });
  await expectFocusVisible(page);
  await page.keyboard.press("Enter");
  // The receipt lands; killed is rendered by name; Re-arm is the way back.
  await expect(page.getByRole("button", { name: "Re-arm" })).toBeVisible({ timeout: 20000 });
  await expect(page.getByText("killed", { exact: true })).toBeVisible();
});

test("keyboard_log_roving_focus_row_to_drawer", async ({ page }) => {
  await mockApiPlane(page, {
    state: stateFixture(),
    rope: ropeFixture,
    positions: positionsFixture,
    events: [refusalEvent(), fillEvent()],
    refusals: [],
  });
  await page.goto("/armed");
  const row = page.getByText("That leverage exceeds the cap.").first();
  await expect(row).toBeVisible({ timeout: 30000 });

  // The log is a list with roving focus (§9: "roving focus row → detail"):
  // Tab lands on the row itself, the next stop is the row's Details
  // disclosure (Enter unfolds the program log), then the Evidence trigger
  // opens the drawer.
  await tabTo(page, { tag: "LI" });
  await expectFocusVisible(page);
  await page.keyboard.press("Tab");
  const details = await describeActive(page);
  expect(details.text, "row's next stop is its Details disclosure").toContain("Details");
  await page.keyboard.press("Enter");
  await expect(page.getByText("10x asked against a 5x cap")).toBeVisible();
  await page.keyboard.press("Tab");
  const trigger = await describeActive(page);
  expect(trigger.text, "detail's next stop is the Evidence trigger").toContain("Evidence");
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  const inside = await page.evaluate(() => {
    const el = document.activeElement;
    return el instanceof Element && el.closest('[role="dialog"]') !== null;
  });
  expect(inside, "focus moves into the opened evidence drawer").toBe(true);
  await expect(page.getByText("Program log")).toBeVisible();
  // Escape closes the keyboard-complete drawer; focus returns to the trigger.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const returned = await describeActive(page);
  expect(returned.text).toContain("Evidence");
});

// --- §9 reduced motion: final states render instantly ---------------------------

test("reduced_motion_renders_final_states_instantly", async ({ browser }) => {
  const context = await browser.newContext({ reducedMotion: "reduce" });
  const page = await context.newPage();
  await mockApiPlane(page, { rope: ropeFixture, positions: positionsFixture });
  await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`);
  // No stagger wait: under prefers-reduced-motion the card is fully formed
  // at first paint (§9) — the CTA is enabled the moment the data is there.
  await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeEnabled({ timeout: 20000 });
  const still = await page.evaluate(
    () => document.querySelectorAll('[class*="animate-in"]').length,
  );
  expect(still, "no stagger animation runs under reduced motion").toBe(0);
  await context.close();
});
