"use client";

// agent-allowlist.tsx — §2 row 10 (SPEC-UIUX §4 #10): keys with last-order,
// add and revoke as owner-signature renderers over POST /api/policy (§4 row
// 8). §8 defines no allowlist read, so the keys shown are the ones the wire
// records: per-key rows fold GET /api/refusals (§4 row 5's last-order
// column) and event-sourced OrderSettled rows — with the honest caveat that
// the on-chain allowlist is the authority. Empty renders §6's honest words.
import { useEffect, useState } from "react";
import { api } from "../lib/api.ts";
import type { Fetched } from "../lib/api.ts";
import {
  NO_WALLET_MESSAGE,
  canonicalPolicyMessage,
  connectOwner,
  issuedAtNow,
  signOwnerMessage,
} from "../lib/owner-actions.ts";
import type { Receipt, RefusalItem, RefusalsResponse } from "../shared/schemas/api.ts";
import type { EventsEnvelope } from "../shared/schemas/events.ts";
import { JourneyNotice } from "./setup-steps.tsx";
import { AsOfChip } from "./as-of-chip.tsx";
import type { Network } from "./fork-chip.tsx";
import { refusalCopy } from "./refusal-row.tsx";
import { Skeleton } from "./ui/skeleton.tsx";
import { Input } from "./ui/input.tsx";
import { Button } from "./ui/button.tsx";

// §4 #10's pinned line, verbatim.
const REVOKE_TAKES_EFFECT = "Revoking takes effect at the next order.";
const EMPTY_WORDS = "No agents yet. Your wallet is the only signer.";
const REVOKE_CONFIRM = "Revoke this key? It takes effect at the next order. (1 signature)";

/** One key the ledger records: its last order word + as-of. */
interface AgentRecord {
  agentKey: string;
  lastOrder: { word: string; reason: string | null; slot: number; at: string };
}

type Notice = { title: string; reason?: string | null };

/** Fold the wire records into per-key last-order rows (presentation of
 * server-provided facts — no state kept beyond the reads in flight). */
function recordsOf(refusals: RefusalItem[], events: EventsEnvelope["events"]): AgentRecord[] {
  const byKey = new Map<string, AgentRecord>();
  const touch = (agentKey: string, lastOrder: AgentRecord["lastOrder"]) => {
    const existing = byKey.get(agentKey);
    if (existing === undefined || lastOrder.slot > existing.lastOrder.slot) byKey.set(agentKey, { agentKey, lastOrder });
  };
  for (const event of events) {
    if (event.kind !== "OrderSettled") continue;
    const payload = event.payload as { agent_key?: unknown; outcome?: unknown } | null;
    const agentKey = typeof payload?.agent_key === "string" ? payload.agent_key : null;
    if (agentKey === null) continue;
    const outcome = typeof payload?.outcome === "string" ? payload.outcome : null;
    touch(agentKey, {
      word: outcome === "filled" ? "Filled" : outcome === "refused" ? "Refused" : (outcome ?? "Order settled"),
      reason: null,
      slot: event.slot,
      at: event.receivedAt,
    });
  }
  for (const refusal of refusals) {
    touch(refusal.agentKey, {
      word: "Refused",
      reason: refusal.reason,
      slot: refusal.slot,
      at: refusal.at,
    });
  }
  return [...byKey.values()].sort((a, b) => b.lastOrder.slot - a.lastOrder.slot);
}

