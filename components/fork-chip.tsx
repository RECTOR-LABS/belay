import { CircleAlert } from "lucide-react";

/** Read-path network: the whole backend plane targets the fork (G-7), but
 * mainnet-labelled evidence may arrive from recorded/replayed runs. */
export type Network = "mainnet-fork" | "mainnet" | null | undefined;

// ForkChip — SPEC-FE §5: amber chip "Fork · mainnet-fork data" (SPEC-UIUX
// §7 exact copy) in the top bar and beside every as-of while fork routing is
// on; never carries the brand mark (§1b).
export function ForkChip({ network }: { network: Network }) {
  if (network !== "mainnet-fork") return null;
  return (
    <span className="inline-flex items-center gap-1 rounded-chip border border-risk-medium/40 bg-accent-subtle px-1.5 py-0.5 text-label text-risk-medium">
      <CircleAlert aria-hidden className="size-3" />
      Fork · mainnet-fork data
    </span>
  );
}
