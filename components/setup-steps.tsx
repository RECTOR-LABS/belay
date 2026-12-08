"use client";

// Journey screens — SPEC-UIUX §3 flows A/B, SPEC-FE §4 rows 2/14/15/16/7.
// components/ root signature home (VERSIONS-FE dual-home ruling): the setup
// steps 1–3, the rope draft store (session memory only — F-4, nothing
// durable client-side; the ?step= URL param is the deep link, §2), the
// plain-language legend (§5), the shared journey notice/checks renderers and
// the wallet-signing bridge the journeys' signature requests run through
// (F-5: the client is a signature-request renderer over the build/submit
// endpoints — it never builds or submits a transaction itself).
//
// §3 hard constraint: no UI state derives from timers. The one frame yield
// below (requestAnimationFrame) only lets the preflight checks commit to the
// DOM before the wallet popup opens — §4 rows 14/16 require the checks to
// render before the signature is asked for. It carries no state of its own.
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { api } from "../lib/api.ts";
import { NO_WALLET_MESSAGE } from "../lib/owner-actions.ts";
import type { DelegateRope, Fetched } from "../lib/api.ts";
import type {
  PreflightCheck,
  Receipt,
  RopeResponse,
} from "../shared/schemas/api.ts";
import { formatUsd } from "../lib/format.ts";
import { AsOfChip } from "./as-of-chip.tsx";
import { BeforeYouArm } from "./before-you-arm.tsx";
import type { ArmingState } from "./before-you-arm.tsx";
import type { Network } from "./fork-chip.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Skeleton } from "./ui/skeleton.tsx";
import { cn } from "cn";

import type { PositionsResponse } from "../shared/schemas/api.ts";

// G-7: the whole plane targets the labelled mainnet fork.
const NETWORK: Network = "mainnet-fork";

// The injected wallet provider (the G-1 demo wallet surface — F-3's
// kit-standard signer, no adapter dependency). Declared, never cast.
declare global {
  interface Window {
    solana?: WalletProvider;
  }
}

// The §4 row-2 demo read target: the seeded demo Guardian policy (the backend
// plane serves it on the fork; tests mock the rows).
export const DEMO_POLICY = "demo-guardian-fork";

// Binding copy — SPEC-UIUX §4 #6 zone table and §11, never re-worded.
const IT_CANNOT_WITHDRAW = "It cannot withdraw. You can revoke in one transaction.";
export const AUTO_CLOSE_OFF_CAPTION =
  "Auto-close is off. Turn it on to allow a reduce-only market close at the limit — gaps and halts can land beyond the limit.";
export const AUTO_CLOSE_ON_CAPTION =
  "When ON, a reduce-only market close may fire at the limit on-chain — gaps and halts can land beyond the limit.";
// Binding copy — SPEC-UIUX §4 #6 zone table and §11, never re-worded. The
// no-wallet line's single home is lib/owner-actions.ts (the wallet-bridge
// failure words; imported below).

export interface NoticeAction {
  label: string;
  href: string;
}

// --- the rope draft (session memory only — F-4) -------------------------------

export interface RopeDraft {
  maxLeverage?: number;
  markets?: string[];
  dailyLossLimitUsd?: number;
  maxSlippageBp?: number;
  autoCloseEnabled?: boolean;
  agentKey?: string;
}

const DRAFT_EMPTY: RopeDraft = {};
let draft: RopeDraft = {};
const draftListeners = new Set<() => void>();

function setDraft(patch: RopeDraft) {
  draft = { ...draft, ...patch };
  for (const listener of draftListeners) listener();
}

function subscribeDraft(listener: () => void) {
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
}

/** The draft the setup steps write and step 3 arms from. Memory only: a
 * reload clears it, and the server rope (demo/existing policies) is the
 * refetched truth the card falls back to. */
export function useRopeDraft(): [RopeDraft, (patch: RopeDraft) => void] {
  const value = useSyncExternalStore(
    subscribeDraft,
    () => draft,
    () => DRAFT_EMPTY,
  );
  return [value, setDraft];
}

