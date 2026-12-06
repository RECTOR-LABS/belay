"use client";

import { CircleQuestionMark } from "lucide-react";
import { cn } from "cn";
import type { PositionItem, Receipt, RopeResponse } from "../shared/schemas/api.ts";
import { formatUsd } from "../lib/format.ts";
import { AsOfChip } from "./as-of-chip.tsx";
import type { Network } from "./fork-chip.tsx";
import { KEEPS_LOSING } from "./rope-meter.tsx";
import { refusalCopy } from "./refusal-row.tsx";
import { WhatIfLadder } from "./what-if-ladder.tsx";
import type { LadderLevel } from "./what-if-ladder.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardContent } from "./ui/card.tsx";

export type RopeSnapshot = RopeResponse;
export type Position = PositionItem;

// ArmingState — receipt-driven (§3): the pending receipt keeps the `arming`
// status line; a refused/unknown receipt resolves the §7 inline screen. It
// exits only by an event or a receipt, never by a timer.
export type ArmingState =
  | { phase: "idle" }
  | { phase: "submitted"; receipt: Receipt }
  | { phase: "failed"; receipt: Receipt };

// Binding copy — SPEC-UIUX §11, never re-worded.
const AGENT_SCOPED =
  "The rope binds whoever signs through the guardian. Your wallet keeps full control, and you can revoke in one transaction.";
const ARMING_STATUS =
  "Arming — signature submitted. Waiting for the delegation to land on-chain…";
const FORK_VERIFY = "fork transaction — verify via the replay manifest";

// The what-if ladder's levels, from what a position can honestly derive:
// entry and both liquidation reads (§4 row 2 — what-if source data is
// server-side; mark/limit rows arrive with the journey task's what-if feed).
function levelsOf(position: Position): LadderLevel[] {
  return [
    { label: "Entry", price: position.entry, source: "venue", asOf: position.asOf },
    {
      label: "Liquidation (venue)",
      price: position.liqPriceVenue,
      source: "venue",
      asOf: position.asOf,
    },
    {
      label: "Liquidation (modelled)",
      price: position.liqPriceModelled,
      source: "modelled",
      asOf: position.asOf,
      assumptions: position.ttl.assumptions,
    },
  ];
}

// §7 inline failure screen for the arming receipt: refused renders plain
// words + the typed reason folded into Details + one safe next action;
// unknown renders the literal word, the signature, the slot — never guessed.
function ArmingFailed({ receipt }: { receipt: Receipt }) {
  if (receipt.outcome === "unknown") {
    return (
      <div
        role="alert"
        className="flex flex-col gap-1 rounded-card border border-risk-high/40 bg-surface p-3"
      >
        <p className="flex items-center gap-1 text-sm">
          <CircleQuestionMark aria-hidden className="size-4 text-risk-medium" />
          Unknown
        </p>
        <p className="flex flex-wrap items-center gap-1 text-micro text-text-muted">
          Signature{" "}
          <span className="break-all font-mono">{receipt.signature}</span> ·{" "}
          <span className="tabular-nums">{receipt.slot}</span>
          <AsOfChip slot={receipt.asOf.slot} at={receipt.asOf.at} />
        </p>
        <p className="text-micro text-text-muted">{FORK_VERIFY}</p>
      </div>
    );
  }
  // §8.2: a refused receipt normally carries its typed reason — but §8.3
  // forbids a default answer when it does not: no invented enum, no action.
  const reason = receipt.refusalReason;
  if (reason === null) {
    return (
      <div
        role="alert"
        className="flex flex-col gap-1 rounded-card border border-risk-high/40 bg-surface p-3"
      >
        <p className="text-sm">Refused — the receipt carries no typed reason.</p>
        <p className="mt-1 font-mono text-micro break-all text-text-muted">
          Signature {receipt.signature}
        </p>
      </div>
    );
  }
  const { words, action } = refusalCopy(reason);
  return (
    <div
      role="alert"
      className="flex flex-col gap-1 rounded-card border border-risk-high/40 bg-surface p-3"
    >
      <p className="text-sm">Refused: {words}</p>
      <details>
        <summary className="cursor-pointer text-micro uppercase tracking-wide text-text-secondary">
          Details
        </summary>
        <p className="mt-1 text-sm">
          Reason:{" "}
          <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">
            {receipt.refusalReason}
          </code>
          .
        </p>
        <p className="mt-1 font-mono text-micro break-all text-text-muted">
          Signature {receipt.signature}
        </p>
      </details>
      {action ? <p className="text-sm text-text-secondary">{action}</p> : null}
    </div>
  );
}

