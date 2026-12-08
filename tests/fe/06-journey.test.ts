// Task 6 (Plan 3): the arming journey screens — SPEC-UIUX §3 flows A/B over
// the five journey routes (§2 rows 1–6), the §4 fetch rows they consume
// (rows 2, 14, 15, 16), and the §12 build invariants they pin (landing
// demo instrument with no wallet, Review Focus #1 reload-restore, Review
// Focus #5). Browser tests against `next dev` with the API plane mocked at
// the browser context (the journey screens fetch parsed data client-side via
// lib/api.ts — the only layer Playwright can intercept; the dev server has
// no Neon/Redis). Binding copy asserted verbatim from SPEC-UIUX §11.
import { test, expect, type Page, type Route } from "@playwright/test";

// --- fixtures (§8 response shapes) -------------------------------------------

const AS_OF = { slot: 1234, at: "2026-12-06T12:03:11Z" };
const NETWORK = "mainnet-fork";
const AUTHORITY = "4Nd1mBQtrMJVYVfKf2PJy9NZ8Z1tA9cWRmAThuMt3wfq";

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
    slot: 1235,
    landedSlot: 1235,
    asOf: { slot: 1235, at: "2026-12-06T12:04:00Z" },
    network: NETWORK,
    checks: [],
  };
}

// A minimal valid serialized versioned transaction (v0 message, one signer
// — the payer — and no instructions), produced from the installed
// @solana/web3.js so the sign bridge's client-side decode succeeds.
const TX_BASE64_FIXTURE =
  "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";

// Mocks the §8 rows the journey screens consume; returns counters the tests
// use to prove data is refetched (Review Focus #1).
async function mockApiPlane(
  page: Page,
  shape: {
    rope?: (() => object) | 400 | null;
    positions?: (() => object[]) | 400 | null;
    account?: object | null;
    accountBuild?: object | null;
    delegateBuild?: object | null;
    submit?: object | null;
  } = {},
) {
  let ropeCalls = 0;
  let positionsCalls = 0;
  let accountCalls = 0;
  let accountBuildCalls = 0;
  let submitCalls = 0;
  const xAsOf = JSON.stringify({ slot: AS_OF.slot, at: AS_OF.at, network: NETWORK });

  await page.route("**/api/rope*", (route) => {
    ropeCalls += 1;
    const rope = shape.rope;
    if (rope === 400) return route.fulfill({ status: 400, body: "bad request" });
    if (rope === null || rope === undefined) return route.fulfill({ status: 404, body: "no rope" });
    return route.fulfill({ json: rope() });
  });
  await page.route("**/api/positions*", (route) => {
    positionsCalls += 1;
    const positions = shape.positions;
    if (positions === 400) return route.fulfill({ status: 400, body: "bad request" });
    if (positions === null || positions === undefined)
      return route.fulfill({ status: 404, body: "no positions" });
    return route.fulfill({ json: positions(), headers: { "x-as-of": xAsOf } });
  });
  await page.route("**/api/account?*", (route) => {
    accountCalls += 1;
    if (shape.account === null || shape.account === undefined)
      return route.fulfill({ status: 500, body: "account leg offline" });
    return route.fulfill({ json: shape.account });
  });
  await page.route("**/api/account/build", (route) => {
    accountBuildCalls += 1;
    if (shape.accountBuild === null || shape.accountBuild === undefined)
      return route.fulfill({ status: 500, body: "build leg offline" });
    return route.fulfill({ json: shape.accountBuild });
  });
  await page.route("**/api/delegate/build", (route) => {
    if (shape.delegateBuild === null || shape.delegateBuild === undefined)
      return route.fulfill({ status: 500, body: "build leg offline" });
    return route.fulfill({ json: shape.delegateBuild });
  });
  await page.route("**/api/orders/submit", (route) => {
    submitCalls += 1;
    if (shape.submit === null || shape.submit === undefined)
      return route.fulfill({ status: 500, body: "submit leg offline" });
    return route.fulfill({ json: shape.submit });
  });

  return {
    ropeCalls: () => ropeCalls,
    positionsCalls: () => positionsCalls,
    accountCalls: () => accountCalls,
    accountBuildCalls: () => accountBuildCalls,
    submitCalls: () => submitCalls,
  };
}