// --- rope resolution and completeness -----------------------------------------

/** The rope step 3 renders: the refetched server rope is the truth, the
 * draft's touched fields override it. Null = nothing known yet. */
export function effectiveRope(server: RopeResponse | null, draft: RopeDraft): Partial<RopeResponse> | null {
  const touched: Partial<RopeResponse> = {};
  if (draft.maxLeverage !== undefined) touched.maxLeverage = draft.maxLeverage;
  if (draft.markets !== undefined) touched.markets = draft.markets;
  if (draft.dailyLossLimitUsd !== undefined) touched.dailyLossLimitUsd = draft.dailyLossLimitUsd;
  if (draft.maxSlippageBp !== undefined) touched.maxSlippageBp = draft.maxSlippageBp;
  if (draft.autoCloseEnabled !== undefined) touched.autoCloseEnabled = draft.autoCloseEnabled;
  if (!server && Object.keys(touched).length === 0) return null;
  return { ...(server ?? {}), ...touched };
}

/** §12 gate: the arm CTA stays disabled with a reason while the rope is
 * incomplete. Returns the missing pieces as the reason text. */
export function ropeGaps(rope: Partial<RopeResponse> | null): string[] {
  const gaps: string[] = [];
  if (!rope?.maxLeverage) gaps.push("set the leverage cap in step 1");
  if (!rope?.markets?.length) gaps.push("choose at least one market in step 1");
  if (rope?.dailyLossLimitUsd === undefined || rope.dailyLossLimitUsd <= 0)
    gaps.push("set the daily loss limit in step 2");
  if (!rope?.maxSlippageBp) gaps.push("set the slippage cap in step 2");
  return gaps;
}

/** The wire projection for POST /api/delegate/build — §8 pins the five rope
 * fields and nothing else (lostToday/baseline are response-side). Null until
 * the completeness gate passes; the check narrows, no casts. */
function completeDelegateRope(rope: Partial<RopeResponse> | null): DelegateRope | null {
  if (
    rope?.maxLeverage === undefined ||
    rope.dailyLossLimitUsd === undefined ||
    rope.maxSlippageBp === undefined ||
    !rope.markets?.length
  ) {
    return null;
  }
  return {
    maxLeverage: rope.maxLeverage,
    markets: rope.markets,
    dailyLossLimitUsd: rope.dailyLossLimitUsd,
    maxSlippageBp: rope.maxSlippageBp,
    autoCloseEnabled: rope.autoCloseEnabled ?? false,
  };
}

// --- the wallet bridge (F-3: kit-standard signer, no adapter) ------------------

interface WalletProvider {
  connect(): Promise<unknown>;
  signTransaction(tx: unknown): Promise<unknown>;
  /** Owner actions sign canonical MESSAGES (the S-6 shadow of POST
   * /api/{kill,policy,rescue} — services/txapi.ts verifies the ed25519
   * signature over the canonical bytes). Optional: transaction-signing-only
   * providers simply cannot drive the owner controls. */
  signMessage?(message: Uint8Array): Promise<Uint8Array>;
}