// BeforeYouArm — the signature component (SPEC-FE §5, SPEC-UIUX §1a; route
// /setup/confirm). resolving: the three rope lines resolve in an 80 ms
// stagger (motion-safe only — under prefers-reduced-motion the card renders
// statically, fully formed); assembled: CTA reads "1 transaction · 1
// signature"; arming: a status line, not a spinner; failed: the §7 screen
// inline. The rope lines' as-of is the day baseline the rules are measured
// from (baseline.takenAt).
export function BeforeYouArm({
  rope,
  positions,
  state,
  onArm,
  arming,
  network,
}: {
  rope: RopeSnapshot;
  positions: Position[];
  state: "resolving" | "assembled";
  onArm: () => void;
  arming: ArmingState;
  network?: Network;
}) {
  // The component's four states (§5) derive from the pinned props: the
  // submitted phase renders as `arming`, the failed receipt as `failed`.
  const mode =
    arming.phase === "idle"
      ? state
      : arming.phase === "submitted"
        ? "arming"
        : "failed";
  const resolving = mode === "resolving";
  const first = positions[0];
  const ropeLines = [
    {
      label: "Max leverage",
      value: (
        <>
          up to <span className="tabular-nums">{rope.maxLeverage}×</span>
        </>
      ),
    },
    { label: "Markets", value: rope.markets.join(" · ") },
    {
      label: "Daily loss limit",
      value: (
        <>
          stops adding risk after{" "}
          <span className="tabular-nums">{formatUsd(rope.dailyLossLimitUsd)}</span>{" "}
          lost today
        </>
      ),
    },
  ];
  return (
    <Card className="rounded-card">
      <CardContent className="flex flex-col gap-4">
        <ul className="flex flex-col gap-2">
          {ropeLines.map((line, i) => (
            <li
              key={line.label}
              className={cn(
                "flex items-baseline justify-between gap-2",
                resolving &&
                  "motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-300 motion-safe:fill-mode-both",
              )}
              style={
                resolving ? { animationDelay: `${(i + 1) * 80}ms` } : undefined
              }
            >
              <span className="text-label uppercase text-text-muted">
                {line.label}
              </span>
              <span className="text-sm">
                {line.value}
                <AsOfChip at={rope.baseline.takenAt} network={network} />
              </span>
            </li>
          ))}
        </ul>
        <p className="text-micro text-text-muted">{KEEPS_LOSING}</p>
        {first ? (
          <WhatIfLadder
            market={first.market}
            levels={levelsOf(first)}
            network={network}
          />
        ) : (
          <p className="text-sm text-text-secondary">No open positions</p>
        )}
        <p className="text-micro text-text-muted">{AGENT_SCOPED}</p>
        {arming.phase === "submitted" ? (
          <p
            role="status"
            className="flex flex-col gap-1 rounded-card border border-border bg-surface p-3 text-sm"
          >
            {ARMING_STATUS}
            <span className="break-all font-mono text-micro text-text-muted">
              {arming.receipt.signature}
            </span>
          </p>
        ) : arming.phase === "failed" ? (
          <ArmingFailed receipt={arming.receipt} />
        ) : (
          <Button size="lg" onClick={onArm} disabled={resolving}>
            1 transaction · 1 signature
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
