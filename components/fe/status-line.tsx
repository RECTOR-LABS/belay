import { Activity, CircleAlert, Radio } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

/*
  StatusLine — SPEC-FE §5: `role="status"`, `aria-live="polite"`; carries
  stream health, as-of slot, fork chip (amber, SPEC-UIUX §7) and beta chip.
  Values arrive from the owner/status read path; the stub renders the
  slice's fixed fork label (G-7) with honest placeholders for the rest.
*/
export function StatusLine({
  network,
  stream = "connecting",
  asOf,
}: {
  network: "mainnet-fork" | "mainnet";
  stream?: string;
  asOf?: string;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex h-8 items-center gap-3 text-label uppercase"
    >
      <span className="inline-flex items-center gap-1">
        <Radio aria-hidden className="size-3" />
        Stream {stream}
      </span>
      <span className="text-text-muted">As-of {asOf ?? "—"}</span>
      {network === "mainnet-fork" ? (
        <span className="inline-flex items-center gap-1 rounded-chip border border-risk-medium/40 bg-accent-subtle px-1.5 py-0.5 normal-case text-risk-medium">
          <CircleAlert aria-hidden className="size-3" />
          Fork · mainnet-fork data
        </span>
      ) : null}
      <span className="inline-flex items-center gap-1 rounded-chip border border-border px-1.5 py-0.5 normal-case text-text-muted">
        <Activity aria-hidden className="size-3" />
        Beta · unaudited
      </span>
    </div>
  );
}

// TopBar — SPEC-UIUX §2: wordmark, status line, wallet control. 48 px.
export function TopBar({ children }: { children?: ReactNode }) {
  return (
    <header className="flex h-12 items-center gap-4 border-b border-border px-4">
      <Link
        href="/"
        className="font-mono text-base font-medium tracking-tight lowercase"
      >
        belay
      </Link>
      {children}
      <button
        type="button"
        className="ml-auto h-8 rounded-control border border-border px-3 text-sm transition-opacity duration-150 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-accent"
      >
        Connect wallet
      </button>
    </header>
  );
}
