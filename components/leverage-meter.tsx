import type { AsOf } from "../shared/schemas/api.ts";
import { AsOfChip } from "./as-of-chip.tsx";
import type { Network } from "./fork-chip.tsx";

// LeverageMeter — SPEC-FE §5: text-first like every meter (the value renders
// as text, not a gauge); the markets the cap applies to ride alongside. The
// rope data's as-of arrives from the caller's envelope — a number without a
// chip would fail the §12 A-5 gate.
export function LeverageMeter({
  maxLeverage,
  markets,
  asOf,
  network,
}: {
  maxLeverage: number;
  markets: string[];
  asOf?: AsOf;
  network?: Network;
}) {
  return (
    <section className="flex flex-col gap-1">
      <p className="text-sm">
        <span className="text-text-secondary">Max leverage</span> up to{" "}
        <span className="tabular-nums">{maxLeverage}×</span>
        <AsOfChip slot={asOf?.slot} at={asOf?.at} network={network} />
      </p>
      <p className="text-sm text-text-secondary">on {markets.join(" · ")}</p>
    </section>
  );
}