function walletProvider(): WalletProvider | null {
  if (typeof window === "undefined") return null;
  return window.solana ?? null;
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Hands the build response's unsigned transaction to the injected wallet to
 * sign, and returns the signed bytes for POST /api/orders/submit (§4 rows
 * 14/16: "wallet signs, then submit lands it"). Throws the honest no-wallet
 * message when no provider is present — never fabricates a signature. */
export async function signTransactionBase64(transactionBase64: string): Promise<string> {
  const provider = walletProvider();
  if (!provider) throw new Error(NO_WALLET_MESSAGE);
  // Static import cannot work here without cost: @solana/web3.js is a large
  // CommonJS SDK only needed when a signature is actually requested — it is
  // lazy-loaded on the sign path (platform-specific: absent on the server
  // render and in every journey render that never signs).
  const { VersionedTransaction } = await import("@solana/web3.js");
  const tx = VersionedTransaction.deserialize(base64ToBytes(transactionBase64));
  const signed = (await provider.signTransaction(tx)) as { serialize(): Uint8Array };
  return bytesToBase64(signed.serialize());
}

// --- shared renderers ----------------------------------------------------------

/** One notice per region (anti-slop 12): plain words, the typed code folded
 * into Details, an optional safe next action. role="alert". */
export function JourneyNotice({
  title,
  reason,
  action,
  children,
}: {
  title: string;
  reason?: string | null;
  action?: NoticeAction;
  children?: ReactNode;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-1 rounded-card border border-risk-high/40 bg-surface p-3"
    >
      <p className="text-sm">{title}</p>
      {reason ? (
        <details>
          <summary className="cursor-pointer text-micro uppercase tracking-wide text-text-secondary">
            Details
          </summary>
          <p className="mt-1 text-sm">
            Reason:{" "}
            <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">
              {reason}
            </code>
            .
          </p>
        </details>
      ) : null}
      {action ? (
        <p className="text-sm">
          <Link
            href={action.href}
            className="text-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-accent"
          >
            {action.label}
          </Link>
        </p>
      ) : null}
      {children}
    </div>
  );
}

/** Transport failure for a journey fetch (§7 UpstreamFatal shape): what
 * failed, one safe action. As-of-preserved data lives on the Armed screen —
 * here nothing has been shown yet, so the notice says exactly that. */
export function TransportNotice({ onRetry, what }: { onRetry: () => void; what: string }) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-2 rounded-card border border-border bg-surface p-3"
    >
      <p className="text-sm">{what}</p>
      <div>
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    </div>
  );
}

/** The preflight checks table (§4 rows 14/16: checks render before the
 * signature is asked for; a failed check never produces a sign prompt). */
