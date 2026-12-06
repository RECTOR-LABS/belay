"use client";

// replay-viewer.tsx — §2 row 11 (SPEC-UIUX §3 flow C): a recorded demo run
// rendered beat by beat — on-screen state, program-log excerpt, signature,
// slot — fork-labelled throughout, READ-ONLY: replay presents recorded
// evidence, never writes state, never re-simulates (§6 live ≠ replay). The
// manifest is a static recording artefact (public/replay/manifest.json,
// written at demo-recording time — not a §8 endpoint, so no shared schema);
// an absent or unparsable manifest renders §6's honest empty.
import { useEffect, useState } from "react";
import Link from "next/link";
import { z } from "zod";
import { EvidenceBody } from "./evidence-drawer.tsx";
import { ForkChip } from "./fork-chip.tsx";
import type { Network } from "./fork-chip.tsx";
import { signatureOf } from "./activity-log.tsx";
import { Skeleton } from "./ui/skeleton.tsx";
import type { LedgerEvent } from "../shared/schemas/events.ts";
import { LedgerEvent as LedgerEventSchema } from "../shared/schemas/events.ts";

const MANIFEST = z.object({
  runs: z.array(
    z.object({
      id: z.string(),
      network: z.union([z.literal("mainnet-fork"), z.literal("mainnet")]),
      label: z.string(),
      beats: z.array(
        z.object({
          n: z.number().int(),
          title: z.string(),
          summary: z.string(),
          event: LedgerEventSchema.optional(),
        }),
      ),
    }),
  ),
});

type Manifest = z.infer<typeof MANIFEST>;

async function loadManifest(): Promise<Manifest | null> {
  try {
    const res = await fetch("/replay/manifest.json", { cache: "no-store" });
    if (!res.ok) return null;
    const parsed = MANIFEST.safeParse(await res.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function ReplayViewer({
  runId,
  beat,
}: {
  runId?: string;
  beat?: number;
}) {
  const [manifest, setManifest] = useState<Manifest | null | "loading">("loading");

  useEffect(() => {
    let live = true;
    loadManifest().then((loaded) => {
      if (live) setManifest(loaded);
    });
    return () => {
      live = false;
    };
  }, []);

  if (manifest === "loading") {
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  const runs = manifest?.runs ?? [];
  const selected = (runId !== undefined ? runs.find((r) => r.id === runId) : undefined) ?? runs[0];

  if (!selected) {
    // §6: run registry empty → the honest empty, never a fabricated run.
    return (
      <p className="rounded-card border border-border bg-surface p-3 text-sm text-text-secondary">
        No recorded runs yet — the demo recording lands here.
      </p>
    );
  }

  const beats = selected.beats;
  const current = beats.find((b) => b.n === beat) ?? beats[0];

  return (
    <section aria-label="Replay" className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <h2 className="font-grotesk text-h2">{selected.label}</h2>
        <span className="font-mono text-micro text-text-muted">run {selected.id}</span>
        <ForkChip network={selected.network} />
      </div>

      <nav aria-label="Beats" className="flex flex-wrap gap-2">
        {beats.map((b) => {
          const active = current?.n === b.n;
          return (
            <Link
              key={b.n}
              href={`/replay?run=${encodeURIComponent(selected.id)}&beat=${b.n}`}
              aria-current={active ? "page" : undefined}
              className={`rounded-chip border px-2 py-0.5 text-micro uppercase tracking-wide transition-colors duration-150 ${
                active
                  ? "border-accent bg-accent-subtle text-accent"
                  : "border-border text-text-secondary hover:bg-surface-raised"
              }`}
            >
              {b.n}. {b.title}
            </Link>
          );
        })}
      </nav>

      {current ? (
        <div className="flex flex-col gap-3">
          <h3 className="font-grotesk text-base">{current.title}</h3>
          <p className="text-sm text-text-secondary">{current.summary}</p>
          {current.event ? (
            <div className="rounded-card border border-border bg-surface p-3">
              {/* Read-only recorded evidence: the §5 body, no drawer, no
                  writes — network-labelled fork data carries the manifest
                  line instead of any explorer link (§5). */}
              <EvidenceBody
                event={current.event as LedgerEvent}
                signature={signatureOf(current.event as LedgerEvent)}
                slot={current.event.slot}
                asOf={{ slot: current.event.slot }}
                network={selected.network}
              />
            </div>
          ) : (
            <p className="text-sm text-text-muted">
              This beat carries no recorded evidence.
            </p>
          )}
        </div>
      ) : null}

      <p className="text-micro text-text-muted">
        Replay presents recorded evidence — nothing here writes state or re-simulates.
      </p>
    </section>
  );
}