export function AgentAllowlist({ policy, network }: { policy: string; network: Network }) {
  const [refusals, setRefusals] = useState<Fetched<RefusalsResponse> | null>(null);
  const [events, setEvents] = useState<Fetched<EventsEnvelope> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [agentKey, setAgentKey] = useState("");
  const [owner, setOwner] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  // §4 rows 4/5: the reads the allowlist view folds. No stream here — §1
  // mounts the SSE connection on /armed and /activity only.
  useEffect(() => {
    let live = true;
    Promise.all([api.refusals(policy), api.events(policy)]).then(([refusalsRead, eventsRead]) => {
      if (!live) return;
      setRefusals(refusalsRead);
      setEvents(eventsRead);
    });
    return () => {
      live = false;
    };
  }, [policy, attempt]);

  async function runPolicyAction(action: "addAgent" | "revokeAgent", target: string) {
    if (busy !== null) return;
    setNotice(null);
    setReceipt(null);
    setBusy(action);
    try {
      const ownerKey = owner ?? (await connectOwner());
      if (ownerKey === null) {
        setNotice({ title: NO_WALLET_MESSAGE });
        return;
      }
      setOwner(ownerKey);
      const issuedAt = issuedAtNow();
      const ownerSignature = await signOwnerMessage(
        canonicalPolicyMessage({ action, policy, owner: ownerKey, args: { agent: target }, issuedAt }),
      );
      const res = await api.policy({ action, policy, owner: ownerKey, ownerSignature, issuedAt, agent: target });
      if (!res.ok) {
        setNotice({ title: "The request did not go through. Nothing was signed twice." });
        return;
      }
      setReceipt(res.data);
      setConfirming(null);
      if (action === "addAgent") setAgentKey("");
      if (res.data.outcome === "refused" && res.data.refusalReason) {
        const words = refusalCopy(res.data.refusalReason);
        setNotice({ title: words.words, reason: res.data.refusalReason });
      }
    } catch (err) {
      setNotice({ title: err instanceof Error ? err.message : "The signature did not go through." });
    } finally {
      setBusy(null);
    }
  }

  const loaded = refusals !== null && events !== null;
  const records = loaded && refusals!.ok && events!.ok ? recordsOf(refusals!.data, events!.data.events) : [];

  return (
    <section aria-label="Agent allowlist" className="flex flex-col gap-4">
      <p className="text-micro text-text-muted">{REVOKE_TAKES_EFFECT}</p>

      {!loaded ? (
        <Skeleton className="h-16 w-full" />
      ) : !refusals!.ok || !events!.ok ? (
        <div role="alert" className="flex flex-col gap-2 rounded-card border border-border bg-surface p-3">
          <p className="text-sm">Cannot load the allowlist records — the reads failed.</p>
          <div>
            <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>
              Retry
            </Button>
          </div>
        </div>
      ) : records.length === 0 ? (
        <p className="rounded-card border border-border bg-surface p-3 text-sm text-text-secondary">
          {EMPTY_WORDS}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {records.map((record) => (
            <li
              key={record.agentKey}
              role="listitem"
              tabIndex={0}
              className="flex min-h-control-md items-start gap-2 rounded-card border border-border bg-surface px-3 py-2 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <div className="min-w-0 flex-1">
                <p className="break-all font-mono text-micro">{record.agentKey}</p>
                <p className="mt-0.5 flex flex-wrap items-center gap-1 text-micro text-text-muted">
                  Last order {record.lastOrder.word}
                  {record.lastOrder.reason ? (
                    <>
                      {" "}
                      Reason:{" "}
                      <code className="rounded-chip bg-surface-raised px-1 py-0.5">{record.lastOrder.reason}</code>
                    </>
                  ) : null}{" "}
                  · <span className="tabular-nums">{record.lastOrder.slot}</span>
                  <AsOfChip at={record.lastOrder.at} network={network} />
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirming(record.agentKey)}
                disabled={busy !== null}
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}

      {confirming !== null ? (
        <div
          role="alertdialog"
          aria-label="Confirm"
          className="flex flex-col gap-2 rounded-card border border-border bg-surface-raised p-3"
        >
          <p className="text-sm">{REVOKE_CONFIRM}</p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void runPolicyAction("revokeAgent", confirming)} disabled={busy !== null}>
              Confirm
            </Button>
            <Button variant="outline" size="sm" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <label htmlFor="agent-key" className="text-label uppercase text-text-muted">
          Agent key
        </label>
        <div className="flex gap-2">
          <Input
            id="agent-key"
            value={agentKey}
            onChange={(event) => setAgentKey(event.target.value)}
            placeholder="Base58 agent public key"
            className="font-mono text-micro"
          />
          <Button onClick={() => void runPolicyAction("addAgent", agentKey.trim())} disabled={busy !== null || agentKey.trim() === ""}>
            Add agent
          </Button>
        </div>
        <p className="text-micro text-text-muted">
          Adding is one owner signature. The rope binds whoever signs through the guardian.
        </p>
      </div>

      <p className="text-micro text-text-muted">
        Keys appear as the ledger records their orders; the on-chain allowlist is the authority.
      </p>

      {notice ? <JourneyNotice title={notice.title} reason={notice.reason} /> : null}
      {receipt ? (
        <div role="status" className="flex flex-col gap-1 rounded-card border border-border bg-surface p-3">
          <p className="text-sm">
            {receipt.outcome === "filled"
              ? "Filled"
              : receipt.outcome === "pending"
                ? "Waiting to land"
                : receipt.outcome === "unknown"
                  ? "Unknown"
                  : "Refused"}
            <AsOfChip slot={receipt.asOf.slot} at={receipt.asOf.at} network={network} />
          </p>
          <p className="break-all font-mono text-micro text-text-muted">Signature {receipt.signature}</p>
        </div>
      ) : null}
    </section>
  );
}
