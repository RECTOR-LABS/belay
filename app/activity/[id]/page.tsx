"use client";

// /activity/[id] — §2 row 9: one event — plain-word reason, program-log
// excerpt in Details, signature and slot (§4 #9). The wire has no by-id
// endpoint: the read is §4 row 4's events feed paged by cursor until the id
// is found; an unknown id renders the not-found boundary (§6). The detail
// renders T5's EvidenceBody read-only (the ledger event carries no network
// label, so §8.3 renders no provenance claim at all).
import { use, useEffect, useState } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { api } from "@/lib/api";
import type { LedgerEvent } from "@/shared/schemas/events";
import { EvidenceBody, eventSummary } from "@/components/evidence-drawer";
import { refusalOfEvent, signatureOf } from "@/components/activity-log";
import { DEMO_POLICY } from "@/components/setup-steps";

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  return <EventDetail params={params} />;
}

function EventDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [state, setState] = useState<
    { kind: "loading" } | { kind: "failed" } | { kind: "missing" } | { kind: "found"; event: LedgerEvent }
  >({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    let cursor: string | null = null;
    let pages = 0;
    (async () => {
      setState({ kind: "loading" });
      // History pages backwards by cursor (§4 row 4); three pages bound the
      // read for a single-event lookup — the demo ledger is one screenful.
      for (;;) {
        const read = await api.events(DEMO_POLICY, cursor);
        if (!live) return;
        if (!read.ok) {
          setState({ kind: "failed" });
          return;
        }
        const found = read.data.events.find((event) => event.eventId === id);
        if (found) {
          setState({ kind: "found", event: found });
          return;
        }
        cursor = read.data.nextCursor;
        pages += 1;
        if (cursor === null || pages >= 3) {
          setState({ kind: "missing" });
          return;
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [id, attempt]);

  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">Event detail</h1>

      {state.kind === "loading" ? (
        <p className="text-sm text-text-secondary">Reading the ledger…</p>
      ) : state.kind === "failed" ? (
        <div role="alert" className="flex flex-col gap-2 rounded-card border border-border bg-surface p-3">
          <p className="text-sm">Cannot load history — the ledger read failed.</p>
          <div>
            <button
              type="button"
              onClick={() => setAttempt((value) => value + 1)}
              className="h-control-sm rounded-md border border-border px-3 text-micro uppercase tracking-wide transition-colors duration-150 hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent"
            >
              Retry
            </button>
          </div>
        </div>
      ) : state.kind === "missing" ? (
        // §6: unknown id → the not-found boundary.
        notFound()
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm">{eventSummary(state.event)}</p>
          <div className="rounded-card border border-border bg-surface p-3">
            <EvidenceBody
              event={state.event}
              signature={signatureOf(state.event)}
              slot={state.event.slot}
              asOf={{ slot: state.event.slot }}
              refusalReason={refusalOfEvent(state.event)?.reason}
            />
          </div>
          <p className="text-micro text-text-muted">
            <Link href="/activity" className="text-accent underline-offset-2 hover:underline">
              Back to the log
            </Link>
          </p>
        </div>
      )}
    </section>
  );
}

