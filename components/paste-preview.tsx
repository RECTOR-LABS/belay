"use client";

// The connect-or-paste screen's components (SPEC-UIUX §4 #2, §3 flow B):
// ConnectPanel is the identity entry (wallet connect via the injected
// provider, paste field with format validation), PastePreview is the
// read-only §4 row-15 preview over GET /api/account?authority=. The preview
// is honest: NoTraderAccount renders the §11 verbatim empty, nothing is
// guessed, and the pasted address lives only in component memory (F-4).
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "../lib/api.ts";
import type { Fetched } from "../lib/api.ts";
import type { PositionItem, PositionsResponse } from "../shared/schemas/api.ts";
import { AsOfChip } from "./as-of-chip.tsx";
import type { Network } from "./fork-chip.tsx";
import { WhatIfLadder } from "./what-if-ladder.tsx";
import type { LadderLevel } from "./what-if-ladder.tsx";
import { TransportNotice } from "./setup-steps.tsx";
import { Button } from "./ui/button.tsx";
import { Input } from "./ui/input.tsx";
import { Skeleton } from "./ui/skeleton.tsx";

// G-7: the whole plane targets the labelled mainnet fork.
const NETWORK: Network = "mainnet-fork";

// Solana pubkeys are base58 (this charset), 32 bytes — 32–44 characters.
// Definitive validation is the API's gate; this is the paste field's.
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BAD_ADDRESS = "That does not look like a Solana address — check it and try again.";

function previewLadderLevels(position: PositionItem): LadderLevel[] {
  return [
    { label: "Entry", price: position.entry, source: "venue", asOf: position.asOf },
    { label: "Liquidation (venue)", price: position.liqPriceVenue, source: "venue", asOf: position.asOf },
    {
      label: "Liquidation (belay)",
      price: position.liqPriceModelled,
      source: "modelled",
      asOf: position.asOf,
      assumptions: position.ttl.assumptions,
    },
  ];
}

/** The read-only preview for a pasted authority (§3 flow B): what arming
 * would look like, rendered verbatim from the §4 row-15 read. No signature
 * is ever requested here. */
export function PastePreview({ authority }: { authority: string }) {
  const [account, setAccount] = useState<Fetched<object> | null>(null);
  const [positions, setPositions] = useState<Fetched<PositionsResponse> | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    api.account(authority).then((fetched) => {
      if (live) setAccount(fetched);
    });
    api.positions(authority).then((fetched) => {
      if (live) setPositions(fetched);
    });
    return () => {
      live = false;
    };
  }, [authority, attempt]);

  const noTraderAccount =
    account !== null && account.ok && "outcome" in account.data && account.data.outcome === "refused";
  const accountWord =
    account !== null && account.ok && !noTraderAccount ? "Trader account found." : null;

  return (
    <section aria-label="Read-only preview" className="mt-4 flex flex-col gap-3">
      <p className="rounded-card border border-risk-medium/40 bg-accent-subtle p-3 text-sm">
        Preview only — read-only. Nothing is delegated and nothing is signed.
      </p>
      <p className="text-sm">
        <span className="text-label uppercase text-text-muted">Authority</span>{" "}
        <span className="break-all font-mono text-micro">{authority}</span>
      </p>
      {account === null || positions === null ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {!account.ok ? (
            <TransportNotice
              what="The preview could not be read — belay could not reach its data."
              onRetry={() => setAttempt((value) => value + 1)}
            />
          ) : noTraderAccount ? (
            <div className="flex flex-col gap-1">
              <p className="text-sm">No Phoenix trader account for this wallet</p>
              <p className="text-sm text-text-secondary">
                Arming needs a Phoenix trader account first.{" "}
                <a
                  href={`/account/new?authority=${encodeURIComponent(authority)}`}
                  className="text-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-accent"
                >
                  Create the trader account
                </a>{" "}
                — one signature, belay submits the transaction.
              </p>
            </div>
          ) : (
            <p className="text-sm">{accountWord}</p>
          )}
          {!positions.ok ? null : positions.data.length > 0 ? (
            <div className="flex flex-col gap-3">
              {positions.data.map((position) => (
                <div key={`${position.market}-${position.side}`} className="flex flex-col gap-1">
                  <p className="text-sm">
                    <span className="text-text-secondary">Position</span> {position.market} ·{" "}
                    {position.side} · size{" "}
                    <span className="tabular-nums">{position.size}</span>
                    <AsOfChip
                      slot={position.asOf.slot}
                      at={position.asOf.at}
                      freshness={position.agreement === "disagrees" ? "disagrees" : undefined}
                      network={NETWORK}
                    />
                  </p>
                  <WhatIfLadder
                    market={position.market}
                    levels={previewLadderLevels(position)}
                    network={NETWORK}
                  />
                </div>
              ))}
            </div>
          ) : noTraderAccount ? null : (
            <p className="text-sm text-text-secondary">No open positions</p>
          )}
        </div>
      )}
    </section>
  );
}