export function ChecksTable({ checks }: { checks: PreflightCheck[] }) {
  return (
    <table className="w-full text-sm">
      <caption className="text-left text-label uppercase text-text-muted">
        Checks before you sign
      </caption>
      <thead>
        <tr className="border-b border-border text-label uppercase text-text-muted">
          <th scope="col" className="py-1 text-left font-medium">
            Check
          </th>
          <th scope="col" className="py-1 text-left font-medium">
            Result
          </th>
          <th scope="col" className="py-1 text-left font-medium">
            Detail
          </th>
        </tr>
      </thead>
      <tbody>
        {checks.map((check) => (
          <tr key={check.check} className="border-b border-border/60">
            <th scope="row" className="py-1.5 text-left font-normal text-text-secondary">
              {check.check}
            </th>
            <td className="py-1.5">{check.passed ? "Passed" : "Failed"}</td>
            <td className="py-1.5 text-micro text-text-muted">{check.detail}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// The card renders the resolved rope; a draft-only rope carries no measured
// baseline yet, so the rope lines' AsOfChip receives the honest "—" (§4:
// absence of data is honest, never fabricated).
const UNMEASURED_BASELINE = {} as RopeResponse["baseline"];

// Plain words for the journey-build refusal reasons (§6 enums; §7's per-class
// next action). Reasons outside the journey flows fall back honestly.
const BUILD_REFUSAL_WORDS: Record<string, { words: string; action?: NoticeAction }> = {
  AlreadyDelegated: {
    words: "The account is already delegated to the guardian.",
    action: { label: "Open the live screen", href: "/armed" },
  },
  TraderAccountExists: {
    words: "A Phoenix trader account already exists for this wallet.",
    action: { label: "Preview on /connect", href: "/connect?mode=paste" },
  },
  NoTraderAccount: {
    words: "No Phoenix trader account for this wallet.",
    action: { label: "Create the trader account", href: "/account/new" },
  },
};

/** One home for the journey-build refusal words + §7 action (§6 enums).
 * Reasons outside the journey flows fall back honestly. Children carry the
 * caller's extra next-step links (e.g. account/new's "continue to setup"). */
export function buildRefusalNotice(refusalReason: string, children?: ReactNode) {
  const known = BUILD_REFUSAL_WORDS[refusalReason];
  return (
    <JourneyNotice
      title={known?.words ?? "Refused — the gateway rejected this build."}
      reason={refusalReason}
      action={known?.action}
    >
      {children}
    </JourneyNotice>
  );
}

/** §8 outcome words + icon-free honest receipt line for a journey submit
 * (the full §8.2 evidence render lives in the evidence drawer, SPEC-FE §5). */
export function JourneyReceipt({ receipt, children }: { receipt: Receipt; children?: ReactNode }) {
  const word =
    receipt.outcome === "filled"
      ? "Filled"
      : receipt.outcome === "pending"
        ? "Waiting to land"
        : receipt.outcome === "unknown"
          ? "Unknown"
          : "Refused";
  return (
    <div
      role="status"
      className="flex flex-col gap-1 rounded-card border border-border bg-surface p-3"
    >
      <p className="text-sm">{word}</p>
      {receipt.outcome === "unknown" || receipt.outcome === "refused" ? (
        <p className="break-all font-mono text-micro text-text-muted">
          Signature {receipt.signature} ·{" "}
          <span className="tabular-nums">{receipt.slot}</span>
          <AsOfChip slot={receipt.asOf.slot} at={receipt.asOf.at} network={NETWORK} />
        </p>
      ) : (
        <p className="break-all font-mono text-micro text-text-muted">
          Signature {receipt.signature}
          <AsOfChip slot={receipt.asOf.slot} at={receipt.asOf.at} network={NETWORK} />
        </p>
      )}
      {receipt.outcome === "refused" && receipt.refusalReason ? (
        <p className="text-sm">
          Reason:{" "}
          <code className="rounded-chip bg-surface-raised px-1 py-0.5 text-micro">
            {receipt.refusalReason}
          </code>
          .
        </p>
      ) : null}
      {children}
    </div>
  );
}

/** The §11 rope sentence, rendered from server data (as-of = the day baseline
 * the rules are measured from). Form drafts render their own partial preview
 * below — no chip, because nothing is measured yet. */
export function RopeSentence({ rope }: { rope: RopeResponse }) {
  return (
    <p className="text-sm">
      Your agent may open up to {rope.maxLeverage}× on {rope.markets.join(" · ")} and
      stops adding risk after {formatUsd(rope.dailyLossLimitUsd)} lost today.
      <AsOfChip at={rope.baseline.takenAt} network={NETWORK} />
    </p>
  );
}

// --- step marker ----------------------------------------------------------------

const SETUP_STEPS = [
  { n: 1, label: "Rope", href: "/setup/rope?step=1" },
  { n: 2, label: "Limits", href: "/setup/limits?step=2" },
  { n: 3, label: "Before you arm", href: "/setup/confirm?step=3" },
] as const;

/** The "N of 3" step marker with ?step= deep links (§2 URL state). */
export function SetupSteps({ current }: { current: 1 | 2 | 3 }) {
  return (
    <nav
      aria-label="Setup steps"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-label uppercase text-text-muted"
    >
      {SETUP_STEPS.map((step) => (
        <span key={step.n} className="inline-flex items-center gap-2">
          {step.n > 1 ? <span aria-hidden>·</span> : null}
          <Link
            href={step.href}
            aria-current={step.n === current ? "step" : undefined}
            className={cn(
              "rounded-chip border px-1.5 py-0.5",
              step.n === current
                ? "border-accent/40 bg-accent-subtle text-text"
                : "border-border hover:text-text-secondary",
            )}
          >
            Step {step.n} of 3 · {step.label}
          </Link>
        </span>
      ))}
    </nav>
  );
}

// --- the §5 plain-language legend -------------------------------------------------

const LEGEND: Array<[string, string]> = [
  ["Rope", "The rules your agent trades under: leverage cap, allowed markets, daily loss limit"],
  ["Daily loss limit", '"Stops adding risk after $X lost today." It never closes positions by itself'],
  [
    "Auto-close at limit",
    "When ON, a reduce-only market close may fire at the limit on-chain — gaps and halts can land beyond the limit",
  ],
  [
    "Day baseline",
    'The last on-chain equity snapshot taken before UTC midnight — what "lost today" is measured from',
  ],
  [
    "StaleBaseline",
    "The baseline is too old to measure today's loss, so new risk is refused; closing and cancelling still work; one signature refreshes it",
  ],
  ["As-of", "The exact slot or time a displayed number was true"],
  ["Agent-scoped", "The rope binds whoever signs through the guardian — never your wallet"],
];

export function PlainLanguageLegend() {
  return (
    <details className="rounded-card border border-border bg-surface p-3">
      <summary className="cursor-pointer text-sm text-text-secondary">
        What these words mean
      </summary>
      <dl className="mt-2 flex flex-col gap-2">
        {LEGEND.map(([term, words]) => (
          <div key={term} className="flex flex-col gap-0.5">
            <dt className="text-label uppercase text-text-muted">{term}</dt>
            <dd className="text-sm text-text-secondary">{words}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

// --- step 1: rope -----------------------------------------------------------------

const LEVERAGE_MARKS = [1, 2, 3, 5, 10];
const ALLOWLIST_MARKETS = ["SOL-PERP", "BTC-PERP"];

export function RopeStep() {
  const [draft, patchDraft] = useRopeDraft();
  const leverage = draft.maxLeverage;
  const markets = draft.markets ?? [];
  const ropeKnown = leverage !== undefined && markets.length > 0;
  return (
    <div className="flex flex-col gap-6">
      <fieldset className="flex flex-col gap-2">
        <legend className="text-label uppercase text-text-muted">Max leverage</legend>
        <div className="flex flex-wrap gap-2">
          {LEVERAGE_MARKS.map((mark) => (
            <label
              key={mark}
              className={cn(
                "inline-flex h-control-md cursor-pointer items-center rounded-control border px-3 text-sm",
                leverage === mark
                  ? "border-accent/60 bg-accent-subtle text-text"
                  : "border-border",
              )}
            >
              <input
                type="radio"
                name="max-leverage"
                className="sr-only"
                checked={leverage === mark}
                onChange={() => patchDraft({ maxLeverage: mark })}
              />
              {mark}×
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-2">
        <legend className="text-label uppercase text-text-muted">Market allowlist</legend>
        <div className="flex flex-wrap gap-4">
          {ALLOWLIST_MARKETS.map((market) => (
            <label key={market} className="inline-flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={markets.includes(market)}
                onChange={(event) => {
                  const next = event.target.checked
                    ? [...markets, market]
                    : markets.filter((m) => m !== market);
                  patchDraft({ markets: next });
                }}
              />
              {market}
            </label>
          ))}
        </div>
        <p className="text-micro text-text-muted">
          The agent may only trade the markets you allowlist. The demo mandate allowlists
          one market.
        </p>
      </fieldset>
      <section aria-label="Rope preview" className="flex flex-col gap-1">
        <p className="text-sm">
          {ropeKnown ? (
            <>
              Your agent may open up to {leverage}× on {markets.join(" · ")}
              {draft.dailyLossLimitUsd !== undefined && draft.dailyLossLimitUsd > 0 ? (
                <>
                  {" "}and stops adding risk after {formatUsd(draft.dailyLossLimitUsd)} lost
                  today.
                </>
              ) : (
                <> — set the daily loss limit in step 2 to finish the rope.</>
              )}
            </>
          ) : (
            "The rope sentence assembles as you set the leverage and the markets."
          )}
        </p>
      </section>
      <div>
        <Button asChild size="lg">
          <Link href="/setup/limits?step=2">Continue to limits</Link>
        </Button>
      </div>
    </div>
  );
}

// --- step 2: limits ----------------------------------------------------------------

export function LimitsStep() {
  const [draft, patchDraft] = useRopeDraft();
  const autoClose = draft.autoCloseEnabled ?? false;
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <label htmlFor="daily-loss" className="text-label uppercase text-text-muted">
          Daily loss limit (USD)
        </label>
        <Input
          id="daily-loss"
          type="number"
          min={1}
          value={draft.dailyLossLimitUsd ?? ""}
          onChange={(event) =>
            patchDraft({
              dailyLossLimitUsd:
                event.target.value === "" ? undefined : Math.max(0, Number(event.target.value)),
            })
          }
        />
        <p className="text-micro text-text-muted">
          {draft.dailyLossLimitUsd !== undefined && draft.dailyLossLimitUsd > 0
            ? `Stops adding risk after ${formatUsd(draft.dailyLossLimitUsd)} lost today — the limit never closes positions by itself.`
            : "The limit stops adding risk after the amount lost today; it never closes positions by itself."}
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="auto-close" className="inline-flex items-center gap-2 text-sm">
          <input
            id="auto-close"
            type="checkbox"
            checked={autoClose}
            onChange={(event) => patchDraft({ autoCloseEnabled: event.target.checked })}
          />
          Auto-close at the daily loss limit
        </label>
        <p className="text-micro text-text-muted">
          {autoClose ? AUTO_CLOSE_ON_CAPTION : AUTO_CLOSE_OFF_CAPTION}
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="slippage" className="text-label uppercase text-text-muted">
          Max slippage (basis points)
        </label>
        <Input
          id="slippage"
          type="number"
          min={1}
          value={draft.maxSlippageBp ?? ""}
          onChange={(event) =>
            patchDraft({
              maxSlippageBp:
                event.target.value === "" ? undefined : Math.max(0, Number(event.target.value)),
            })
          }
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="agent-key" className="text-label uppercase text-text-muted">
          Agent key
        </label>
        <Input
          id="agent-key"
          value={draft.agentKey ?? ""}
          onChange={(event) => patchDraft({ agentKey: event.target.value })}
        />
        <p className="text-micro text-text-muted">
          Add keys on /agents after arming — each add is one owner signature.
        </p>
      </div>
      <PlainLanguageLegend />
      <div>
        <Button asChild size="lg">
          <Link href="/setup/confirm?step=3">Continue to Before you arm</Link>
        </Button>
      </div>
    </div>
  );
}

// --- step 3: Before you arm (the page-level zones are this screen's) ----------------

function isResolvedInstantly(): boolean {
  const navigation = performance.getEntriesByType(
    "navigation",
  )[0] as PerformanceNavigationTiming | undefined;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return reduced || navigation?.type === "reload" || navigation?.type === "back_forward";
}

const subscribeNothing = () => () => {};
const isNeverResolved = () => false;

export function ConfirmStep({ authority, demo }: { authority?: string; demo?: boolean }) {
  const [draft] = useRopeDraft();
  const [serverRope, setServerRope] = useState<RopeResponse | null>(null);
  const [positions, setPositions] = useState<Fetched<PositionsResponse> | null>(null);
  const [ropeFailed, setRopeFailed] = useState(false);
  const [dataAttempt, setDataAttempt] = useState(0);
  const [checks, setChecks] = useState<PreflightCheck[] | null>(null);
  const [notice, setNotice] = useState<{ title?: string; reason?: string | null; action?: NoticeAction } | null>(
    null,
  );
  const [arming, setArming] = useState<ArmingState>({ phase: "idle" });
  const [staggerDone, setStaggerDone] = useState(false);
  // Reload (Review Focus #1) and reduced motion resolve instantly — read as
  // an external snapshot (no set-state-in-effect), server snapshot false.
  const instantResolved = useSyncExternalStore(
    subscribeNothing,
    isResolvedInstantly,
    isNeverResolved,
  );
  const resolved = instantResolved || staggerDone;

  // Rope source: the §4 row-3 read for the demo/existing policy; a fresh
  // journey renders from the draft alone.
  const ropePolicy = demo ? DEMO_POLICY : authority ?? null;
  useEffect(() => {
    if (!ropePolicy) return;
    let live = true;
    api.rope(ropePolicy).then((fetched) => {
      if (!live) return;
      if (fetched.ok) {
        setServerRope(fetched.data);
        setRopeFailed(false);
      } else {
        setServerRope(null);
        // Pre-arming reads are identity-scoped (§6 honest empty): before
        // arming there is no policy row, so a policy-keyed read 404s
        // (`reason: "rejected"`, policy_not_found). That 404 is the
        // expected empty — the draft rope renders, no §7 transport notice.
        // "Could not be read" is reserved for a read that truly could not
        // be served (`reason: "transport" | "schema"`, §7 UpstreamFatal).
        setRopeFailed(fetched.reason === "transport" || fetched.reason === "schema");
      }
    });
    return () => {
      live = false;
    };
  }, [ropePolicy, dataAttempt]);

  // The what-if ladder's source data (§4 row 2, server-side). Keyed to the
  // same policy the rope read uses — under ?demo=1 the DEMO_POLICY row, a
  // fresh journey the owner authority (which 404s into the honest empty
  // until the policy exists).
  useEffect(() => {
    if (!ropePolicy) return;
    let live = true;
    api.positions(ropePolicy).then((fetched) => {
      if (live) setPositions(fetched);
    });
    return () => {
      live = false;
    };
  }, [ropePolicy, dataAttempt]);

  // A fresh arrival resolves when the stagger's last line finishes
  // (animationend — no timers); the instant-resolve signal above covers
  // reload and reduced motion.

  const rope = effectiveRope(serverRope, draft);
  const gaps = ropeGaps(rope);
  const complete = rope !== null && gaps.length === 0;
  const autoClose = rope?.autoCloseEnabled ?? false;

  async function arm() {
    if (!authority || arming.phase !== "idle") return;
    const wireRope = completeDelegateRope(rope);
    if (!wireRope) return;
    setNotice(null);
    const built = await api.delegateBuild("delegate", wireRope, authority);
    if (!built.ok) {
      setNotice({
        title: "The transaction could not be built — belay could not reach its data.",
      });
      return;
    }
    if ("outcome" in built.data) {
      setNotice({ reason: built.data.refusalReason });
      return;
    }
    setChecks(built.data.preflightChecks);
    // §4 row 14: the checks must render before the signature is asked for —
    // yield one frame so the table commits before the wallet popup opens.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    if (!built.data.preflightChecks.every((check) => check.passed)) {
      setNotice({
        title: "The transaction cannot be signed until every check passes.",
      });
      return;
    }
    let signedTx: string;
    try {
      signedTx = await signTransactionBase64(built.data.transactionBase64);
    } catch (error) {
      setNotice({
        title: error instanceof Error ? error.message : "The wallet refused to sign.",
        action: { label: "Connect or paste an address", href: "/connect" },
      });
      return;
    }
    const submitted = await api.orderSubmit({
      signedTxBase64: signedTx,
      policyPda: "",
      kind: "delegate",
    });
    if (!submitted.ok) {
      setNotice({
        title: "The signed transaction could not be submitted — belay could not reach its data.",
      });
      return;
    }
    const receipt = submitted.data;
    setArming(
      receipt.outcome === "refused" || receipt.outcome === "unknown"
        ? { phase: "failed", receipt }
        : { phase: "submitted", receipt },
    );
  }

  const refusal = notice?.reason ? notice.reason : null;
  const refusalWords = refusal
    ? (BUILD_REFUSAL_WORDS[refusal]?.words ?? "Refused — the gateway rejected this build.")
    : null;
  const ropeForCard =
    rope === null
      ? null
      : ({ ...rope, baseline: rope.baseline ?? UNMEASURED_BASELINE } as RopeResponse);
  // The ladder is a required zone of the signature moment (§4 #6), fed by the
  // §4 row-2 read — the card renders when that leg succeeded, or when it 404d
  // as the §6 honest empty (pre-arming, no policy row yet): the card then
  // renders from the resolved rope with "No open positions" and the CTA
  // enabled — never a fabricated ladder from absent data, and never the §7
  // transport notice for the expected pre-arming 404.
  const positionsEmpty = positions !== null && !positions.ok && positions.reason === "rejected";
  const positionsFailed = positions !== null && !positions.ok && !positionsEmpty;
  const positionsLoading = positions === null && ropePolicy !== null;
  const cardReady = complete && ropeForCard !== null && (positions?.ok === true || positionsEmpty);

  return (
    <div className="flex flex-col gap-4">
      {positionsLoading && !positionsFailed ? (
        <Skeleton className="h-24 w-full" aria-label="Loading positions" />
      ) : null}
      {cardReady ? (
        <div
          className="flex flex-col gap-4"
          onAnimationEnd={(event) => {
            // §1a: the assembled flip waits for the LAST staggered rope line.
            // animationend bubbles from every <li>, so discriminate by target.
            const lines = event.currentTarget.querySelectorAll("li");
            if (event.target === lines[lines.length - 1]) setStaggerDone(true);
          }}
        >
          {/*
            BeforeYouArm (T5) renders the rope lines, the keeps-losing line,
            the what-if ladder, the agent-scoped line and the CTA. The zones
            around it are this screen's page-level composition (§4 #6).
            A draft-only rope carries no measured baseline yet — the rope
            lines' as-of chips render the honest "—" until data lands.
          */}
          <BeforeYouArm
            rope={ropeForCard}
            positions={positions?.ok === true ? positions.data : []}
            state={resolved ? "assembled" : "resolving"}
            onArm={arm}
            arming={arming}
            network={NETWORK}
          />
          <p className="text-sm">{IT_CANNOT_WITHDRAW}</p>
          <section aria-label="Auto-close" className="flex flex-col gap-1">
            <label htmlFor="confirm-auto-close" className="inline-flex items-center gap-2 text-sm">
              <input
                id="confirm-auto-close"
                type="checkbox"
                checked={autoClose}
                onChange={(event) => setDraft({ autoCloseEnabled: event.target.checked })}
              />
              Auto-close at the daily loss limit
            </label>
            <p className="text-micro text-text-muted">
              {autoClose ? AUTO_CLOSE_ON_CAPTION : AUTO_CLOSE_OFF_CAPTION}
            </p>
          </section>
        </div>
      ) : positionsLoading ? null : (
        <div className="flex flex-col gap-2">
          <Button size="lg" disabled>
            1 transaction · 1 signature
          </Button>
          {gaps.length > 0 ? (
            <p className="text-sm text-text-secondary">
              The rope is incomplete — {gaps.join("; ")}.
            </p>
          ) : null}
        </div>
      )}
      {!authority ? (
        <p className="text-sm text-text-secondary">
          No owner wallet yet —{" "}
          <Link
            href="/connect"
            className="text-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-accent"
          >
            Connect or paste an address
          </Link>
          .
        </p>
      ) : null}
      {ropeFailed ? (
        <TransportNotice
          what="The rope could not be read — belay could not reach its data."
          onRetry={() => setDataAttempt((attempt) => attempt + 1)}
        />
      ) : null}
      {positionsFailed ? (
        <TransportNotice
          what="The positions could not be read — belay could not reach its data."
          onRetry={() => setDataAttempt((attempt) => attempt + 1)}
        />
      ) : null}
      {checks ? <ChecksTable checks={checks} /> : null}
      {refusalWords && refusal ? buildRefusalNotice(refusal) : notice?.title ? (
        <JourneyNotice title={notice.title} action={notice.action} />
      ) : null}
      <PlainLanguageLegend />
    </div>
  );
}
