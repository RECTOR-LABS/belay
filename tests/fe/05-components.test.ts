// Task 5 (Plan 3): signature components — SPEC-FE §5 component contracts,
// §8.2 receipt rendering, §7 per-failure UX, SPEC-UIUX §11 binding copy and
// §6 critical distinctions. Components render node-side via
// react-dom/server (pure presentational, no browser needed); the §12 A-5
// invariant helper gates every data number behind an adjacent AsOfChip.
import { test, expect } from "@playwright/test";
import { createElement as h } from "react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AsOfChip, assertAsOfAdjacency } from "../../components/as-of-chip.tsx";
import { ForkChip } from "../../components/fork-chip.tsx";
import { RopeMeter } from "../../components/rope-meter.tsx";
import { LeverageMeter } from "../../components/leverage-meter.tsx";
import { RefusalRow, refusalCopy } from "../../components/refusal-row.tsx";
import { WhatIfLadder } from "../../components/what-if-ladder.tsx";
import type { LadderLevel } from "../../components/what-if-ladder.tsx";
import {
  EvidenceDrawer,
  EvidenceBody,
  eventSummary,
} from "../../components/evidence-drawer.tsx";
import { BeforeYouArm } from "../../components/before-you-arm.tsx";
import type { ArmingState } from "../../components/before-you-arm.tsx";
import { StreamChip } from "../../components/fe/stream-chip.tsx";
import {
  reportStreamStatus,
  streamStatusSnapshot,
  subscribeStreamStatus,
} from "../../lib/stream-status.ts";
import type {
  AsOf,
  PositionItem,
  Receipt,
  RefusalItem,
  RopeResponse,
} from "../../shared/schemas/api.ts";
import type { LedgerEvent } from "../../shared/schemas/events.ts";

// --- fixtures (shared Plan 2 schema shapes) ---------------------------------

let seq = 0;

const asOf: AsOf = { slot: 1234, at: "2026-12-06T12:03:11Z" };

function rope(over: Partial<RopeResponse> = {}): RopeResponse {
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
    ...over,
  };
}

function position(over: Partial<PositionItem> = {}): PositionItem {
  return {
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
    asOf,
    ...over,
  };
}

function refusal(over: Partial<RefusalItem> = {}): RefusalItem {
  return {
    reason: "LeverageCapExceeded",
    details: "program log: post-fill leverage 10 > cap 5",
    slot: 1234,
    agentKey: "agent-1",
    at: "2026-12-06T12:03:11Z",
    ...over,
  };
}

function receipt(over: Partial<Receipt> = {}): Receipt {
  return {
    signature: `sig-${++seq}`,
    policyPda: "pda-1",
    kind: "delegate",
    outcome: "pending",
    refusalReason: null,
    slot: 1234,
    landedSlot: null,
    asOf: { slot: 1234 },
    network: "mainnet-fork",
    checks: [],
    ...over,
  };
}

function ledgerEvent(over: Partial<LedgerEvent> = {}): LedgerEvent {
  return {
    eventId: "evt-1",
    slot: 1234,
    kind: "OrderSettled",
    payload: { outcome: "filled" },
    digestSha256: "digest-abc",
    receivedAt: "2026-12-06T12:03:11Z",
    ...over,
  };
}

// §11 binding copy is asserted against visible text, not markup shape
// (entity-decoded, whitespace-collapsed).
const text = (el: ReactNode) =>
  renderToStaticMarkup(el)
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

// --- BeforeYouArm — the signature component (SPEC-FE §5, SPEC-UIUX §1a) -----

const armProps = {
  rope: rope(),
  positions: [position()],
  onArm: () => {},
};

test("before_you_arm_resolving_renders_staggered_lines_and_inert_cta", () => {
  const html = renderToStaticMarkup(
    h(BeforeYouArm, { ...armProps, state: "resolving", arming: { phase: "idle" } }),
  );
  // The three rope lines with the §11 honesty family…
  const t = text(h(BeforeYouArm, { ...armProps, state: "resolving", arming: { phase: "idle" } }));
  expect(t).toContain("up to 5×");
  expect(t).toContain("SOL-PERP");
  expect(t).toContain("stops adding risk after $50 lost today");
  // CTA inert while resolving, §12.2 text before any signature.
  expect(html).toContain('disabled=""');
  expect(t).toContain("1 transaction · 1 signature");
  // 80 ms stagger: per-line delays, 300 ms per beat.
  expect(html).toContain("animation-delay:80ms");
  expect(html).toContain("animation-delay:160ms");
  expect(html).toContain("animation-delay:240ms");
  expect(html).toContain("motion-safe:animate-in");
  // The what-if ladder draws with as-of and Modelled chips (§12.2).
  expect(t).toContain("Liquidation (venue)");
  expect(t).toContain("Liquidation (modelled)");
  expect(t).toContain("Modelled");
  expect(t).toContain("mark from the venue oracle at slot 1234");
});

