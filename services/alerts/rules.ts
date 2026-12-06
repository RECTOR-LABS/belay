// services/alerts/rules.ts — the five PRD Phase-0 owner-alert rules over
// ledger rows (SPEC-UIUX §11, §9 idempotency row "alert/notify dedupe key
// (rule, event_id)"). Pure mapping: ledger rows (plus an optional margin
// reading the caller sources from the read model / §5.2 thresholds) in,
// alert drafts out. Every user-visible string is a SPEC-UIUX §11 binding
// row (S-10) transcribed verbatim below — placeholders spelled as §11
// spells them and filled with row data; nothing is re-worded, no
// "lose at most $X" family anywhere. Each draft carries the ledger
// event_id that triggered it, so fan-out dedupes on (rule, event_id).
import type { LedgerEventRow } from "../../db/repos/ledger.ts";
import type { z } from "zod";
import { MarginHealth, RefusalReason } from "../../shared/schemas/enums.ts";

// §5.2 margin-health values (closed enum, A11).
export type MarginHealthValue = z.infer<typeof MarginHealth>;

export const RULE_NAMES = [
  "refusal",
  "rope-nearly-used",
  "trip",
  "killed",
  "margin-threshold",
] as const;

export type RuleName = (typeof RULE_NAMES)[number];

// SPEC-UIUX §11 binding copy (S-10), verbatim — placeholder spellings are
// part of the string (the transcription test asserts them).
export const ALERT_COPY = {
  ropeSentence:
    "Your agent may open up to {L}× on {markets} and stops adding risk after {$X} lost today.",
  keepsLosingLine:
    "Open positions can keep losing after the limit. The limit stops new risk; it does not close positions.",
  autoCloseCaption:
    "Auto-close is off. Turn it on to allow a reduce-only market close at the limit — gaps and halts can land beyond the limit.",
  agentScopedLine:
    "The rope binds whoever signs through the guardian. Your wallet keeps full control, and you can revoke in one transaction.",
  tripwireBanner:
    "The venue's price feed looks stale or diverged. belay refuses new risk until it recovers. Reduce-only, cancel and close stay available.",
  tripwireFootnote:
    "What Phoenix itself accepts under a stale feed is not verified. Your exits through belay are.",
  refusalRow: "{plain words}. Reason: {typed enum}. Details.",
} as const;

export interface RopePolicy {
  maxLeverage: number;
  markets: string[];
  dailyLossLimitUsdCents: number;
  autoCloseEnabled: boolean;
}

export interface MarginReading {
  health: MarginHealthValue;
  slot: number;
}

export interface AlertDraft {
  rule: RuleName;
  /** Ledger event id that triggered the rule — the (rule, event_id) half. */
  eventId: string;
  slot: number;
  /** §11 alert format: "belay — {plain words}". */
  subject: string;
  /** §11 binding row(s), placeholders filled from the row's data. */
  body: string;
}

export interface AlertsInput {
  policy: RopePolicy;
  /** Slot-ascending ledger rows for ONE policy + network (§9 unmixable). */
  events: LedgerEventRow[];
  /** Current + previous §5.2 margin-health reading (caller-sourced). */
  margin?: { current: MarginReading; previous: MarginReading | null } | null;
}

// rope-nearly-used fires when today's realized loss first reaches this
// fraction of the daily loss limit (integer-exact: loss/limit ≥ 4/5).
const ROPE_NEARLY_USED_NUMERATOR = 4;
const ROPE_NEARLY_USED_DENOMINATOR = 5;

/** Cents → plain dollars ("$100" / "$37.42") for the {$X} placeholder. */
function usdFromCents(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2);
}

function joinParts(parts: string[]): string {
  return parts.join(" ");
}

/** §11 refusal row: plain words from the typed details, enum by name. */
function refusalPlainWords(payload: Record<string, unknown>): string | null {
  const reason = RefusalReason.safeParse(payload.reason);
  if (!reason.success) return null; // outside the §6 enum — never coerced
  const details =
    payload.details && typeof payload.details === "object"
      ? (payload.details as Record<string, unknown>)
      : null;
  if (reason.data === "LeverageCapExceeded" && details) {
    const attempted = Number(details.expected);
    const cap = Number(details.reference);
    if (Number.isFinite(attempted) && Number.isFinite(cap)) {
      return `Refused: ${attempted}× exceeds the ${cap}× cap`;
    }
  }
  return "Refused";
}

/** Anchor decodes enums as { Variant: payload } or a plain string. */
function unwrapEnum(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1) return keys[0];
  }
  return null;
}

interface SnapshotPoint {
  eventId: string;
  slot: number;
  takenAtSec: number;
  equityUsdCents: number;
}

/** SnapshotWritten ledger rows → equity points (payload.data, raw decode). */
function snapshotPoints(events: LedgerEventRow[]): SnapshotPoint[] {
  const points: SnapshotPoint[] = [];
  for (const event of events) {
    if (event.kind !== "SnapshotWritten") continue;
    const payload = event.payload as Record<string, unknown> | null;
    const data =
      payload?.event === "SnapshotWritten" && payload.data && typeof payload.data === "object"
        ? (payload.data as Record<string, unknown>)
        : null;
    const equity = Number(data?.equity_usd_cents);
    const takenAt = Number(data?.taken_at);
    if (data === null || !Number.isFinite(equity) || !Number.isFinite(takenAt)) continue;
    points.push({ eventId: event.eventId, slot: event.slot, takenAtSec: takenAt, equityUsdCents: equity });
  }
  return points.sort((a, b) => a.slot - b.slot || (a.eventId < b.eventId ? -1 : 1));
}

