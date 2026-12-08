"use client";

import { RefreshCw } from "lucide-react";
import type { AsOf } from "../shared/schemas/api.ts";
import { formatUsd } from "../lib/format.ts";
import { AsOfChip } from "./as-of-chip.tsx";
import type { Network } from "./fork-chip.tsx";
import { Button } from "./ui/button.tsx";

// Binding copy — SPEC-UIUX §11 (S-10), never re-worded. Shared with the
// BeforeYouArm loss line so the string has exactly one home.
export const KEEPS_LOSING =
  "Open positions can keep losing after the limit. The limit stops new risk; it does not close positions.";

export interface RopeBaseline {
  fresh: boolean;
  ageMinutes: number;
}

// RopeMeter — SPEC-FE §5: text-first value plus a single accent band; never
// a percentage score. baseline.fresh = false swaps to the StaleBaseline
// banner (SPEC-UIUX §11 verbatim) with the one-signature refresh CTA; the
// last good values stay visible, marked stale with as-of (§4 row 3).
export function RopeMeter({
  lostTodayUsd,
  dailyLossLimitUsd,
  asOf,
  baseline,
  network,
  onRefresh,
}: {
  lostTodayUsd: number;
  dailyLossLimitUsd: number;
  asOf: AsOf;
  baseline: RopeBaseline;
  network?: Network;
  onRefresh?: () => void;
}) {
  // The band is visual only (aria-hidden): the value lives in the text.
  const ratio =
    dailyLossLimitUsd > 0
      ? Math.min(Math.max(lostTodayUsd / dailyLossLimitUsd, 0), 1)
      : 0;
  return (
    <section className="flex flex-col gap-1">
      <p className="text-sm">
        <span className="tabular-nums">{formatUsd(lostTodayUsd)}</span> of{" "}
        <span className="tabular-nums">{formatUsd(dailyLossLimitUsd)}</span>{" "}
        used today
        <AsOfChip
          slot={asOf.slot}
          at={asOf.at}
          // §4 row 3: an unfresh baseline renders its numbers marked stale.
          freshness={baseline.fresh ? "live" : "stale"}
          network={network}
        />
      </p>
      <div
        aria-hidden
        className="h-1 overflow-hidden rounded-chip bg-surface-raised"
      >
        <div className="h-full bg-accent" style={{ width: `${ratio * 100}%` }} />
      </div>
      <p className="text-micro text-text-muted">{KEEPS_LOSING}</p>
      {baseline.fresh ? null : (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-card border border-risk-medium/40 bg-accent-subtle p-3"
        >
          {/*
            SPEC-UIUX §11 StaleBaseline banner — binding copy with {n}
            measured; the trailing sentence is the one-signature refresh CTA.
          */}
          <p className="text-sm">
            {`Today's baseline is ${baseline.ageMinutes} minutes old, so new risk is refused. Closing and cancelling still work. Refresh the baseline (1 signature).`}
          </p>
          <div>
            <Button variant="outline" size="sm" onClick={onRefresh}>
              <RefreshCw aria-hidden className="size-3" />
              Refresh the baseline (1 signature)
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
