"use client";

// /activity — §2 row 8, the log (refusals first-class). Client-refill
// surface (the T6-documented pattern; the reads ride the api layer):
// §4 row 4 events + row 11's one SSE connection for the unfiltered log,
// row 5's refusals for the ?filter=refusals view, row 13's venue-finding
// for the tripwire footnote. ?filter=refusals|fills|policy is §2 URL state;
// ?policy= overrides the demo-policy key (VERSIONS-FE).
import { use, useEffect, useState, useSyncExternalStore } from "react";
import { api } from "@/lib/api";
import type { Fetched } from "@/lib/api";
import { createPolicyStore } from "@/lib/store";
import { sse } from "@/lib/sse";
import type { RefusalItem, RefusalsResponse, VenueFindingResponse } from "@/shared/schemas/api";
import type { EventsEnvelope } from "@/shared/schemas/events";
import { ActivityLog, ACTIVITY_FILTERS } from "@/components/activity-log";
import { DEMO_POLICY } from "@/components/setup-steps";
import type { ActivityFilter } from "@/components/activity-log";
import { AsOfChip } from "@/components/as-of-chip";
import { ForkChip } from "@/components/fork-chip";
import Link from "next/link";

// §6 footnote wording (G-7): the venue-finding null state — and the failure
// state — renders this exact wording, never an assertion about the venue.
const VENUE_FINDING_NULL =
  "What Phoenix itself accepts under a stale feed is not verified. Your exits through belay are.";

export default function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  return <ActivityPageContent searchParams={searchParams} />;
}

function ActivityPageContent({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = use(searchParams);
  const filter: ActivityFilter | undefined =
    params.filter === "refusals" || params.filter === "fills" || params.filter === "policy"
      ? params.filter
      : undefined;
  const policy =
    typeof params.policy === "string" && params.policy !== "" ? params.policy : DEMO_POLICY;

  const [store] = useState(() => createPolicyStore());
  const view = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.state,
    () => store.state,
  );
  const [refusals, setRefusals] = useState<Fetched<RefusalsResponse> | null>(null);
  const [finding, setFinding] = useState<Fetched<VenueFindingResponse> | null>(null);
  const [eventsOk, setEventsOk] = useState<boolean | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // §4 rows 4/5/13 + row 11's one connection. A Refusal on the stream
  // refetches row 5 (its pinned refetch trigger).
  useEffect(() => {
    let live = true;
    async function refill() {
      const [eventsRead, refusalsRead, findingRead] = await Promise.all([
        api.events(policy),
        api.refusals(policy),
        api.venueFinding(),
      ]);
      if (!live) return;
      if (eventsRead.ok) {
        for (const event of eventsRead.data.events) store.dispatch(event);
      }
      setEventsOk(eventsRead.ok);
      setRefusals(refusalsRead);
      setFinding(findingRead);
      setLoaded(true);
    }
    void refill();
    const handle = sse.connect(policy, (event) => {
      store.dispatch(event);
      if (event.kind === "Refusal") {
        void api.refusals(policy).then((read) => {
          if (live) setRefusals(read);
        });
      }
    });
    return () => {
      live = false;
      handle.close();
    };
  }, [policy, store, attempt]);

  const logStatus = filter === "refusals"
    ? !loaded
      ? "loading"
      : refusals !== null && refusals.ok
        ? "ok"
        : "failed"
    : !loaded
      ? "loading"
      : view.events.length === 0 && eventsOk === false
        ? "failed"
        : "ok";

  const hasTrip = view.events.some((event) => event.kind === "Tripped");
  const refusalRows: RefusalItem[] | undefined =
    filter === "refusals" && loaded && refusals !== null && refusals.ok ? refusals.data : undefined;

  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="font-grotesk text-h1">Activity</h1>
        <ForkChip network="mainnet-fork" />
        <span className="text-micro text-text-muted">
          {view.events.length > 0 ? (
            <>
              <span className="tabular-nums">{view.events.length}</span> events
              <AsOfChip network="mainnet-fork" />
            </>
          ) : null}
        </span>
      </div>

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

      <ActivityLog
        events={view.events}
        network="mainnet-fork"
        filter={filter}
        refusalRows={refusalRows}
        status={logStatus}
        onRetry={() => setAttempt((value) => value + 1)}
      />

      {/* §4 row 13: the tripwire footnote area — the null finding renders the
          §6 wording verbatim; a recorded finding renders as evidence. */}
      {hasTrip ? (
        <footer className="rounded-card border border-border bg-surface p-3 text-micro text-text-muted">
          {finding !== null && finding.ok && finding.data !== null ? (
            <p>
              Recorded finding: oracle age{" "}
              <span className="tabular-nums">{finding.data.oracleAgeSlots}</span> slots · venue accepted risk
              increase {finding.data.venueAcceptedRiskIncrease} · venue accepted reduce-only{" "}
              {finding.data.venueAcceptedReduceOnly} · slot{" "}
              <span className="tabular-nums">{finding.data.slot}</span> · presented as a finding, never a
              guarantee.
              <AsOfChip at={finding.data.measuredAt} network="mainnet-fork" />
            </p>
          ) : (
            <p>{VENUE_FINDING_NULL}</p>
          )}
        </footer>
      ) : null}
    </section>
  );
}