test("before_you_arm_assembled_enables_cta_and_is_fully_formed", () => {
  const html = renderToStaticMarkup(h(BeforeYouArm, { ...armProps, state: "assembled", arming: { phase: "idle" } }));
  expect(html).not.toContain('disabled=""');
  // Assembled renders statically: no stagger classes left.
  expect(html).not.toContain("motion-safe:animate-in");
  expect(html).not.toContain("animation-delay");
  const t = text(h(BeforeYouArm, { ...armProps, state: "assembled", arming: { phase: "idle" } }));
  expect(t).toContain("up to 5×");
  expect(t).toContain("stops adding risk after $50 lost today");
});

test("before_you_arm_arming_renders_status_line_not_spinner", () => {
  const arming: ArmingState = { phase: "submitted", receipt: receipt({ outcome: "pending" }) };
  const el = h(BeforeYouArm, { ...armProps, state: "assembled", arming });
  const html = renderToStaticMarkup(el);
  const t = text(el);
  // SPEC-UIUX §11 arming copy, verbatim, with the signature.
  expect(t).toContain(
    "Arming — signature submitted. Waiting for the delegation to land on-chain…",
  );
  expect(t).toMatch(/sig-\d+/);
  // A status line, not an animation: no spinner, no pulse.
  expect(html).not.toContain("animate-spin");
  expect(html).not.toContain("animate-pulse");
  // The completed card stays fully formed behind the status line.
  expect(t).toContain("up to 5×");
});

test("before_you_arm_failed_refused_renders_section7_inline", () => {
  const arming: ArmingState = {
    phase: "failed",
    receipt: receipt({ outcome: "refused", refusalReason: "NotDelegated" }),
  };
  const el = h(BeforeYouArm, { ...armProps, state: "assembled", arming });
  const html = renderToStaticMarkup(el);
  const t = text(el);
  // §7: what failed (plain words), typed code folded in Details, one safe
  // next action.
  expect(html).toContain('role="alert"');
  expect(t).toContain("The account is not delegated to the guardian.");
  expect(t).toContain("NotDelegated");
  expect(t).toContain("Sign DelegateTrader again (1 signature)");
});

test("before_you_arm_failed_refused_without_reason_renders_no_default", () => {
  // §8.3: never a default answer — a refused receipt whose refusalReason is
  // null renders honestly: no invented enum, no safe-next-action line.
  const arming: ArmingState = {
    phase: "failed",
    receipt: receipt({ outcome: "refused", refusalReason: null }),
  };
  const el = h(BeforeYouArm, { ...armProps, state: "assembled", arming });
  const t = text(el);
  expect(t).toContain("Refused — the receipt carries no typed reason.");
  expect(t).not.toContain("ConditionNotMet");
  expect(t).not.toContain("Reason:");
  expect(t).toMatch(/sig-\d+/);
  expect(renderToStaticMarkup(el)).toContain('role="alert"');
});

test("before_you_arm_failed_unknown_renders_unknown_literally", () => {
  const arming: ArmingState = {
    phase: "failed",
    receipt: receipt({ outcome: "unknown" }),
  };
  const el = h(BeforeYouArm, { ...armProps, network: "mainnet-fork", state: "assembled", arming });
  const t = text(el);
  // §7 outcome: unknown — the literal word, the signature, the slot; never
  // guessed as filled or failed.
  expect(t).toContain("Unknown");
  expect(t).not.toContain("Filled");
  expect(t).not.toContain("Refused:");
  expect(t).toMatch(/sig-\d+/);
  expect(t).toContain("1234");
  // Fork data: no explorer claim, the replay manifest line instead.
  expect(t).toContain("fork transaction — verify via the replay manifest");
});