// Installs a fake injected wallet (the G-1 demo wallet surface): connect
// resolves, signTransaction records its call and parks on a test-controlled
// gate so a test can prove the preflight checks rendered BEFORE the
// signature was asked for (§4 rows 14/16).
async function installFakeWallet(page: Page) {
  await page.addInitScript(() => {
    const { promise: signGate, resolve: releaseSign } = Promise.withResolvers<void>();
    const w = window as unknown as Record<string, unknown>;
    w.__signCalls = 0;
    w.__releaseSign = () => releaseSign();
    w.solana = {
      async connect() {
        return { publicKey: "4Nd1mBQtrMJVYVfKf2PJy9NZ8Z1tA9cWRmAThuMt3wfq" };
      },
      async signTransaction(tx: { signatures: Uint8Array[] }) {
        w.__signCalls = (w.__signCalls as number) + 1;
        await signGate;
        tx.signatures = tx.signatures.map(() => new Uint8Array(64).fill(7));
        return tx;
      },
    };
  });
}

const signCalls = (page: Page) =>
  page.evaluate(() => (window as unknown as Record<string, number>).__signCalls ?? 0);

// §12 A-5 as a live-DOM gate: every tabular-nums element carries a data-as-of
// sibling in the same parent (the T5 gate convention, asserted in the browser).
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

// --- §12.1 / Review Focus #5: the no-wallet landing ---------------------------

test("no_wallet_landing_renders_demo_instrument", async ({ page }) => {
  const counters = await mockApiPlane(page, {
    rope: ropeFixture,
    positions: positionsFixture,
  });
  // No wallet installed: the default context carries no injected provider.
  await page.goto("/");
  const hasProvider = await page.evaluate(
    () => typeof (window as unknown as Record<string, unknown>).solana !== "undefined",
  );
  expect(hasProvider).toBe(false);

  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "One transaction delegates. Every order after that walks the rope — leverage, market allowlist, daily loss.",
  );

  // The Phoenix rule, on screen and sourced (frozen judge-path beat 0:00).
  const rule = page.getByText("cannot withdraw collateral from Phoenix");
  await expect(rule).toBeVisible();

  // One live demo Guardian: rope sentence, meters, position, fork chip.
  const guardian = page.getByRole("region", { name: "Demo Guardian" });
  await expect(guardian).toContainText("Demo Guardian");
  await expect(guardian).toContainText("stops adding risk after $50 lost today");
  await expect(guardian).toContainText("$38 of $50 used today");
  await expect(guardian).toContainText("SOL-PERP");
  await expect(guardian).toContainText("Modelled");
  await expect(guardian.getByText("Fork · mainnet-fork data").first()).toBeVisible();

  // Exactly one obvious CTA (§9): no modal, no wallet prompt, no second card.
  const cta = page.getByRole("main").getByRole("link", { name: "Open the demo" });
  await expect(cta).toHaveCount(1);
  await expect(cta).toHaveAttribute("href", "/replay");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("button")).toHaveCount(0);

  // The demo data actually came from the §4 row-2 read (fetched, not baked).
  expect(counters.ropeCalls()).toBeGreaterThan(0);
  expect(counters.positionsCalls()).toBeGreaterThan(0);

  await expectAsOfAdjacency(page);
});

// --- §3 flow B: paste preview with the honest empty ----------------------------

test("paste_preview_renders_honest_empty_without_trader_account", async ({ page }) => {
  const counters = await mockApiPlane(page, {
    account: { outcome: "refused", refusalReason: "NoTraderAccount", asOf: AS_OF, network: NETWORK },
    positions: positionsFixture,
  });
  await page.goto("/connect?mode=paste");

  // The read-only preview line is on the screen before anything is pasted.
  await expect(page.getByText("Previewing an address is read-only")).toBeVisible();

  await page.getByLabel("Address").fill(AUTHORITY);
  await page.getByRole("button", { name: "Preview" }).click();

  // Honest empty, verbatim (§4 row 15), plus the flow-B banner verbatim.
  await expect(
    page.getByText("No Phoenix trader account for this wallet"),
  ).toBeVisible();
  await expect(
    page.getByText("Preview only — read-only. Nothing is delegated and nothing is signed."),
  ).toBeVisible();
  // StrictMode dev remount refetches (§4: at-least-once upstream, rendering
  // idempotent) — the lookup happened, at least once.
  expect(counters.accountCalls()).toBeGreaterThanOrEqual(1);
});

