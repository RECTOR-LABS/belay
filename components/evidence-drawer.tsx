"use client";

import {
  Check,
  CircleQuestionMark,
  Clock,
  Eye,
  Shield,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { AsOf, PreflightCheck, Receipt } from "../shared/schemas/api.ts";
import type { LedgerEvent } from "../shared/schemas/events.ts";
import { formatDetails } from "../lib/format.ts";
import { AsOfChip } from "./as-of-chip.tsx";
import type { Network } from "./fork-chip.tsx";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "./ui/sheet.tsx";

type OutcomeValue = Receipt["outcome"];

// §8: outcome renders as text + icon, never colour alone — and `unknown` is
// never guessed as filled or failed.
const OUTCOME_TEXT: Record<OutcomeValue, string> = {
  filled: "Filled",
  refused: "Refused",
  pending: "Waiting to land",
  unknown: "Unknown",
};

const OUTCOME_ICONS: Record<OutcomeValue, LucideIcon> = {
  filled: Check,
  refused: Shield,
  pending: Clock,
  unknown: CircleQuestionMark,
};

// §7 outcome: unknown action row — mainnet data verifies on the explorer;
// fork data has no external link (§5), the replay manifest is the verifier.
const EXPLORER_TX_URL = "https://solscan.io/tx/";

/** The §5 plain-word summary that leads the drawer. */
export function eventSummary(event: LedgerEvent): string {
  switch (event.kind) {
    case "OrderSettled":
      return "Order settled on Phoenix.";
    case "Refusal":
      return "The guardian refused an order.";
    case "Tripped":
      return "The venue tripwire tripped.";
    case "PolicyTransition":
      return "The policy changed on-chain.";
    case "SnapshotWritten":
      return "An equity snapshot was recorded.";
  }
}

// Exported: the §8 outcome word+icon badge is the single render home reused
// by the live log rows (activity-log) — outcome never renders colour-alone.
export function OutcomeBadge({ outcome }: { outcome: OutcomeValue }) {
  const Icon = OUTCOME_ICONS[outcome];
  return (
    <span className="inline-flex items-center gap-1 text-sm">
      <Icon aria-hidden className="size-4" />
      {OUTCOME_TEXT[outcome]}
    </span>
  );
}

export interface EvidenceBodyProps {
  event: LedgerEvent;
  signature: string;
  slot: number;
  landedSlot?: number | null;
  checks?: PreflightCheck[];
  // §8.2 fixed field set — optionals render "—", never absent.
  policyPda?: string | null;
  outcome?: OutcomeValue;
  refusalReason?: Receipt["refusalReason"];
  asOf?: AsOf | null;
  network?: Network;
}

// EvidenceBody — the drawer's render contract (§5, §8.2): plain-word
// summary, receipt fields (fixed set), checks table, program-log excerpt in
// mono, then the signature line — explorer link on mainnet data only; fork
// data renders the raw signature + slot with the replay-manifest line. A
// plain section (no portal), so /replay reuses it read-only and tests render
// it server-side.
export function EvidenceBody({
  event,
  signature,
  slot,
  landedSlot,
  checks,
  policyPda,
  outcome,
  refusalReason,
  asOf,
  network,
}: EvidenceBodyProps) {
  const asOfChip = (
    <AsOfChip slot={asOf?.slot} at={asOf?.at} network={network} />
  );
  const receiptRows: Array<[label: string, value: React.ReactNode]> = [
    [
      "Signature",
      <span key="signature" className="font-mono text-micro break-all">
        {signature}
      </span>,
    ],
    ["Policy PDA", policyPda ?? "—"],
    ["Kind", event.kind],
    ["Outcome", outcome ? <OutcomeBadge outcome={outcome} /> : "—"],
    ["Refusal reason", refusalReason ?? "—"],
    [
      "Slot",
      <span key="slot" className="inline-flex items-center gap-1">
        <span className="tabular-nums">{slot}</span>
        {asOfChip}
      </span>,
    ],
    [
      "Landed slot",
      typeof landedSlot === "number" ? (
        <span key="landed-slot" className="inline-flex items-center gap-1">
          <span className="tabular-nums">{landedSlot}</span>
          {asOfChip}
        </span>
      ) : (
        "—"
      ),
    ],
    ["As of", asOf ? asOfChip : "—"],
    ["Network", network ?? "—"],
  ];
  return (
    <div className="flex flex-col gap-4 text-sm">
      <p className="flex flex-wrap items-center gap-2">
        {eventSummary(event)}
        {outcome ? <OutcomeBadge outcome={outcome} /> : null}
      </p>
      <section>
        <h3 className="text-label uppercase text-text-muted">Receipt</h3>
        <table className="mt-1 w-full">
          <tbody>
            {receiptRows.map(([label, value]) => (
              <tr key={label} className="border-b border-border/60">
                <th
                  scope="row"
                  className="py-1 pr-4 text-left font-normal text-text-secondary"
                >
                  {label}
                </th>
                <td className="py-1 text-right">{value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {checks && checks.length > 0 ? (
        <section>
          <h3 className="text-label uppercase text-text-muted">Checks</h3>
          <table className="mt-1 w-full">
            <thead>
              <tr className="border-b border-border text-label uppercase text-text-muted">
                <th scope="col" className="py-1 text-left font-medium">
                  Check
                </th>
                <th scope="col" className="py-1 text-left font-medium">
                  Passed
                </th>
                <th scope="col" className="py-1 text-left font-medium">
                  Detail
                </th>
              </tr>
            </thead>
            <tbody>
              {checks.map((check) => (
                <tr key={check.check} className="border-b border-border/60">
                  <th
                    scope="row"
                    className="py-1 pr-4 text-left font-normal text-text-secondary"
                  >
                    {check.check}
                  </th>
                  <td className="py-1">
                    {check.passed ? "Passed" : "Failed"}
                  </td>
                  <td className="py-1 text-text-muted">{check.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
      <section>
        <h3 className="text-label uppercase text-text-muted">Program log</h3>
        <pre className="mt-1 font-mono text-micro whitespace-pre-wrap text-text-secondary">
          {formatDetails(event.payload)}
        </pre>
        <p className="mt-1 font-mono text-micro break-all text-text-muted">
          digest {event.digestSha256}
        </p>
      </section>
      {/* §8.3: never a default answer — a provenance claim needs its
          evidence. The fork line renders only on fork-labelled data; the
          explorer link only on mainnet-labelled data; an unknown network
          renders no footer claim at all. */}
      {network === "mainnet" ? (
        <footer className="border-t border-border pt-2">
          <a
            href={`${EXPLORER_TX_URL}${signature}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-micro text-accent underline-offset-2 hover:underline"
          >
            <Eye aria-hidden className="size-3" />
            Verify on explorer
          </a>
        </footer>
      ) : network === "mainnet-fork" ? (
        <footer className="border-t border-border pt-2">
          <p className="text-micro text-text-muted">
            fork transaction — verify via the replay manifest
          </p>
        </footer>
      ) : null}
    </div>
  );
}

// EvidenceDrawer — SPEC-FE §5: a Radix Sheet anchored to the triggering row.
// The caller (log row, journey) owns the trigger; open/onOpenChange are
// controlled so the row can drive it. Radix portals render client-side, so
// the portalled content never appears in server markup — the §5 contents
// above live in EvidenceBody.
export function EvidenceDrawer({
  event,
  open,
  onOpenChange,
  ...body
}: EvidenceBodyProps & {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="overflow-y-auto">
        <SheetHeader>
          <SheetTitle className="font-grotesk text-base">
            {eventSummary(event)}
          </SheetTitle>
          <SheetDescription className="text-micro text-text-muted">
            Event {event.eventId} · received {event.receivedAt}
          </SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-6">
          <EvidenceBody {...body} event={event} />
        </div>
      </SheetContent>
    </Sheet>
  );
}
