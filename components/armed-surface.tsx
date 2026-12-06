"use client";

// armed-surface.tsx — §2 row 7, the one live screen (SPEC-UIUX §4 #7). The
// route's server component fetches the initial §4 rows server-side (the
// SPEC-FE:187 first-paint pin) and hands the parsed Fetched arms here; the
// client refills on mount and the SSE stream (§4 row 11) takes over — one
// connection, cursor bookkeeping and gap-fill inside lib/sse.ts, events
// dispatched into the §3 store (lib/store.ts). Everything renders from
// taxonomy state and parsed wire data: no timers, no derived numbers, no
// invented policy PDA (§8 bodies take what the §4 state row carries —
// nothing — so submits carry "" and the pattern is flagged, not hidden).
import { useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { api } from "../lib/api.ts";
import type { Fetched } from "../lib/api.ts";
import { createPolicyStore } from "../lib/store.ts";
import type { StreamEvent } from "../lib/store.ts";
import { sse } from "../lib/sse.ts";
import type { StreamStatus } from "../lib/sse.ts";
import {
  NO_WALLET_MESSAGE,
  canonicalKillMessage,
  canonicalPolicyMessage,
  canonicalRescueMessage,
  connectOwner,
  issuedAtNow,
  signOwnerMessage,
} from "../lib/owner-actions.ts";
import type {
  PositionsResponse,
  Receipt,
  RescueReceipt,
  RopeResponse,
  StateResponse,
} from "../shared/schemas/api.ts";
import type { EventsEnvelope } from "../shared/schemas/events.ts";
import { AGENT_SCOPED, ARMING_STATUS } from "./before-you-arm.tsx";
import { AUTO_CLOSE_ON_CAPTION, PlainLanguageLegend, RopeSentence, TransportNotice, signTransactionBase64 } from "./setup-steps.tsx";
import { ActivityLog } from "./activity-log.tsx";
import { AsOfChip } from "./as-of-chip.tsx";
import { ForkChip } from "./fork-chip.tsx";
import type { Network } from "./fork-chip.tsx";
import { LeverageMeter } from "./leverage-meter.tsx";
import { refusalCopy } from "./refusal-row.tsx";
import { RopeMeter } from "./rope-meter.tsx";
import { Skeleton } from "./ui/skeleton.tsx";
import { positionLadderLevels, WhatIfLadder } from "./what-if-ladder.tsx";
import { formatUsd } from "../lib/format.ts";

// Binding copy — SPEC-UIUX §11, never re-worded. The tripwire banner is the
// §11 string verbatim; the auto-close-off honest line is §4 #7 zone 7's.
const TRIPWIRE_BANNER =
  "The venue's price feed looks stale or diverged. belay refuses new risk until it recovers. Reduce-only, cancel and close stay available.";
const AUTO_CLOSE_OFF_LINE = "Limit stops new risk. It does not close positions.";
const KILL_CONFIRM =
  "Stop the agent? It will be refused entirely. Your wallet is unaffected. (1 signature)";
const REVOKE_CONFIRM =
  "Remove the guardian? Your wallet becomes authority again; the agent key is dead for this account. (1 signature)";
// §4 row 9's pinned row words — the IN-FLIGHT state only: requested ≠ landed,
// never claimed landed before the receipt's landedSlot arrives.
const RESCUE_WAITING = "Rescue requested — waiting to land";
const KILLED_LEAD = "The agent is refused entirely.";
const OFFLINE_BANNER = "Live updates paused — reconnecting";

export interface ArmedInitial {
  state: Fetched<StateResponse>;
  rope: Fetched<RopeResponse>;
  positions: Fetched<PositionsResponse>;
  events: Fetched<EventsEnvelope>;
}

type Notice = { title: string; reason?: string | null };

export function ArmedSurface({
  policy,
  initial,
  highlightEventId,
  network,
}: {
  policy: string;
  initial: ArmedInitial;
  highlightEventId?: string;
  network: Network;
}) {
  // One store per policy (§1): the server snapshot seeds it so first paint
  // carries the §3 machine state; hydration re-seeds identically.
  const [store] = useState(() => {
    const created = createPolicyStore();
    if (initial.state.ok) created.dispatch(initial.state.data);
    if (initial.events.ok) {
      for (const event of initial.events.data.events) created.dispatch(event);
    }
    return created;
  });
  const view = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.state,
    () => store.state,
  );
  const machine = view.state;

  const [rope, setRope] = useState<RopeResponse | null>(initial.rope.ok ? initial.rope.data : null);
  const [positions, setPositions] = useState<PositionsResponse | null>(
    initial.positions.ok ? initial.positions.data : null,
  );
  // The §4 reads' disposition after the client refill: null until known.
  const [reads, setReads] = useState<{ rope: boolean; positions: boolean; events: boolean } | null>(null);
  const [stream, setStream] = useState<StreamStatus | null>(null);
  // The status line's as-of is the §8 preamble envelope value (the parsed
  // StateResponse pins no asOf field); the client refill keeps it fresh.
  const [asOf, setAsOf] = useState(initial.state.ok ? initial.state.asOf : null);
  const [attempt, setAttempt] = useState(0);
  const [owner, setOwner] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | RescueReceipt | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  // §4 rows 1–4: the client refill (the server fetch seeded the render);
  // row 11: the one SSE connection. A policy transition on the stream
  // refetches the reads (rows 1/3).
  useEffect(() => {
    let live = true;
    async function refill() {
      const [state, ropeRead, positionsRead, eventsRead] = await Promise.all([
        api.state(policy),
        api.rope(policy),
        api.positions(policy),
        api.events(policy),
      ]);
      if (!live) return;
      if (state.ok) {
        store.dispatch(state.data);
        setAsOf(state.asOf);
      }
      setRope(ropeRead.ok ? ropeRead.data : null);
      setPositions(positionsRead.ok ? positionsRead.data : null);
      if (eventsRead.ok) {
        for (const event of eventsRead.data.events) store.dispatch(event);
      }
      setReads({ rope: ropeRead.ok, positions: positionsRead.ok, events: eventsRead.ok });
    }
    void refill();
    const handle = sse.connect(
      policy,
      (event: StreamEvent) => {
        store.dispatch(event);
        // §4 row 1: the state read follows any policy event — trips included
        // (trip_state is §4 taxonomy); row 3 adds the rope read.
        if (event.kind === "PolicyTransition" || event.kind === "Tripped") void refill();
      },
      { onStatus: (status) => {
        if (live) setStream(status);
      } },
    );
    return () => {
      live = false;
      handle.close();
    };
  }, [policy, store, attempt]);

  async function ensureOwner(): Promise<string | null> {
    const known = owner ?? (await connectOwner());
    if (known === null) {
      setNotice({ title: NO_WALLET_MESSAGE });
      return null;
    }
    setOwner(known);
    return known;
  }

  async function runOwnerAction(kind: "kill" | "rearm" | "reduce-only" | "revoke") {
    if (busy !== null) return;
    setNotice(null);
    setReceipt(null);
    setBusy(kind);
    try {
      const ownerKey = await ensureOwner();
      if (ownerKey === null) return;
      const issuedAt = issuedAtNow();
      if (kind === "kill") {
        const ownerSignature = await signOwnerMessage(canonicalKillMessage({ policy, owner: ownerKey, issuedAt }));
        const res = await api.kill({ policy, owner: ownerKey, ownerSignature, issuedAt });
        takeReceipt(res);
      } else if (kind === "rearm") {
        const ownerSignature = await signOwnerMessage(
          canonicalPolicyMessage({ action: "rearm", policy, owner: ownerKey, args: {}, issuedAt }),
        );
        const res = await api.policy({ action: "rearm", policy, owner: ownerKey, ownerSignature, issuedAt });
        takeReceipt(res);
      } else if (kind === "reduce-only") {
        const market = positions?.[0]?.market;
        if (market === undefined) {
          setNotice({ title: "No open positions to close." });
          return;
        }
        const ownerSignature = await signOwnerMessage(
          canonicalRescueMessage({ policy, owner: ownerKey, market, issuedAt }),
        );
        const res = await api.rescue({ policy, kind: "close", params: { market }, owner: ownerKey, ownerSignature, issuedAt });
        if (res.ok) {
          setReceipt(res.data);
          setConfirming(null);
        } else {
          setNotice({ title: "The rescue close did not go through. Nothing was signed twice." });
        }
      } else {
        const built = await api.delegateBuild("revoke", undefined, ownerKey);
        if (!built.ok) {
          setNotice({ title: "The revoke build did not go through. Nothing was signed." });
          return;
        }
        if ("outcome" in built.data) {
          setNotice({ title: "The gateway refused the revoke build.", reason: built.data.refusalReason });
          return;
        }
        const signedTxBase64 = await signTransactionBase64(built.data.transactionBase64);
        // §8.2's receipt needs policyPda + kind; the §4 state row carries no
        // PDA field, so the journey-submits pattern ("") carries over —
        // flagged in the task report, never invented here.
        const res = await api.orderSubmit({ signedTxBase64, policyPda: "", kind: "revoke" });
        takeReceipt(res);
      }
    } catch (err) {
      setNotice({ title: err instanceof Error ? err.message : "The signature did not go through." });
    } finally {
      setBusy(null);
    }
  }

  function takeReceipt(res: Fetched<Receipt>) {
    if (!res.ok) {
      setNotice({ title: "The request did not go through. Nothing was signed twice." });
      return;
    }
    setReceipt(res.data);
    setConfirming(null);
    // The store owns transitions: an illegal receipt is a logged no-op
    // (lib/machine.ts), so dispatching is always safe.
    store.dispatch(res.data);
    if (res.data.outcome === "refused" && res.data.refusalReason) {
      const words = refusalCopy(res.data.refusalReason);
      setNotice({ title: words.words, reason: res.data.refusalReason });
    }
  }

  const delegated = machine === "armed" || machine === "reduce_only" || machine === "killed";
  return (
    <section className="flex flex-col gap-6">
      {/* Status region (§5): trip state by name, as-of, stream health. */}
      <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-3 text-label uppercase">
        <span className="rounded-chip border border-border px-1.5 py-0.5 normal-case text-text-secondary">
          {machine}
        </span>
        <AsOfChip slot={asOf?.slot} at={asOf?.at} freshness={view.snapshot?.freshness ?? "live"} network={network} />
        <span className="normal-case text-text-secondary">Stream {stream ?? "connecting"}</span>
        <ForkChip network={network} />
      </div>

      {stream === "offline" ? (
        <p role="alert" className="rounded-card border border-border bg-surface p-3 text-sm">
          {OFFLINE_BANNER}
        </p>
      ) : null}

      {machine === "discovering" ? (
        reads === null ? (
          <div role="alert" className="flex flex-col gap-3">
            <p className="text-sm">Status unavailable</p>
            <div>
              <button
                type="button"
                onClick={() => setAttempt((value) => value + 1)}
                className="h-control-sm rounded-md border border-border px-3 text-micro uppercase tracking-wide transition-colors duration-150 hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent"
              >
                Retry
              </button>
            </div>
            {/* §6: skeletons reserve the exact boxes — rope strip, meters,
                position row, log rows — so layout never shifts. */}
            <Skeleton className="h-5 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-40 w-full" />
          </div>
        ) : (
          <div role="alert" className="rounded-card border border-border bg-surface p-3 text-sm">
            <p>belay cannot reach its data. Showing the last good numbers.</p>
            <div className="mt-2">
              <button
                type="button"
                onClick={() => setAttempt((value) => value + 1)}
                className="h-control-sm rounded-md border border-border px-3 text-micro uppercase tracking-wide transition-colors duration-150 hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent"
              >
                Retry
              </button>
            </div>
          </div>
        )
      ) : null}

      {machine === "wallet_authority" || machine === "revoked" ? (
        <div className="rounded-card border border-border bg-surface p-3 text-sm">
          <p>
            {machine === "revoked"
              ? "The guardian is revoked — your wallet is the account authority again."
              : "This account is not delegated to the guardian yet."}
          </p>
          <p className="mt-2">
            <Link href="/setup/rope?step=1" className="text-accent underline-offset-2 hover:underline">
              Set up the rope
            </Link>
          </p>
        </div>
      ) : null}

      {machine === "arming" ? (
        <p role="status" className="text-sm">
          {ARMING_STATUS}
        </p>
      ) : null}

      {machine === "failed" ? (
        <div role="alert" className="rounded-card border border-border bg-surface p-3 text-sm">
          <p>The arming signature did not land on-chain.</p>
          <p className="mt-2">
            <Link href="/setup/confirm?step=3" className="text-accent underline-offset-2 hover:underline">
              Retry the signature from Before you arm
            </Link>
          </p>
        </div>
      ) : null}

      {delegated ? (
        <>
          {machine === "reduce_only" ? (
            <p role="alert" className="rounded-card border border-risk-medium/40 bg-accent-subtle p-3 text-sm">
              {TRIPWIRE_BANNER}
            </p>
          ) : null}
          {machine === "killed" ? (
            <section role="status" className="flex flex-col gap-1 rounded-card border border-risk-high/40 bg-surface p-3">
              <p className="text-sm">{KILLED_LEAD}</p>
              <p className="text-sm text-text-secondary">{AGENT_SCOPED}</p>
            </section>
          ) : null}

          {/* Rope summary + meters (§4 rows 2/3). */}
          {rope === null ? (
            reads?.rope === false ? (
              <TransportNotice
                what="belay cannot reach its data. Showing the last good numbers."
                onRetry={() => setAttempt((value) => value + 1)}
              />
            ) : (
              <Skeleton className="h-10 w-full" />
            )
          ) : (
            <>
              <RopeSentence rope={rope} />
              <RopeMeter
                lostTodayUsd={rope.lostTodayUsd}
                dailyLossLimitUsd={rope.dailyLossLimitUsd}
                asOf={{ slot: asOf?.slot, at: rope.baseline.takenAt }}
                baseline={{ fresh: rope.baseline.fresh, ageMinutes: rope.baseline.ageMinutes }}
                network={network}
              />
              <LeverageMeter
                maxLeverage={rope.maxLeverage}
                markets={rope.markets}
                asOf={{ slot: asOf?.slot, at: rope.baseline.takenAt }}
                network={network}
              />
              {rope.autoCloseEnabled ? (
                <p className="text-sm text-text-secondary">{AUTO_CLOSE_ON_CAPTION}</p>
              ) : (
                <p className="text-sm text-text-secondary">{AUTO_CLOSE_OFF_LINE}</p>
              )}
            </>
          )}

          {/* Position row + the what-if ladder from the positions feed. */}
          {positions === null ? (
            reads?.positions === false ? (
              <TransportNotice
                what="belay cannot reach its data. Showing the last good numbers."
                onRetry={() => setAttempt((value) => value + 1)}
              />
            ) : (
              <Skeleton className="h-24 w-full" />
            )
          ) : positions.length === 0 ? (
            <p className="text-sm text-text-secondary">No open positions</p>
          ) : (
            <PositionBlock positions={positions} network={network} />
          )}

          {/* The three owner controls (§4 #7): one tap → confirm, one signature. */}
          <section aria-label="Owner controls" className="flex flex-col gap-2">
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setConfirming("reduce-only")}
                disabled={positions !== null && positions.length === 0}
                className="h-control-md rounded-md border border-border px-4 text-sm transition-colors duration-150 hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                Reduce-only
              </button>
              {machine === "killed" ? (
                <button
                  type="button"
                  onClick={() => setConfirming("rearm")}
                  className="h-control-md rounded-md bg-primary px-4 text-sm text-primary-foreground transition-colors duration-150 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  Re-arm
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirming("kill")}
                  className="h-control-md rounded-md bg-primary px-4 text-sm text-primary-foreground transition-colors duration-150 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  Kill switch
                </button>
              )}
              <button
                type="button"
                onClick={() => setConfirming("revoke")}
                className="h-control-md rounded-md border border-border px-4 text-sm transition-colors duration-150 hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent"
              >
                Revoke
              </button>
            </div>
            <p className="text-micro text-text-muted">
              Each control is one tap and one owner signature. Revoke renders on the next screen.
            </p>
            {confirming === "kill" ? (
              <ConfirmRow
                copy={KILL_CONFIRM}
                busy={busy === "kill"}
                onConfirm={() => void runOwnerAction("kill")}
                onCancel={() => setConfirming(null)}
              />
            ) : null}
            {confirming === "rearm" ? (
              <ConfirmRow
                copy="Re-arm the guardian? The agent may trade again under the same rope. (1 signature)"
                busy={busy === "rearm"}
                onConfirm={() => void runOwnerAction("rearm")}
                onCancel={() => setConfirming(null)}
              />
            ) : null}
            {confirming === "revoke" ? (
              <ConfirmRow
                copy={REVOKE_CONFIRM}
                busy={busy === "revoke"}
                onConfirm={() => void runOwnerAction("revoke")}
                onCancel={() => setConfirming(null)}
              />
            ) : null}
            {confirming === "reduce-only" ? (
              <ConfirmRow
                copy={
                  positions?.[0]
                    ? `Close the ${positions[0].market} position through the guardian? A reduce-only market close is requested. (1 signature)`
                    : "No open positions to close."
                }
                busy={busy === "reduce-only"}
                onConfirm={() => void runOwnerAction("reduce-only")}
                onCancel={() => setConfirming(null)}
              />
            ) : null}
            {notice ? (
              <div role="alert" className="flex flex-col gap-1 rounded-card border border-risk-high/40 bg-surface p-3">
                <p className="text-sm">{notice.title}</p>
                {notice.reason ? (
                  <p className="text-sm">
                    Reason:{" "}
                    <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">{notice.reason}</code>.
                  </p>
                ) : null}
              </div>
            ) : null}
            {busy === "reduce-only" && !receipt ? (
              <p role="status" className="text-sm">
                {RESCUE_WAITING}
              </p>
            ) : null}
            {receipt ? <ReceiptLine receipt={receipt} network={network} /> : null}
          </section>

          {/* The log (§4 #7): refusals first-class, ?event= highlight. */}
          <ActivityLog
            events={view.events}
            network={network}
            highlightEventId={highlightEventId}
            status={!reads ? "loading" : view.events.length === 0 && reads.events === false ? "failed" : "ok"}
            emptyWords="No events yet — the rope is watching"
            onRetry={() => setAttempt((value) => value + 1)}
          />

          <details className="text-sm">
            <summary className="cursor-pointer text-micro uppercase tracking-wide text-text-secondary">
              What these words mean
            </summary>
            <PlainLanguageLegend />
          </details>
        </>
      ) : null}
    </section>
  );
}