test("connect_paste_field_rejects_malformed_address_without_lookup", async ({ page }) => {
  const counters = await mockApiPlane(page, {});
  await page.goto("/connect?mode=paste");
  await page.getByLabel("Address").fill("not-a-solana-address");
  await page.getByRole("button", { name: "Preview" }).click();

  await expect(
    page.getByText("That does not look like a Solana address"),
  ).toBeVisible();
  expect(counters.accountCalls()).toBe(0);
});

test("connect_wallet_cancel_renders_honest_words_without_crash", async ({ page }) => {
  // A real wallet (Phantom/Backpack) rejects the connect promise when the
  // user cancels — §7: the failure renders words, the rejection is handled,
  // no crash, no navigation.
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).solana = {
      async connect() {
        throw new Error("User rejected the request.");
      },
    };
  });
  await page.goto("/connect");
  // The panel's action shares its accessible name with the top-bar wallet
  // control — scope to main so the placeholder (banner) is never clicked.
  await page.getByRole("main").getByRole("button", { name: "Connect wallet" }).click();

  await expect(
    page.getByText("The wallet did not connect — it may have declined."),
  ).toBeVisible();
  expect(page.url()).toContain("/connect");
  expect(pageErrors).toEqual([]);
});

// --- §4 row 16: /account/new — build, preflight, sign, submit ------------------

function accountBuildTx() {
  return {
    transactionBase64: TX_BASE64_FIXTURE,
    preflightChecks: [
      { check: "Account rent", passed: true, detail: "0.0012 SOL" },
      { check: "Phoenix program readable", passed: true, detail: "program id on the fork" },
    ],
    signers: [AUTHORITY],
    asOf: AS_OF,
    network: NETWORK,
  };
}

test("account_new_build_renders_preflight_before_sign_prompt", async ({ page }) => {
  await installFakeWallet(page);
  const counters = await mockApiPlane(page, {
    accountBuild: accountBuildTx(),
    submit: receiptFixture("account"),
  });
  await page.goto(`/account/new?authority=${AUTHORITY}`);

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Create trader account");
  // The current-authority readout and the plain-words cost line (§4 screen 3).
  await expect(page.getByText("Owner", { exact: true })).toBeVisible();
  await expect(page.getByText(AUTHORITY).first()).toBeVisible();
  await expect(page.getByText("Cost: the account rent")).toBeVisible();

  await page.getByRole("button", { name: "Create trader account (1 signature)" }).click();

  // Preflight checks render BEFORE the wallet is asked to sign (§4 row 16):
  // the fake provider parks inside signTransaction, so visibility here proves
  // the order.
  await expect(page.getByRole("rowheader", { name: "Account rent" })).toBeVisible();
  await expect(page.getByText("Passed").first()).toBeVisible();
  // The provider was asked to sign only after the checks rendered; the fake
  // provider parks inside signTransaction, so visibility above proves the
  // order. Poll: the wallet SDK lazy-loads on first sign and the dev-server
  // compile can lag under parallel tests.
  await expect
    .poll(() => signCalls(page), { timeout: 15000 })
    .toBe(1);

  await page.evaluate(() => (window as unknown as Record<string, () => void>).__releaseSign());

  // Submit lands the receipt: filled renders the §8 outcome word + continue.
  await expect(page.getByText("Filled")).toBeVisible();
  await expect(page.getByText("Trader account created.")).toBeVisible();
  const next = page.getByRole("link", { name: "Continue to the rope" });
  await expect(next).toHaveAttribute("href", "/setup/rope?step=1");
  expect(counters.submitCalls()).toBe(1);
  await expectAsOfAdjacency(page);
});

