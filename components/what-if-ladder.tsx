import type { AsOf, PositionItem } from "../shared/schemas/api.ts";
import { formatUsd } from "../lib/format.ts";
import { AsOfChip } from "./as-of-chip.tsx";
import type { Network } from "./fork-chip.tsx";

export interface LadderLevel {
  label: string;
  price: number;
  /** §6 source chips: venue-reported vs computed — the two never share a
   * visual grammar. */
  source: "venue" | "modelled";
  asOf?: AsOf;
  /** Modelled rows carry their assumption line (SPEC-UIUX §5 rules). */
  assumptions?: string;
}

/**
 * The ladder's level projection from one §4-row-2 position row — the single
 * home for every surface that renders a what-if ladder (BeforeYouArm, the
 * landing instrument, /armed). What the §8 positions feed actually carries
 * renders here: entry plus the two liquidation reads. §5's mark and
 * limit-price levels need fields the endpoint does not define (§8 growth
 * flagged in docs/VERSIONS-FE.md) — they join when the wire carries them,
 * never derived client-side (SPEC-FE §1: the client renders parsed values,
 * the API grows the field).
 */
export function positionLadderLevels(position: PositionItem): LadderLevel[] {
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

// WhatIfLadder — SPEC-FE §5: the what-if ladder renders its fed levels each
// with as-of; computed rows carry the Modelled chip. A ladder visually, a
// table in the DOM (SPEC-UIUX §8), with per-row source chips (Venue / belay)
// and a caption. The wire-fed level set is positionLadderLevels's (the mark
// and limit-price levels await the §8 positions fields).
export function WhatIfLadder({
  market,
  levels,
  network,
}: {
  market: string;
  levels: LadderLevel[];
  network?: Network;
}) {
  return (
    <table className="w-full text-sm">
      <caption className="text-left text-label uppercase text-text-muted">
        What-if ladder — {market}
      </caption>
      <thead>
        <tr className="border-b border-border text-label uppercase text-text-muted">
          <th scope="col" className="py-1 text-left font-medium">
            Level
          </th>
          <th scope="col" className="py-1 text-left font-medium">
            Price
          </th>
          <th scope="col" className="py-1 text-left font-medium">
            Source
          </th>
        </tr>
      </thead>
      <tbody>
        {levels.map((level) => (
          <tr key={level.label} className="border-b border-border/60">
            <th
              scope="row"
              className="py-1.5 text-left font-normal text-text-secondary"
            >
              {level.label}
            </th>
            <td className="py-1.5">
              <span className="tabular-nums">{formatUsd(level.price)}</span>
              <AsOfChip slot={level.asOf?.slot} at={level.asOf?.at} network={network} />
            </td>
            <td className="py-1.5 text-micro text-text-secondary">
              <span className="rounded-chip border border-border px-1 py-0.5">
                {level.source === "venue" ? "Venue" : "belay"}
              </span>
              {level.source === "modelled" ? (
                <span className="ml-1 rounded-chip border border-accent/40 bg-accent-subtle px-1 py-0.5 text-accent">
                  Modelled
                </span>
              ) : null}
              {level.assumptions ? (
                <span className="mt-0.5 block text-text-muted">
                  {level.assumptions}
                </span>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