/** UTC midnight (ms) of the day `takenAtSec` falls in (snapshots repo A4). */
function utcMidnightSec(takenAtSec: number): number {
  const day = new Date(takenAtSec * 1000);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) / 1000;
}

function ropeNearlyUsedDrafts(policy: RopePolicy, events: LedgerEventRow[]): AlertDraft[] {
  if (policy.dailyLossLimitUsdCents <= 0) return [];
  const points = snapshotPoints(events);
  const drafts: AlertDraft[] = [];
  let previousCrossed = false;
  for (const point of points) {
    // S-11/A4 baseline: the newest snapshot strictly before UTC midnight
    // of this snapshot's day. Without one there is no loss claim at all.
    const midnight = utcMidnightSec(point.takenAtSec);
    let baseline: SnapshotPoint | null = null;
    for (const candidate of points) {
      if (candidate.takenAtSec >= midnight) continue;
      if (baseline === null || candidate.takenAtSec > baseline.takenAtSec) baseline = candidate;
    }
    if (baseline === null) continue;
    const lossUsdCents = baseline.equityUsdCents - point.equityUsdCents;
    const crossed =
      lossUsdCents * ROPE_NEARLY_USED_DENOMINATOR >=
      policy.dailyLossLimitUsdCents * ROPE_NEARLY_USED_NUMERATOR;
    if (crossed && !previousCrossed) {
      drafts.push({
        rule: "rope-nearly-used",
        eventId: point.eventId,
        slot: point.slot,
        subject: "belay — rope nearly used today",
        body: joinParts([
          ALERT_COPY.ropeSentence
            .replace("{L}", () => String(policy.maxLeverage))
            .replace("{markets}", () => policy.markets.join(", "))
            .replace("{$X}", () => `$${usdFromCents(policy.dailyLossLimitUsdCents)}`),
          ALERT_COPY.keepsLosingLine,
        ]),
      });
    }
    previousCrossed = crossed;
  }
  return drafts;
}

/**
 * Evaluate the five rules over one batch of ledger rows (plus the
 * optional margin reading). Arrival order never matters: rows sort by
 * slot, then event id (§4 chain-time ordering).
 */
export function evaluateAlerts(input: AlertsInput): AlertDraft[] {
  const { policy, margin } = input;
  const events = [...input.events].sort((a, b) => a.slot - b.slot || (a.eventId < b.eventId ? -1 : 1));
  const drafts: AlertDraft[] = [];

  for (const event of events) {
    const payload = event.payload as Record<string, unknown> | null;
    if (payload === null || typeof payload !== "object") continue;

    if (payload.event === "Refusal") {
      const plain = refusalPlainWords(payload);
      if (plain === null) continue; // unparsed refusal — never alerted
      const reason = String(payload.reason);
      drafts.push({
        rule: "refusal",
        eventId: event.eventId,
        slot: event.slot,
        subject: `belay — ${plain}`,
        body: ALERT_COPY.refusalRow
          .replace("{plain words}", () => plain)
          .replace("{typed enum}", () => `\`${reason}\``),
      });
      continue;
    }

    if (payload.event === "Tripped") {
      // Tripped carries the §4 TripState: reduce_only = venue tripwire,
      // killed = kill switch (the program emits both through Tripped).
      if (payload.tripState === "reduce_only") {
        drafts.push({
          rule: "trip",
          eventId: event.eventId,
          slot: event.slot,
          subject: "belay — venue tripwire tripped",
          body: joinParts([ALERT_COPY.tripwireBanner, ALERT_COPY.tripwireFootnote]),
        });
      } else if (payload.tripState === "killed") {
        drafts.push({
          rule: "killed",
          eventId: event.eventId,
          slot: event.slot,
          subject: "belay — agent refused entirely",
          body: ALERT_COPY.agentScopedLine,
        });
      }
      continue;
    }

    if (payload.event === "PolicyTransition") {
      const data =
        payload.data && typeof payload.data === "object"
          ? (payload.data as Record<string, unknown>)
          : null;
      if (data !== null && unwrapEnum(data.action) === "Kill") {
        drafts.push({
          rule: "killed",
          eventId: event.eventId,
          slot: event.slot,
          subject: "belay — agent refused entirely",
          body: ALERT_COPY.agentScopedLine,
        });
      }
      continue;
    }
  }

  drafts.push(...ropeNearlyUsedDrafts(policy, events));

  // margin-threshold: fire on the §5.2 reading that first crosses into
  // danger/at_risk, keyed on the newest ledger event of the batch (the
  // (rule, event_id) dedupe key stays ledger-anchored).
  if (margin && events.length > 0) {
    const danger = margin.current.health === "danger" || margin.current.health === "at_risk";
    const wasDanger =
      margin.previous !== null &&
      (margin.previous.health === "danger" || margin.previous.health === "at_risk");
    if (danger && !wasDanger) {
      const last = events[events.length - 1];
      drafts.push({
        rule: "margin-threshold",
        eventId: last.eventId,
        slot: last.slot,
        subject: "belay — margin danger",
        body: joinParts([
          ALERT_COPY.keepsLosingLine,
          ...(policy.autoCloseEnabled ? [] : [ALERT_COPY.autoCloseCaption]),
        ]),
      });
    }
  }

  return drafts;
}