test("account_new_trader_account_exists_renders_typed_row_with_next_step", async ({ page }) => {
  await installFakeWallet(page);
  const counters = await mockApiPlane(page, {
    accountBuild: {
      outcome: "refused",
      refusalReason: "TraderAccountExists",
      asOf: AS_OF,
      network: NETWORK,
    },
  });
  await page.goto(`/account/new?authority=${AUTHORITY}`);
  await page.getByRole("button", { name: "Create trader account (1 signature)" }).click();

  await expect(
    page.getByText("A Phoenix trader account already exists for this wallet."),
  ).toBeVisible();
  // The typed reason renders behind Details (§5) — assert attachment, not
  // visibility.
  await expect(page.getByText("TraderAccountExists")).toBeAttached();
  // The next step per §4 row 16, and no sign prompt ever produced.
  await expect(page.getByRole("link", { name: "Preview on /connect" })).toBeVisible();
  expect(await signCalls(page)).toBe(0);
  expect(counters.submitCalls()).toBe(0);
});

// --- Setup steps 1–3: ?step= deep links + reload restore -----------------------

test("setup_steps_deep_link_by_step_param", async ({ page }) => {
  await page.goto("/setup/rope?step=1");
  await expect(page.getByRole("navigation", { name: "Setup steps" })).toContainText(
    "Step 1 of 3",
  );
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Setup — rope");

  await page.goto("/setup/limits?step=2");
  await expect(page.getByRole("navigation", { name: "Setup steps" })).toContainText(
    "Step 2 of 3",
  );
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Setup — limits");

  // The step-2 agent key routes to the existing /agents surface (the
  // reworded honest caption — each add is one owner signature there, no
  // surprise second signature at the arm moment).
  await expect(
    page.getByText("Add keys on /agents after arming — each add is one owner signature."),
  ).toBeVisible();

  await page.goto("/setup/confirm?step=3");
  await expect(page.getByRole("navigation", { name: "Setup steps" })).toContainText(
    "Step 3 of 3",
  );
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Before you arm");
});