/** The connect-or-paste identity entry. Both entries are always reachable;
 * ?mode= picks the initially emphasised one (§2 URL state). The wallet
 * connect uses the injected provider (F-3) and continues to /account/new. */
export function ConnectPanel({ mode }: { mode: "connect" | "paste" }) {
  const router = useRouter();
  const [tab, setTab] = useState<"connect" | "paste">(mode);
  const [address, setAddress] = useState("");
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [walletNotice, setWalletNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  async function connectWallet() {
    setWalletNotice(null);
    if (typeof window === "undefined" || !window.solana) {
      setWalletNotice(
        "No Solana wallet is detected in this browser — install one, or paste an address below.",
      );
      return;
    }
    // A routine user cancel or provider error rejects the promise — §7: the
    // failure renders words (plain, nothing invented about the reason), the
    // rejection is handled, the screen stays.
    let connected: { publicKey?: unknown } | undefined;
    try {
      connected = (await window.solana.connect()) as { publicKey?: unknown } | undefined;
    } catch {
      setWalletNotice(
        "The wallet did not connect — it may have declined. Try again, or paste an address below.",
      );
      return;
    }
    const publicKey = connected?.publicKey;
    const next =
      publicKey === undefined || publicKey === null ? null : String(publicKey);
    if (!next) {
      setWalletNotice("The wallet did not share an address — try again or paste below.");
      return;
    }
    router.push(`/account/new?authority=${encodeURIComponent(next)}`);
  }

  function submitPaste() {
    setPasteError(null);
    setPreview(null);
    const value = address.trim();
    if (!BASE58.test(value)) {
      setPasteError(BAD_ADDRESS);
      return;
    }
    setPreview(value);
  }

  return (
    <div className="flex flex-col gap-4">
      {/* A toggle pair (aria-pressed), not ARIA tabs — a tablist requires
          tab children (axe aria-required-children); role="group" labels the
          pair without claiming tab semantics. */}
      <div role="group" aria-label="Identity entry" className="flex gap-2">
        <Button
          variant={tab === "connect" ? "default" : "outline"}
          size="sm"
          aria-pressed={tab === "connect"}
          onClick={() => setTab("connect")}
        >
          Connect a wallet
        </Button>
        <Button
          variant={tab === "paste" ? "default" : "outline"}
          size="sm"
          aria-pressed={tab === "paste"}
          onClick={() => setTab("paste")}
        >
          Paste an address
        </Button>
      </div>
      {tab === "connect" ? (
        <div className="flex flex-col gap-2">
          <Button size="lg" onClick={connectWallet}>
            Connect wallet
          </Button>
          {walletNotice ? <p className="text-sm text-text-secondary">{walletNotice}</p> : null}
          <p className="text-micro text-text-muted">
            Or paste an address for a read-only preview — switch with the buttons above.
          </p>
        </div>
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            submitPaste();
          }}
        >
          <label htmlFor="paste-address" className="text-label uppercase text-text-muted">
            Address
          </label>
          <div className="flex gap-2">
            <Input
              id="paste-address"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              aria-invalid={pasteError ? true : undefined}
            />
            <Button type="submit">
              Preview
            </Button>
          </div>
          {pasteError ? <p className="text-sm text-text-secondary">{pasteError}</p> : null}
        </form>
      )}
      {preview ? <PastePreview authority={preview} /> : null}
    </div>
  );
}
