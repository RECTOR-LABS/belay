import { Activity, CircleAlert } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { StreamChip } from "./stream-chip.tsx";

/*
  StatusLine — SPEC-FE §5: `role="status"`, `aria-live="polite"`; carries
  stream health, as-of slot, fork chip (amber, SPEC-UIUX §7) and beta chip,
  plus the S-7 program status (§5 contract: program id, upgrade authority,
  last-deploy slot). Values arrive from the owner/status read path; the stub
  renders the slice's fixed fork label (G-7) with honest placeholders for
  the rest.
*/

// S-7 / PRD R-2 mitigation: the program identity is published in the status
// line. The program id is the deployment constant — the program crate's
// declare_id (the server-side constant lives in services/tx-build.ts, which
// the client graph may not import, SPEC-FE §1). The upgrade authority and
// last-deploy slot are chain state the §8 state row does not carry yet —
// they render the honest "—" placeholder until the API grows the fields
// (§8 growth list in docs/VERSIONS-FE.md), never a fabricated value.
export const GUARDIAN_PROGRAM_ID = "3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu";

export interface ProgramStatus {
  programId: string;
  upgradeAuthority: string | null;
  lastDeploySlot: number | null;
}

export const GUARDIAN_PROGRAM_STATUS: ProgramStatus = {
  programId: GUARDIAN_PROGRAM_ID,
  upgradeAuthority: null,
  lastDeploySlot: null,
};

export function StatusLine({
  network,
  asOf,
  programStatus,
}: {
  network: "mainnet-fork" | "mainnet";
  asOf?: string;
  programStatus?: ProgramStatus;
}) {
  return (
    // The program id is long; on narrow screens the line scrolls (nothing
    // hidden, and a scrollable region stays keyboard-reachable — §9).
    <div
      role="status"
      aria-live="polite"
      tabIndex={0}
      className="flex h-8 min-w-0 flex-1 items-center gap-3 overflow-x-auto text-label uppercase"
    >
      {/* The stream chip subscribes to the SSE client's shared status store
          (lib/stream-status.ts): live connected/resuming/offline on routes
          with an open connection, the honest "idle" on routes without one —
          never a fabricated "connecting". */}
      <StreamChip />
      <span className="shrink-0 text-text-muted">As-of {asOf ?? "—"}</span>
      {programStatus ? (
        <>
          <span className="shrink-0 whitespace-nowrap normal-case">
            <span className="text-text-muted">Program</span>{" "}
            <span className="break-all font-mono">{programStatus.programId}</span>
          </span>
          <span className="shrink-0 whitespace-nowrap normal-case">
            <span className="text-text-muted">upgrade authority</span>{" "}
            {programStatus.upgradeAuthority ?? "—"}
          </span>
          <span className="shrink-0 whitespace-nowrap normal-case">
            <span className="text-text-muted">last-deploy slot</span>{" "}
            {programStatus.lastDeploySlot ?? "—"}
          </span>
        </>
      ) : null}
      {network === "mainnet-fork" ? (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-chip border border-risk-medium/40 bg-accent-subtle px-1.5 py-0.5 normal-case text-risk-medium">
          <CircleAlert aria-hidden className="size-3" />
          Fork · mainnet-fork data
        </span>
      ) : null}
      <span className="inline-flex shrink-0 items-center gap-1 rounded-chip border border-border px-1.5 py-0.5 normal-case text-text-muted">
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
      {/* §2: the wallet control is pinned to the top bar on every route — a
          link to /connect, never a dead button. */}
      <Link
        href="/connect"
        className="ml-auto inline-flex h-8 items-center rounded-control border border-border px-3 text-sm transition-opacity duration-150 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-accent"
      >
        Connect wallet
      </Link>
    </header>
  );
}