test("reload_mid_flow_restores_step", async ({ page }) => {
  const counters = await mockApiPlane(page, {
    rope: ropeFixture,
    positions: positionsFixture,
  });
  const url = `/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`;
  await page.goto(url);
  await expect(page.getByRole("navigation", { name: "Setup steps" })).toContainText(
    "Step 3 of 3",
  );
  await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeVisible();
  const ropeCallsBefore = counters.ropeCalls();

  await page.reload();

  // Same step from the URL, data refetched, completed card rendered from the
  // fetch — never dependent on having watched the resolve animation.
  await expect(page.getByRole("navigation", { name: "Setup steps" })).toContainText(
    "Step 3 of 3",
  );
  await expect(page.getByText("stops adding risk after $50 lost today").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeEnabled({
    timeout: 1000,
  });
  expect(counters.ropeCalls()).toBeGreaterThan(ropeCallsBefore);

  // The page-level zones of the Before-you-arm screen (SPEC-UIUX §4 #6).
  await expect(page.getByText("It cannot withdraw. You can revoke in one transaction.")).toBeVisible();
  await expect(
    page.getByText(
      "Auto-close is off. Turn it on to allow a reduce-only market close at the limit — gaps and halts can land beyond the limit.",
    ),
  ).toBeVisible();
  await expect(page.getByText("belay is a beta program. It has not been audited.")).toBeVisible();
});

test("setup_cta_disabled_with_reason", async ({ page }) => {
  // Fresh deep link, no rope touched in this session and none served: the arm
  // CTA stays disabled and says why.
  await page.goto("/setup/confirm?step=3");
  const cta = page.getByRole("button", { name: "1 transaction · 1 signature" });
  await expect(cta).toBeDisabled();
  await expect(page.getByText("The rope is incomplete")).toBeVisible();
  await expect(page.getByText("set the daily loss limit in step 2")).toBeVisible();
  // And the one safe action for the other missing check.
  await expect(page.getByText("No owner wallet yet")).toBeVisible();
  await expect(page.getByRole("link", { name: "Connect or paste an address" })).toBeVisible();
});

test("arm_cta_waits_for_the_last_staggered_line", async ({ page }) => {
  const counters = await mockApiPlane(page, {
    rope: ropeFixture,
    positions: positionsFixture,
  });
  // Freeze every animation so no real animationend fires during the test —
  // the stagger is driven by synthetic ends dispatched per line below.
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = "li { animation-play-state: paused !important; }";
      document.head.appendChild(style);
    });
  });
  // Fresh arrival (navigate, not reload): the stagger runs, CTA inert.
  await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`);
  const cta = page.getByRole("button", { name: "1 transaction · 1 signature" });
  await expect(cta).toBeDisabled();

  // Mid-stagger: three rope lines, still carrying the resolve animation.
  const lineCount = await page.evaluate(
    () => document.querySelectorAll("main ul li").length,
  );
  expect(lineCount).toBe(3);
  const resolveClassOf = (index: number) =>
    page.evaluate(
      (i) => document.querySelectorAll("main ul li")[i].className,
      index,
    );
  expect(await resolveClassOf(1)).toContain("animate-in");
  expect(await resolveClassOf(2)).toContain("animate-in");

  // The FIRST line's end must not flip to assembled (animationend bubbles).
  await page.evaluate(() => {
    document
      .querySelectorAll("main ul li")
      [0].dispatchEvent(new Event("animationend", { bubbles: true }));
  });
  await expect(cta).toBeDisabled();
  expect(await resolveClassOf(1)).toContain("animate-in");

  // The LAST line's end is the resolve completion: assembled, static.
  await page.evaluate(() => {
    const lis = document.querySelectorAll("main ul li");
    lis[lis.length - 1].dispatchEvent(new Event("animationend", { bubbles: true }));
  });
  await expect(cta).toBeEnabled();
  expect(await resolveClassOf(0)).not.toContain("animate-in");
  expect(await resolveClassOf(1)).not.toContain("animate-in");
  expect(counters.ropeCalls()).toBeGreaterThanOrEqual(1);
});

// --- §6 honest empty: pre-arming reads 404 into the empty card -----------------

test("positions_404_pre_arming_renders_honest_empty_card_with_enabled_cta", async ({ page }) => {
  // Pre-arming there is no policy row, so the policy-keyed positions read
  // 404s (policy_not_found) — that is the §6 HONEST EMPTY, not a transport
  // failure: the Before-you-arm card renders with "No open positions" and
  // the arm CTA enabled, and the §7 "could not be read" notice never does.
  const counters = await mockApiPlane(page, {
    rope: ropeFixture,
    positions: null, // 404 (the mock plane's honest-empty leg)
  });
  await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}&demo=1`);

  await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeEnabled();
  await expect(page.getByText("No open positions")).toBeVisible();
  await expect(page.getByText("The positions could not be read — belay could not reach its data.")).toHaveCount(0);
  // The read really happened (and 404d) — the empty is the read's honest
  // result, not a skipped leg.
  expect(counters.positionsCalls()).toBeGreaterThanOrEqual(1);
  await expectAsOfAdjacency(page);
});

test("rope_and_positions_404_pre_arming_render_no_false_transport_notice", async ({ page }) => {
  // A fresh authority (no demo row, no draft in this session): both keyed
  // reads 404 pre-arming. Honest empty on both legs — the §7 transport
  // notices ("could not be read — could not reach its data") are reserved
  // for transport/schema failures and never render here; the incomplete
  // rope renders its own honest reason.
  await mockApiPlane(page, { rope: null, positions: null });
  await page.goto(`/setup/confirm?step=3&authority=${AUTHORITY}`);

  await expect(page.getByText("The rope could not be read — belay could not reach its data.")).toHaveCount(0);
  await expect(page.getByText("The positions could not be read — belay could not reach its data.")).toHaveCount(0);
  await expect(page.getByText("The rope is incomplete")).toBeVisible();
  await expect(page.getByRole("button", { name: "1 transaction · 1 signature" })).toBeDisabled();
});