test("before_you_arm_failed_unknown_fork_claim_is_network_scoped", () => {
  // §8.3: the fork claim rides the network, like the EvidenceBody footer —
  // an unknown-provenance receipt (no network) renders NO claim, never a
  // false "fork transaction" instruction.
  const arming: ArmingState = {
    phase: "failed",
    receipt: receipt({ outcome: "unknown" }),
  };
  const noNetwork = text(h(BeforeYouArm, { ...armProps, state: "assembled", arming }));
  expect(noNetwork).not.toContain("fork transaction — verify via the replay manifest");
  const forked = text(h(BeforeYouArm, { ...armProps, network: "mainnet-fork", state: "assembled", arming }));
  expect(forked).toContain("fork transaction — verify via the replay manifest");
});

// --- RopeMeter (SPEC-FE §5; S-10 honesty family; Review Focus #3) -----------

const meterBase = {
  lostTodayUsd: 38,
  dailyLossLimitUsd: 50,
  asOf: { slot: 1234, at: "2026-12-06T12:03:11Z" },
  baseline: { fresh: true, ageMinutes: 3 },
};

test("rope_meter_renders_text_first_value_with_accent_band", () => {
  const el = h(RopeMeter, meterBase);
  expect(text(el)).toContain("$38 of $50 used today");
  // The single accent band (aria-hidden — the value lives in the text).
  const html = renderToStaticMarkup(el);
  expect(html).toMatch(/bg-accent/);
  expect(html).toContain("aria-hidden");
});

test("stale_baseline_swaps_to_banner", () => {
  const el = h(RopeMeter, {
    ...meterBase,
    baseline: { fresh: false, ageMinutes: 74 },
  });
  const t = text(el);
  // SPEC-UIUX §11 StaleBaseline banner, verbatim, with {n} measured.
  expect(t).toContain(
    "Today's baseline is 74 minutes old, so new risk is refused. Closing and cancelling still work. Refresh the baseline (1 signature).",
  );
  // The one-signature refresh CTA.
  expect(t).toContain("Refresh the baseline (1 signature)");
  expect(renderToStaticMarkup(el)).toMatch(/role="alert"/);
  // Last good values stay, marked stale with as-of (§4 row 3).
  expect(t).toContain("$38 of $50 used today");
  expect(renderToStaticMarkup(el)).toContain('data-freshness="stale"');
});

test("rope_meter_never_invents_a_percentage", () => {
  const t = text(h(RopeMeter, meterBase));
  expect(t).not.toContain("%");
});

// --- LeverageMeter (SPEC-FE §5: text-first like every meter) -----------------

test("leverage_meter_renders_text_first_with_as_of", () => {
  const el = h(LeverageMeter, {
    maxLeverage: 5,
    markets: ["SOL-PERP", "ETH-PERP"],
    asOf,
  });
  const t = text(el);
  expect(t).toContain("5×");
  expect(t).toContain("SOL-PERP");
  expect(t).toContain("ETH-PERP");
  expect(renderToStaticMarkup(el)).toContain("data-as-of");
});

// --- RefusalRow (SPEC-FE §5; SPEC-UIUX §11 refusal row) ----------------------

test("refusal_row_renders_plain_words_typed_enum_and_details_disclosure", () => {
  const el = h(RefusalRow, { refusal: refusal() });
  const html = renderToStaticMarkup(el);
  const t = text(el);
  // Plain words first, typed reason enum, Details disclosure.
  expect(t).toContain("Refused:");
  expect(t).toContain("Reason:");
  expect(t).toContain("LeverageCapExceeded");
  expect(t).toContain("Details");
  expect(html).toContain("<details");
  // The program-log excerpt lives behind the disclosure.
  expect(html).toContain("post-fill leverage 10 &gt; cap 5");
  // Icon + text always present (§8: never colour alone).
  expect(html).toContain("<svg");
  // As-of adjacency on the slot.
  expect(html).toContain("data-as-of");
  assertAsOfAdjacency(html);
});