function ConfirmRow({
  copy,
  busy,
  onConfirm,
  onCancel,
}: {
  copy: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div role="alertdialog" aria-label="Confirm" className="flex flex-col gap-2 rounded-card border border-border bg-surface-raised p-3">
      <p className="text-sm">{copy}</p>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className="h-control-sm rounded-md bg-primary px-3 text-micro uppercase tracking-wide text-primary-foreground transition-colors duration-150 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
        >
          Confirm
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="h-control-sm rounded-md border border-border px-3 text-micro uppercase tracking-wide transition-colors duration-150 hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

/** §4 row 9/§8.2 honest receipt line: requested ≠ landed is the in-flight
 * state; a landed rescue carries its landedSlot; an owner receipt renders the
 * §8 outcome word. Never claimed landed before the wire says so. */
function ReceiptLine({ receipt, network }: { receipt: Receipt | RescueReceipt; network: Network }) {
  if ("postState" in receipt) {
    // The rescue receipt carries landedSlot (§8 row 9's schema): the row
    // states the landing — the "Rescue requested — waiting to land" line is
    // the IN-FLIGHT state only (rendered while the POST runs, no receipt
    // yet). Rendering both would claim requested and landed at once.
    return (
      <div role="status" className="flex flex-col gap-1 rounded-card border border-border bg-surface p-3">
        <p className="break-all font-mono text-micro text-text-muted">
          Signature {receipt.signature}
        </p>
        <p className="text-sm">
          Landed at slot <span className="tabular-nums">{receipt.landedSlot}</span> — trip state{" "}
          <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">{receipt.postState}</code>.
          <AsOfChip slot={receipt.landedSlot} network={network} />
        </p>
      </div>
    );
  }
  const word =
    receipt.outcome === "filled"
      ? "Filled"
      : receipt.outcome === "pending"
        ? "Waiting to land"
        : receipt.outcome === "unknown"
          ? "Unknown"
          : "Refused";
  return (
    <div role="status" className="flex flex-col gap-1 rounded-card border border-border bg-surface p-3">
      <p className="text-sm">
        {word}
        <AsOfChip slot={receipt.asOf.slot} at={receipt.asOf.at} network={network} />
      </p>
      <p className="break-all font-mono text-micro text-text-muted">
        Signature {receipt.signature}
      </p>
      {receipt.outcome === "refused" && receipt.refusalReason ? (
        <p className="text-sm">
          Reason:{" "}
          <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">{receipt.refusalReason}</code>.
        </p>
      ) : null}
    </div>
  );
}

function PositionBlock({ positions, network }: { positions: PositionsResponse; network: Network }) {
  const position = positions[0]!;
  const agreementCopy =
    position.agreement === "disagrees"
      ? `belay's margin read disagrees with Phoenix's: ${formatUsd(position.liqPriceModelled)} vs ${formatUsd(position.liqPriceVenue)} at slot ${position.asOf.slot ?? "—"}. Showing both — no blended number.`
      : null;
  return (
    <section aria-label="Position" className="flex flex-col gap-1">
      <p className="text-sm">
        <span className="text-text-secondary">Position</span> {position.market} · {position.side} ·{" "}
        <span className="tabular-nums">{position.size}</span>
        <AsOfChip slot={position.asOf.slot} at={position.asOf.at} network={network} />
      </p>
      <p className="text-sm">
        <span className="text-text-secondary">Entry</span>{" "}
        <span className="tabular-nums">{formatUsd(position.entry)}</span>
        <AsOfChip slot={position.asOf.slot} at={position.asOf.at} network={network} />
      </p>
      <p className="text-sm">
        <span className="text-text-secondary">Margin health</span>{" "}
        <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">{position.marginHealth}</code>
        <AsOfChip slot={position.asOf.slot} at={position.asOf.at} network={network} />
      </p>
      {agreementCopy ? (
        <p className="text-sm text-text-secondary" data-agreement={position.agreement}>
          {agreementCopy}
          <AsOfChip slot={position.asOf.slot} at={position.asOf.at} network={network} />
        </p>
      ) : null}
      <WhatIfLadder
        market={position.market}
        levels={positionLadderLevels(position)}
        network={network}
      />
    </section>
  );
}
