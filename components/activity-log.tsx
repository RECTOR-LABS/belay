"use client";

// activity-log.tsx — the event log renderer shared by /armed and /activity
// (SPEC-UIUX §4 screens #7/#8, SPEC-FE §6). Refusals are first-class rows
// (RefusalRow); every row anchors its own evidence drawer (§5 — the row owns
// the trigger, one Sheet instance renders the selected event). Ledger
// payloads are asserted with narrow readers, never coerced: an unparsable
// payload renders the honest generic row, never a guessed reason. Honest
// empties per §6 (the pinned refusals string for the log and the refusals
// filter; /armed's "No events yet" line arrives as emptyWords).
import { useEffect, useRef, useState, type Ref } from "react";
import { z } from "zod";
import { Radio } from "lucide-react";
import Link from "next/link";
import { EvidenceDrawer, OutcomeBadge } from "./evidence-drawer.tsx";
import type { EvidenceBodyProps } from "./evidence-drawer.tsx";
import { RefusalRow } from "./refusal-row.tsx";
import { AsOfChip } from "./as-of-chip.tsx";
import type { Network } from "./fork-chip.tsx";
import type { Receipt, RefusalItem } from "../shared/schemas/api.ts";
import { Outcome, RefusalReason as RefusalReasonEnum, Side } from "../shared/schemas/enums.ts";

/** The §6 refusal-reason union, derived from the shared schema — never
 * restated (T5 convention). */
type RefusalReason = z.infer<typeof RefusalReasonEnum>;
import { formatUsd } from "../lib/format.ts";
import type { LedgerEvent } from "../shared/schemas/events.ts";

// --- §2 row 8's filter chips --------------------------------------------------

export const ACTIVITY_FILTERS = [
  { key: "all", label: "All", href: "/activity" },
  { key: "refusals", label: "Refusals", href: "/activity?filter=refusals" },
  { key: "fills", label: "Fills", href: "/activity?filter=fills" },
  { key: "policy", label: "Policy", href: "/activity?filter=policy" },
] as const;

export type ActivityFilter = Exclude<(typeof ACTIVITY_FILTERS)[number]["key"], "all">;

// Honest empty words per §6 ("per filter, honest words"); the log and the
// refusals filter carry the pinned string.
const EMPTY_WORDS: Record<string, string> = {
  all: "No refusals. Every order signed through the guardian passed the rope.",
  refusals: "No refusals. Every order signed through the guardian passed the rope.",
  fills: "No fills yet — when the agent trades through the guardian, the receipts land here.",
  policy: "No policy changes yet — arming, limits and allowlist transitions land here.",
};

// --- narrow payload readers (wire truth, never coerced) -----------------------