test("refusal_row_is_a_persistent_focusable_list_item_linked_to_activity", () => {
  const el = h(RefusalRow, { refusal: refusal(), href: "/activity/evt-1" });
  const html = renderToStaticMarkup(el);
  // Never toast-only: a persistent list row, roving-focusable.
  expect(html).toContain('role="listitem"');
  expect(html).toMatch(/tabindex="0"/i);
  expect(html).toContain('href="/activity/evt-1"');
  // Every closed enum has a §7 plain-words line and a safe next action.
  for (const reason of [
    "UnauthorizedAgent",
    "NotDelegated",
    "AlreadyDelegated",
    "TraderAccountExists",
    "NoTraderAccount",
    "StaleBaseline",
    "DailyLossLimit",
    "MarketNotAllowed",
    "ExposureCapExceeded",
    "LeverageCapExceeded",
    "SlippageBandExceeded",
    "VenueTripwire",
    "ConditionNotMet",
    "BadReturnData",
    "OwnerOnly",
    "VenueReadStale",
    "UpstreamFatal",
  ] as const) {
    expect(refusalCopy(reason).words.length).toBeGreaterThan(0);
  }
});

// --- EvidenceDrawer / EvidenceBody (SPEC-FE §5, §8.2; Review Focus #2) -------

const bodyBase = {
  event: ledgerEvent(),
  signature: "5SigFakeForTestOnlyNotARealSignatureValue",
  slot: 1234,
  landedSlot: 1235 as number | null,
  checks: [
    { check: "leverage within cap", passed: true, detail: "post-fill 3× ≤ 5×" },
    { check: "market allowlisted", passed: false, detail: "DOGE-PERP not found" },
  ],
  policyPda: "pda-1",
  outcome: "filled" as const,
  refusalReason: null,
  asOf: { slot: 1235 },
  network: "mainnet-fork" as "mainnet-fork" | "mainnet" | null,
};

test("evidence_sections_render_in_spec_order", () => {
  const el = h(EvidenceBody, bodyBase);
  const html = renderToStaticMarkup(el);
  const t = text(el);
  // §5 order: plain-word summary, receipt fields, checks table, program
  // log, signature/explorer.
  const idx = (s: string) => t.indexOf(s);
  expect(idx(eventSummary(ledgerEvent()))).toBeGreaterThanOrEqual(0);
  expect(idx("Filled")).toBeGreaterThan(idx(eventSummary(ledgerEvent())));
  expect(idx("Receipt")).toBeGreaterThan(idx("Filled"));
  expect(idx("Checks")).toBeGreaterThan(idx("Receipt"));
  expect(idx("Program log")).toBeGreaterThan(idx("Checks"));
  // Drawer shell composes (Radix renders portalled content client-side).
  expect(typeof renderToStaticMarkup(h(EvidenceDrawer, { ...bodyBase, open: true }))).toBe("string");
});

test("evidence_receipt_renders_fixed_field_set_with_optionals_as_dash", () => {
  const el = h(EvidenceBody, { ...bodyBase, landedSlot: null, refusalReason: null });
  const t = text(el);
  for (const label of [
    "Signature",
    "Policy PDA",
    "Kind",
    "Outcome",
    "Refusal reason",
    "Slot",
    "Landed slot",
    "Network",
  ]) {
    expect(t).toContain(label);
  }
  expect(t).toContain("pda-1");
  expect(t).toContain("OrderSettled");
  // Optionals null render "—", never absent (§8.2).
  expect(t).toContain("—");
});

test("evidence_checks_table_renders_pass_fail_words", () => {
  const t = text(h(EvidenceBody, bodyBase));
  expect(t).toContain("Passed");
  expect(t).toContain("Failed");
  expect(t).toContain("leverage within cap");
  expect(t).toContain("DOGE-PERP not found");
});

