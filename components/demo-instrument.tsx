"use client";

// DemoInstrument — the landing's live demo Guardian (SPEC-UIUX §4 #1, §9
// beat 0:00, anti-slop 11): the instrument renders pre-wallet from the §4
// row-2/3 reads against the seeded demo policy, fork-chipped throughout.
// Demo data failure renders the static explainer card with the landing CTA
// intact (§6 landing row) — the CTA itself is the page's, not this card's.
import { useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import type { Fetched } from "../lib/api.ts";
import type { PositionItem, PositionsResponse, RopeResponse } from "../shared/schemas/api.ts";
import { AsOfChip } from "./as-of-chip.tsx";
import { ForkChip } from "./fork-chip.tsx";
import type { Network } from "./fork-chip.tsx";
import { WhatIfLadder } from "./what-if-ladder.tsx";
import type { LadderLevel } from "./what-if-ladder.tsx";
import { RopeMeter } from "./rope-meter.tsx";
import { LeverageMeter } from "./leverage-meter.tsx";
import { DEMO_POLICY, RopeSentence, TransportNotice } from "./setup-steps.tsx";
import { Skeleton } from "./ui/skeleton.tsx";

// G-7: the whole plane targets the labelled mainnet fork.
const NETWORK: Network = "mainnet-fork";

/** What the position can honestly derive: entry and both liquidation reads
 * (§4 row 2). The mark and the limit's price level arrive with the server-
 * side what-if feed (T7's dependency) and drop into the same ladder. */
function demoLadderLevels(position: PositionItem): LadderLevel[] {
  return [
    { label: "Entry", price: position.entry, source: "venue", asOf: position.asOf },
    { label: "Liquidation (venue)", price: position.liqPriceVenue, source: "venue", asOf: position.asOf },
    {
      label: "Liquidation (belay)",
      price: position.liqPriceModelled,
      source: "modelled",
      asOf: position.asOf,
      assumptions: position.ttl.assumptions,
    },
  ];
}

export function DemoInstrument({ forced = true }: { forced?: boolean }) {
  // `forced` is §2 row 1's ?demo=1 URL state. The landing is the public
  // pre-wallet surface (anti-slop 11), so the demo Guardian renders with or
  // without the parameter — the prop keeps the URL state wired, not split.
  void forced;
  const [rope, setRope] = useState<Fetched<RopeResponse> | null>(null);
  const [positions, setPositions] = useState<Fetched<PositionsResponse> | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    api.rope(DEMO_POLICY).then((fetched) => {
      if (live) setRope(fetched);
    });
    api.positions(DEMO_POLICY).then((fetched) => {
      if (live) setPositions(fetched);
    });
    return () => {
      live = false;
    };
  }, [attempt]);

  if (rope === null || positions === null) {
    // Loading: skeletons reserve the exact boxes (rope sentence, meters,
    // position row) so the layout never shifts (§6).
    return (
      <section aria-label="Demo Guardian" className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
        <div className="flex items-center justify-between">
          <h2 className="font-grotesk text-h2">Demo Guardian</h2>
          <ForkChip network={NETWORK} />
        </div>
        <Skeleton className="h-5 w-full" />
        <Skeleton className="h-5 w-64" />
        <Skeleton className="h-10 w-full" />
      </section>
    );
  }

  if (!rope.ok || !positions.ok) {
    // §6 landing: demo data failure → static explainer card, CTA intact
    // (the CTA is the page's). No fabricated numbers, honest retry.
    return (
      <section aria-label="Demo Guardian" className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
        <div className="flex items-center justify-between">
          <h2 className="font-grotesk text-h2">Demo Guardian</h2>
          <ForkChip network={NETWORK} />
        </div>
        <TransportNotice
          what="The demo Guardian's data is unavailable right now — the Phoenix rule above still holds."
          onRetry={() => setAttempt((value) => value + 1)}
        />
      </section>
    );
  }

  const position = positions.data[0];
  return (
    <section
      aria-label="Demo Guardian"
      className="flex flex-col gap-3 rounded-card border border-border bg-surface p-4"
    >
      <div className="flex items-center justify-between">
        <h2 className="font-grotesk text-h2">Demo Guardian</h2>
        <ForkChip network={NETWORK} />
      </div>
      <RopeSentence rope={rope.data} />
      <RopeMeter
        lostTodayUsd={rope.data.lostTodayUsd}
        dailyLossLimitUsd={rope.data.dailyLossLimitUsd}
        asOf={{ slot: rope.asOf.slot, at: rope.data.baseline.takenAt }}
        baseline={{ fresh: rope.data.baseline.fresh, ageMinutes: rope.data.baseline.ageMinutes }}
        network={NETWORK}
      />
      <LeverageMeter
        maxLeverage={rope.data.maxLeverage}
        markets={rope.data.markets}
        asOf={{ slot: rope.asOf.slot, at: rope.data.baseline.takenAt }}
        network={NETWORK}
      />
      {position ? (
        <div className="flex flex-col gap-1">
          <p className="text-sm">
            <span className="text-text-secondary">Position</span> {position.market} ·{" "}
            {position.side}
          </p>
          <WhatIfLadder market={position.market} levels={demoLadderLevels(position)} network={NETWORK} />
        </div>
      ) : (
        <p className="text-sm text-text-secondary">No open positions</p>
      )}
    </section>
  );
}