function unwrapEnum(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value);
    if (keys.length === 1) return keys[0]!;
  }
  return null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value && typeof value === "object" && "valueOf" in value) {
    const n = Number(value); // BN exposes valueOf
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** The landing signature: event_id is (signature, ix, kind) — the id's head
 * (services/ingest/pipeline.ts identity). Exported: the read-only surfaces
 * (replay) reuse the same rule. */
export function signatureOf(event: LedgerEvent): string {
  const head = event.eventId.split(":")[0];
  return head === undefined || head === "" ? event.eventId : head;
}

const EVENT_REFUSAL = z.object({
  reason: RefusalReasonEnum,
  agentKey: z.string(),
  details: z.unknown().optional(),
});

/** An event-sourced refusal row (§8 row-4 body): null when the payload does
 * not carry the refusal shape — the generic row renders instead. */
export function refusalOfEvent(event: LedgerEvent): RefusalItem | null {
  const parsed = EVENT_REFUSAL.safeParse(event.payload);
  if (!parsed.success) return null;
  return {
    reason: parsed.data.reason,
    agentKey: parsed.data.agentKey,
    details: parsed.data.details ?? null,
    slot: event.slot,
    at: event.receivedAt,
  };
}

const EVENT_ORDER = z.object({
  outcome: z.unknown(),
  refusal_reason: z.unknown().optional(),
  agent_key: z.unknown().optional(),
  market: z.unknown().optional(),
  side: z.unknown().optional(),
  notional_usd_cents: z.unknown().optional(),
});

type OrderRead = {
  outcome: Receipt["outcome"] | null;
  refusalReason: RefusalReason | null;
  agentKey: string | null;
  market: string | null;
  side: z.infer<typeof Side> | null;
  notionalUsd: number | null;
};

/** An OrderSettled payload (§7.3 re-decode: snake_case IDL field names,
 * Anchor enum variants unwrapped). Fields the payload lacks stay null — the
 * row renders what arrived, never fills the §11 pattern with invented parts. */
function orderOfEvent(event: LedgerEvent): OrderRead | null {
  const parsed = EVENT_ORDER.safeParse(event.payload);
  if (!parsed.success) return null;
  const p = parsed.data;
  const outcomeVariant = unwrapEnum(p.outcome);
  const outcome =
    outcomeVariant !== null && Outcome.safeParse(outcomeVariant.toLowerCase()).success
      ? (outcomeVariant.toLowerCase() as Receipt["outcome"])
      : null;
  const refusalVariant = unwrapEnum(p.refusal_reason);
  const refusalParsed = refusalVariant !== null ? RefusalReasonEnum.safeParse(refusalVariant) : null;
  const refusalReason = refusalParsed?.success ? refusalParsed.data : null;
  const sideVariant = unwrapEnum(p.side);
  const side =
    sideVariant !== null && Side.safeParse(sideVariant).success
      ? (sideVariant as z.infer<typeof Side>)
      : null;
  const cents = asNumber(p.notional_usd_cents);
  return {
    outcome,
    refusalReason,
    agentKey: typeof p.agent_key === "string" ? p.agent_key : null,
    market: typeof p.market === "string" ? p.market : null,
    side,
    notionalUsd: cents === null ? null : cents / 100,
  };
}

const EVENT_TRIPPED = z.object({
  tripState: z.unknown(),
});

function trippedStateOf(event: LedgerEvent): string | null {
  const parsed = EVENT_TRIPPED.safeParse(event.payload);
  if (!parsed.success) return null;
  const state = unwrapEnum(parsed.data.tripState);
  return state ?? null;
}

const EVENT_TRANSITION = z.object({
  data: z.object({ action: z.unknown() }).loose(),
});

function transitionActionOf(event: LedgerEvent): string | null {
  const parsed = EVENT_TRANSITION.safeParse(event.payload);
  if (!parsed.success) return null;
  return unwrapEnum(parsed.data.data.action);
}

// --- rows ---------------------------------------------------------------------

function EvidenceTrigger({
  expanded,
  onOpen,
}: {
  expanded: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-expanded={expanded}
      onClick={onOpen}
      className="mt-1 h-control-sm shrink-0 rounded-md border border-border px-2 text-micro uppercase tracking-wide text-text-secondary transition-colors duration-150 hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent"
    >
      Evidence
    </button>
  );
}

function EventRow({
  event,
  network,
  highlighted,
  expanded,
  onEvidence,
  ref,
}: {
  event: LedgerEvent;
  network?: Network;
  highlighted: boolean;
  expanded: boolean;
  onEvidence: () => void;
  /** The ?event=<id> scroll-into-view hook (React 19 ref-as-prop). */
  ref?: Ref<HTMLLIElement>;
}) {
  const order = event.kind === "OrderSettled" ? orderOfEvent(event) : null;
  const tripState = event.kind === "Tripped" ? trippedStateOf(event) : null;
  const action = event.kind === "PolicyTransition" ? transitionActionOf(event) : null;
  return (
    <li
      ref={ref}
      role="listitem"
      tabIndex={0}
      data-highlight={highlighted || undefined}
      className={`flex min-h-control-md items-start gap-2 rounded-card border bg-surface px-3 py-2 focus-visible:outline-2 focus-visible:outline-accent ${
        highlighted ? "border-accent ring-1 ring-accent" : "border-border"
      }`}
    >
      <Radio aria-hidden className="mt-1 size-4 shrink-0 text-text-secondary" />
      <div className="min-w-0 flex-1">
        {order?.outcome ? (
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <OutcomeBadge outcome={order.outcome} />
            {/* §11 fill-row pattern with the fields the payload carries —
                missing parts are omitted, never invented. The notional is a
                DATA numeral: its AsOfChip sits beside it (§12 A-5 gate). */}
            {order.notionalUsd !== null ? (
              <>
                <span className="tabular-nums">{formatUsd(order.notionalUsd)}</span>
                <AsOfChip at={event.receivedAt} network={network} />
              </>
            ) : null}
            {order.market ? <span>{order.market}</span> : null}
            {order.side ? <span>{order.side}</span> : null}
            {order.outcome === "refused" && order.refusalReason ? (
              <span>
                Reason:{" "}
                <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">
                  {order.refusalReason}
                </code>
              </span>
            ) : null}
          </p>
        ) : action ? (
          <p className="text-sm">Policy changed: {action}.</p>
        ) : (
          <p className="text-sm">
            {genericSummary(event.kind)}
            {tripState ? (
              <>
                {" "}Trip state{" "}
                <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">
                  {tripState}
                </code>.
              </>
            ) : null}
          </p>
        )}
        <p className="mt-0.5 flex flex-wrap items-center gap-1 text-micro text-text-muted">
          <span className="tabular-nums">{event.slot}</span>
          <AsOfChip at={event.receivedAt} network={network} />
        </p>
      </div>
      <EvidenceTrigger expanded={expanded} onOpen={onEvidence} />
      <Link
        href={`/activity/${event.eventId}`}
        className="mt-1 shrink-0 text-micro text-accent underline-offset-2 hover:underline"
      >
        Open
      </Link>
    </li>
  );
}

function genericSummary(kind: LedgerEvent["kind"]): string {
  switch (kind) {
    case "OrderSettled":
      return "An order settled on Phoenix.";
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

/** The selected event's §5/§8.2 drawer body, from wire truth only. */
function evidenceBodyProps(event: LedgerEvent): EvidenceBodyProps {
  const refusal = event.kind === "Refusal" ? refusalOfEvent(event) : null;
  const order = event.kind === "OrderSettled" ? orderOfEvent(event) : null;
  return {
    event,
    signature: signatureOf(event),
    slot: event.slot,
    outcome: order?.outcome ?? undefined,
    refusalReason: refusal?.reason ?? order?.refusalReason ?? undefined,
    asOf: { slot: event.slot },
  };
}

// --- the log ------------------------------------------------------------------

export interface ActivityLogProps {
  events: LedgerEvent[];
  network?: Network;
  /** §2 row 8's ?filter= URL state (undefined = the unfiltered log). */
  filter?: ActivityFilter;
  /** §4 row 5's items — the named source for the refusals filter. Provided
   * only with filter="refusals"; the unfiltered log renders event-sourced
   * refusal rows (row 4), which carry the signature and the detail link. */
  refusalRows?: RefusalItem[];
  /** §2 row 7's ?event=<id> highlight. */
  highlightEventId?: string;
  /** Data status: ok renders rows or the honest empty; loading renders the
   * reserved-box skeletons; failed renders the §6/§7 words — never the
   * honest empty over a failed read (that would be a lie). */
  status: "ok" | "loading" | "failed";
  /** §4 #7's pinned armed-log empty; defaults to the §6 per-filter words. */
  emptyWords?: string;
  /** Filter chips render on /activity only (§2 row 8). */
  showFilters?: boolean;
  onRetry?: () => void;
}

function visibleEvents(events: LedgerEvent[], filter?: ActivityFilter): LedgerEvent[] {
  switch (filter) {
    case "refusals":
      return events.filter((event) => event.kind === "Refusal");
    case "fills":
      return events.filter((event) => event.kind === "OrderSettled");
    case "policy":
      return events.filter(
        (event) =>
          event.kind === "PolicyTransition" ||
          event.kind === "Tripped" ||
          event.kind === "SnapshotWritten",
      );
    default:
      return events;
  }
}

export function ActivityLog({
  events,
  network,
  filter,
  refusalRows,
  highlightEventId,
  status,
  emptyWords,
  showFilters = false,
  onRetry,
}: ActivityLogProps) {
  // One drawer instance; the triggering row owns it (§5 anchor).
  const [evidenceId, setEvidenceId] = useState<string | null>(null);
  const highlightedRef = useRef<HTMLLIElement | null>(null);
  const visible = visibleEvents(events, filter);
  const evidence = evidenceId === null ? null : events.find((event) => event.eventId === evidenceId) ?? null;

  // ?event=<id> / ?highlight=1: bring the highlighted row into view once.
  useEffect(() => {
    highlightedRef.current?.scrollIntoView({ block: "nearest" });
  }, [highlightEventId]);

  return (
    <section aria-label="Activity log" className="flex flex-col gap-2">
      {showFilters ? (
        <nav aria-label="Activity filters" className="flex gap-2">
          {ACTIVITY_FILTERS.map((f) => {
            const active = (f.key === "all" && filter === undefined) || f.key === filter;
            return (
              <Link
                key={f.key}
                href={f.href}
                aria-current={active ? "page" : undefined}
                className={`rounded-chip border px-2 py-0.5 text-micro uppercase tracking-wide transition-colors duration-150 ${
                  active
                    ? "border-accent bg-accent-subtle text-accent"
                    : "border-border text-text-secondary hover:bg-surface-raised"
                }`}
              >
                {f.label}
              </Link>
            );
          })}
        </nav>
      ) : null}

      {filter === "refusals" && refusalRows !== undefined ? (
        refusalRows.length === 0 ? (
          <p className="rounded-card border border-border bg-surface p-3 text-sm text-text-secondary">
            {emptyWords ?? EMPTY_WORDS.refusals}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {refusalRows.map((refusal, index) => (
              <RefusalRow key={`${refusal.agentKey}-${refusal.slot}-${index}`} refusal={refusal} network={network} />
            ))}
          </ul>
        )
      ) : status === "loading" ? (
        <ul className="flex flex-col gap-2">
          {[0, 1, 2].map((i) => (
            <li
              key={i}
              role="listitem"
              className="h-10 animate-pulse rounded-card border border-border bg-surface"
            />
          ))}
        </ul>
      ) : status === "failed" ? (
        <div role="alert" className="flex flex-col gap-2 rounded-card border border-border bg-surface p-3">
          <p className="text-sm">Cannot load history — the ledger read failed.</p>
          <div>
            <button
              type="button"
              onClick={onRetry}
              className="h-control-sm rounded-md border border-border px-3 text-micro uppercase tracking-wide transition-colors duration-150 hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent"
            >
              Retry
            </button>
          </div>
        </div>
      ) : visible.length === 0 ? (
        <p className="rounded-card border border-border bg-surface p-3 text-sm text-text-secondary">
          {emptyWords ?? EMPTY_WORDS[filter ?? "all"]}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {visible.map((event) => {
            const highlighted = event.eventId === highlightEventId;
            const refusal = event.kind === "Refusal" ? refusalOfEvent(event) : null;
            const bodyProps = evidenceBodyProps(event);
            // The highlight ring and the scroll-into-view ref ride the row
            // li itself — a wrapper div inside the ul breaks list semantics
            // (axe listitem; §9 the log is a list with roving focus).
            return refusal ? (
              <RefusalRow
                key={event.eventId}
                refusal={refusal}
                signature={signatureOf(event)}
                href={`/activity/${event.eventId}`}
                network={network}
                ref={highlighted ? highlightedRef : undefined}
                highlighted={highlighted}
                trailing={
                  <EvidenceTrigger
                    expanded={evidenceId === event.eventId}
                    onOpen={() => setEvidenceId(event.eventId)}
                  />
                }
              />
            ) : (
              <EventRow
                key={event.eventId}
                event={event}
                network={network}
                highlighted={highlighted}
                expanded={evidenceId === event.eventId}
                onEvidence={() => setEvidenceId(event.eventId)}
                ref={highlighted ? highlightedRef : undefined}
              />
            );
          })}
        </ul>
      )}

      <EvidenceDrawer
        {...(evidence ? evidenceBodyProps(evidence) : { event: EMPTY_EVENT, signature: "", slot: 0 })}
        open={evidence !== null}
        onOpenChange={(open) => {
          if (!open) setEvidenceId(null);
        }}
      />
    </section>
  );
}

// EvidenceDrawer needs an event even while closed; the closed drawer renders
// nothing (Radix portal is mounted-guarded), so the placeholder never shows.
const EMPTY_EVENT: LedgerEvent = {
  eventId: "",
  slot: 0,
  kind: "OrderSettled",
  payload: null,
  digestSha256: "",
  receivedAt: "",
};