test("unknown_outcome_renders_literally", () => {
  const el = h(EvidenceBody, {
    ...bodyBase,
    outcome: "unknown" as const,
    network: "mainnet" as const,
  });
  const t = text(el);
  // §8: the literal word, never guessed as filled or failed; §7 action:
  // verify on explorer (mainnet data).
  expect(t).toContain("Unknown");
  expect(t).not.toContain("Filled");
  expect(t).not.toContain("Waiting to land");
  const html = renderToStaticMarkup(el);
  expect(html).toMatch(/href="https:\/\/solscan\.io\/tx\//);
});

test("fork_signature_has_no_explorer_link", () => {
  const el = h(EvidenceBody, {
    ...bodyBase,
    outcome: "unknown" as const,
    network: "mainnet-fork" as const,
  });
  const html = renderToStaticMarkup(el);
  const t = text(el);
  // Raw signature + slot, no external link, the manifest line (§5).
  expect(t).toContain("fork transaction — verify via the replay manifest");
  expect(t).toContain("5SigFakeForTestOnlyNotARealSignatureValue");
  expect(t).toContain("1234");
  expect(html).not.toMatch(/href="https:\/\/solscan\.io\/tx\//);
  expect(html).not.toMatch(/href="https?:\/\/(?!localhost)/);
});

test("evidence_footer_gates_fork_claim_on_fork_network", () => {
  // §8.3: never a default answer — an unknown network (event-sourced
  // bodies, /replay reuse) carries no provenance claim: no fork-manifest
  // line, no explorer link.
  const unknownNet = h(EvidenceBody, {
    ...bodyBase,
    outcome: "unknown" as const,
    network: undefined,
  });
  expect(text(unknownNet)).not.toContain(
    "fork transaction — verify via the replay manifest",
  );
  expect(text(unknownNet)).not.toContain("Verify on explorer");
  expect(renderToStaticMarkup(unknownNet)).not.toMatch(
    /href="https?:\/\/(?!localhost)/,
  );
  // The labelled paths are unchanged: fork claim only on fork data,
  // explorer only on mainnet data.
  expect(
    text(
      h(EvidenceBody, {
        ...bodyBase,
        outcome: "unknown" as const,
        network: "mainnet-fork" as const,
      }),
    ),
  ).toContain("fork transaction — verify via the replay manifest");
  expect(
    renderToStaticMarkup(
      h(EvidenceBody, {
        ...bodyBase,
        outcome: "unknown" as const,
        network: "mainnet" as const,
      }),
    ),
  ).toMatch(/Verify on explorer/);
});

// --- WhatIfLadder (SPEC-FE §5; SPEC-UIUX §6 source chips, §8 DOM table) ------

const ladderLevels: LadderLevel[] = [
  { label: "Entry", price: 100.25, source: "venue", asOf },
  { label: "Mark", price: 101, source: "venue", asOf },
  {
    label: "Limit price level",
    price: 102.5,
    source: "modelled",
    asOf,
    assumptions: "entry + 2 bp slippage band",
  },
  { label: "Liquidation (venue)", price: 80.5, source: "venue", asOf },
];

test("what_if_ladder_is_a_dom_table_with_modelled_chips_and_as_of", () => {
  const el = h(WhatIfLadder, { market: "SOL-PERP", levels: ladderLevels });
  const html = renderToStaticMarkup(el);
  const t = text(el);
  // A table in the DOM (visually a ladder, semantically rows), with caption.
  expect(html).toContain("<table");
  expect(html).toContain("<caption");
  expect(t).toContain("What-if ladder — SOL-PERP");
  expect(t).toContain("Entry");
  expect(t).toContain("Mark");
  expect(t).toContain("Limit price level");
  expect(t).toContain("Liquidation (venue)");
  // Source chips per §6, Modelled chip + assumption line on computed rows.
  expect(t).toContain("Venue");
  expect(t).toContain("belay");
  expect(t).toContain("Modelled");
  expect(t).toContain("entry + 2 bp slippage band");
  // Every number carries its as-of (A-5).
  expect((html.match(/data-as-of/g) ?? []).length).toBeGreaterThanOrEqual(4);
  assertAsOfAdjacency(html);
});

// --- AsOfChip + ForkChip (SPEC-FE §5) ----------------------------------------

test("as_of_chip_renders_slot_time_freshness_and_fork_label", () => {
  const full = text(h(AsOfChip, { ...asOf, freshness: "live", network: null }));
  expect(full).toContain("slot 1234 · 12:03:11 UTC");
  expect(text(h(AsOfChip, { slot: 1234, network: null }))).toContain("slot 1234");
  expect(text(h(AsOfChip, { at: "2026-12-06T12:03:11Z", network: null }))).toContain(
    "12:03:11 UTC",
  );
  // Honest absence from the envelope (§4): the chip renders "—".
  expect(text(h(AsOfChip, { network: null }))).toContain("—");
  // delayed/stale/disagrees dims and adds the enum word.
  const delayed = h(AsOfChip, { ...asOf, freshness: "delayed", network: null });
  expect(text(delayed)).toContain("delayed");
  expect(renderToStaticMarkup(delayed)).toContain('data-freshness="delayed"');
  // Fork routing appends the fork label (§11).
  expect(text(h(AsOfChip, { ...asOf, network: "mainnet-fork" }))).toContain(
    "Fork · mainnet-fork data",
  );
});

test("fork_chip_renders_only_for_fork_routing", () => {
  const html = renderToStaticMarkup(h(ForkChip, { network: "mainnet-fork" }));
  expect(text(h(ForkChip, { network: "mainnet-fork" }))).toContain(
    "Fork · mainnet-fork data",
  );
  expect(html).toContain("<svg");
  // Never on mainnet reads.
  expect(renderToStaticMarkup(h(ForkChip, { network: null }))).toBe("");
  expect(renderToStaticMarkup(h(ForkChip, { network: "mainnet" }))).toBe("");
});

// --- §12 invariant helper (A-5 render gate) ----------------------------------

test("missing_as_of_chip_fails_build", () => {
  // A number with an adjacent AsOfChip passes.
  expect(() =>
    assertAsOfAdjacency(
      '<div><span class="tabular-nums">$38</span><span data-as-of="slot 1234">slot 1234</span></div>',
    ),
  ).not.toThrow();
  // A bare numeric value without an adjacent chip fails the build.
  expect(() =>
    assertAsOfAdjacency(
      '<div><span class="tabular-nums">$38</span><span>of $50</span></div>',
    ),
  ).toThrow(/as-of/i);
  // A chip elsewhere in the tree is not adjacency.
  expect(() =>
    assertAsOfAdjacency(
      '<div><p><span class="tabular-nums">$38</span></p><p><span data-as-of="slot 1234"></span></p></div>',
    ),
  ).toThrow(/as-of/i);
});

// --- Reduced motion (§12.9 proxy; SPEC-UIUX §10) ------------------------------

test("before_you_arm_renders_static_under_reduced_motion", () => {
  const html = renderToStaticMarkup(
    h(BeforeYouArm, { ...armProps, state: "resolving", arming: { phase: "idle" } }),
  );
  // The stagger only ever rides motion-safe utilities — the global
  // reduced-motion clamp resolves the card instantly and fully formed.
  expect(html).not.toMatch(/(?:^|\s)(?:animate-in|fade-in|duration-300)/);
  expect(html).toContain("motion-safe:animate-in");
});

// --- §11 binding copy, verbatim (S-10 drift gate) -----------------------------

test("binding_copy_is_verbatim", () => {
  const confirm = text(
    h(BeforeYouArm, { ...armProps, state: "assembled", arming: { phase: "idle" } }),
  );
  expect(confirm).toContain(
    "Open positions can keep losing after the limit. The limit stops new risk; it does not close positions.",
  );
  expect(confirm).toContain(
    "The rope binds whoever signs through the guardian. Your wallet keeps full control, and you can revoke in one transaction.",
  );
  expect(confirm).toContain("1 transaction · 1 signature");
  expect(text(h(RopeMeter, meterBase))).toContain("$38 of $50 used today");
  expect(text(h(ForkChip, { network: "mainnet-fork" }))).toContain(
    "Fork · mainnet-fork data",
  );
  // The refusal row pattern from the copy deck.
  const row = text(h(RefusalRow, { refusal: refusal() }));
  expect(row).toContain("Refused:");
  expect(row).toContain("Reason:");
  expect(row).toContain("Details");
});

// --- I5 (final-review wave): the shell stream chip is store-fed ---------------

test("status_line_stream_chip_holds_honest_idle_without_a_connection", () => {
  // The shell StatusLine renders the chip from the shared SSE status store;
  // with no connection on this route (and in every server render) the honest
  // idle shows — never the old fabricated "connecting" default. (The chip
  // inside the real shell is pinned browser-side in 09's demo_6.)
  const t = text(h(StreamChip));
  expect(t).toContain("Stream idle");
  expect(t).not.toContain("connecting");
});

test("stream_status_store_reports_transitions_and_notifies_subscribers", () => {
  const seen: (string | null)[] = [];
  const unsubscribe = subscribeStreamStatus(() => seen.push(streamStatusSnapshot()));
  reportStreamStatus("connected");
  expect(streamStatusSnapshot()).toBe("connected");
  reportStreamStatus("resuming");
  reportStreamStatus("offline");
  expect(seen).toEqual(["connected", "resuming", "offline"]);
  // Closing the connection (the SSE client reports null) is the honest idle
  // again, and an unsubscribed listener hears nothing more.
  unsubscribe();
  reportStreamStatus(null);
  expect(streamStatusSnapshot()).toBe(null);
  expect(seen).toEqual(["connected", "resuming", "offline"]);
});
