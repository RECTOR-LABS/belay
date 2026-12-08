import {
  Ban,
  CircleAlert,
  ClockAlert,
  DatabaseZap,
  FileQuestion,
  Info,
  KeyRound,
  Link2,
  ListX,
  ShieldAlert,
  TriangleAlert,
  Unlink,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
// ".js" is load-bearing: next ships no exports map, and bare `next/link`
// fails Playwright's node loader in tests/fe/05 — T6: do not normalize back.
import Link from "next/link.js";
import type { ReactNode, Ref } from "react";
import type { RefusalItem } from "../shared/schemas/api.ts";
import { formatDetails } from "../lib/format.ts";
import { AsOfChip } from "./as-of-chip.tsx";
import type { Network } from "./fork-chip.tsx";

type Reason = RefusalItem["reason"];

// §7 per-failure copy, keyed by the closed §6 reason enum: plain words (what
// failed, measured folded into Details) and the one safe next action
// (informational outcomes carry none). §11: closed enums render by name.
const REFUSAL_COPY: Record<Reason, [words: string, action: string | null]> = {
  UnauthorizedAgent: [
    "This key is not on the allowlist.",
    "Owner: add the key on /agents. Agent: contact the owner.",
  ],
  NotDelegated: [
    "The account is not delegated to the guardian.",
    "Sign DelegateTrader again (1 signature)",
  ],
  AlreadyDelegated: [
    "This account is already delegated to the guardian.",
    null,
  ],
  TraderAccountExists: [
    "A Phoenix trader account already exists for this wallet.",
    "Connect it on /connect, or use the existing account.",
  ],
  NoTraderAccount: [
    "No Phoenix trader account for this wallet.",
    "Create one on /account/new.",
  ],
  StaleBaseline: [
    "Today's baseline is too old, so new risk is refused. Closing and cancelling still work.",
    "Refresh the baseline (1 signature)",
  ],
  DailyLossLimit: [
    "Today's loss reached the limit. New risk stops here.",
    "Reduce-only close, or enable auto-close with its caveat.",
  ],
  MarketNotAllowed: [
    "That market is not on the allowlist.",
    "Owner: edit the allowlist on /setup/rope.",
  ],
  ExposureCapExceeded: [
    "The order exceeds the exposure cap.",
    "Reduce the order size.",
  ],
  LeverageCapExceeded: [
    "That leverage exceeds the cap.",
    "Reduce the order size.",
  ],
  SlippageBandExceeded: [
    "Price moved beyond your band.",
    "Retry with post-only or a wider cap (owner change).",
  ],
  VenueTripwire: [
    "The venue's price feed looks stale or diverged. belay refuses new risk until it recovers.",
    "Reduce-only, cancel and close stay available.",
  ],
  ConditionNotMet: [
    "Nothing to do — the on-chain condition is not true.",
    null,
  ],
  BadReturnData: [
    "The venue's response could not be verified. The order is treated as not placed.",
    "Check positions; retry once.",
  ],
  OwnerOnly: ["Only the owner's wallet can do this.", "Connect the owner's wallet."],
  VenueReadStale: [
    "The venue's read is stale — numbers still shown with as-of.",
    null,
  ],
  UpstreamFatal: [
    "belay cannot reach its data. Showing the last good numbers.",
    "Retry.",
  ],
};

/** §7 screen copy for a refusal reason: plain words + one safe next action. */
export function refusalCopy(reason: Reason): {
  words: string;
  action: string | null;
} {
  const [words, action] = REFUSAL_COPY[reason];
  return { words, action };
}

// Icon per reason (§5 "icon by risk_class"): the text always carries the
// meaning — the icon never rides alone (§8: never colour/icon alone).
const REASON_ICONS: Record<Reason, LucideIcon> = {
  UnauthorizedAgent: KeyRound,
  NotDelegated: Unlink,
  AlreadyDelegated: Link2,
  TraderAccountExists: KeyRound,
  NoTraderAccount: KeyRound,
  StaleBaseline: ClockAlert,
  DailyLossLimit: ShieldAlert,
  MarketNotAllowed: ListX,
  ExposureCapExceeded: ShieldAlert,
  LeverageCapExceeded: ShieldAlert,
  SlippageBandExceeded: TriangleAlert,
  VenueTripwire: TriangleAlert,
  ConditionNotMet: Info,
  BadReturnData: FileQuestion,
  OwnerOnly: Ban,
  VenueReadStale: DatabaseZap,
  UpstreamFatal: CircleAlert,
};

// RefusalRow — SPEC-FE §5: plain words + typed reason enum + a Details
// disclosure carrying the program-log excerpt and the signature; icon by
// risk class, text always present. A persistent, roving-focusable list row
// linking to /activity/[id] — a refusal is never toast-only.
export function RefusalRow({
  refusal,
  signature,
  href,
  network,
  trailing,
  ref,
  highlighted = false,
}: {
  refusal: RefusalItem;
  /** Refusals from the event stream carry the landing signature; the
   * /api/refusals item does not (§8 row 5) — shown when known. */
  signature?: string;
  /** /activity/[id] link for event-sourced rows. */
  href?: string;
  network?: Network;
  /** Row-trailing controls (the §5 anchored-evidence trigger lives here —
   * the caller owns the trigger; the row stays the anchor). */
  trailing?: ReactNode;
  /** Roving-focus hook for the log's ?event=<id> scroll-into-view (§9);
   * React 19 passes ref as a plain prop. */
  ref?: Ref<HTMLLIElement>;
  /** ?event=<id> highlight — the ring rides the li itself so the row stays
   * a valid ul child (the listbox wrapper div failed list semantics). */
  highlighted?: boolean;
}) {
  const { words } = refusalCopy(refusal.reason);
  const Icon = REASON_ICONS[refusal.reason];
  return (
    <li
      ref={ref}
      role="listitem"
      tabIndex={0}
      data-highlight={highlighted || undefined}
      className={`flex min-h-control-md items-start gap-2 rounded-card border ${
        highlighted ? "border-accent ring-1 ring-accent" : "border-border"
      } bg-surface px-3 py-2 focus-visible:outline-2 focus-visible:outline-accent`}
    >
      <Icon aria-hidden className="mt-1 size-4 shrink-0 text-risk-medium" />
      <div className="min-w-0 flex-1">
        <p className="text-sm">
          Refused: {words} Reason:{" "}
          <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">
            {refusal.reason}
          </code>
          .
        </p>
        <p className="mt-0.5 flex flex-wrap items-center gap-1 text-micro text-text-muted">
          Agent {refusal.agentKey} ·{" "}
          <span className="tabular-nums">{refusal.slot}</span>
          <AsOfChip at={refusal.at} network={network} />
        </p>
        <details className="mt-1">
          <summary className="cursor-pointer text-micro uppercase tracking-wide text-text-secondary">
            Details
          </summary>
          <pre className="mt-1 font-mono text-micro whitespace-pre-wrap text-text-secondary">
            {formatDetails(refusal.details)}
          </pre>
          {signature ? (
            <p className="mt-1 font-mono text-micro break-all text-text-muted">
              Signature {signature}
            </p>
          ) : null}
        </details>
      </div>
      {trailing}
      {href ? (
        <Link
          href={href}
          className="mt-1 shrink-0 text-micro text-accent underline-offset-2 hover:underline"
        >
          Open
        </Link>
      ) : null}
    </li>
  );
}
