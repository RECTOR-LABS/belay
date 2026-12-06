"use client";

// /account/new — Phoenix trader-account creation (SPEC-UIUX §4 #3, SPEC-FE
// §4 row 16): the current-authority readout, what the transaction does, the
// cost line, and the signature request rendered over POST /api/account/build
// + POST /api/orders/submit (F-5: the client is a signature-request
// renderer). Preflight checks render before the wallet is asked to sign; a
// build failure never produces a sign prompt. TraderAccountExists renders a
// typed row with the next step. Client page: the authority arrives as URL
// state (?authority= — session identity, nothing durable client-side, F-4).
import { use, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import type { PreflightCheck, Receipt } from "@/shared/schemas/api";
import {
  ChecksTable,
  JourneyNotice,
  JourneyReceipt,
  buildRefusalNotice,
  signTransactionBase64,
} from "@/components/setup-steps";
import { Button } from "@/components/ui/button";

type Notice = { title: string; reason?: string | null };

// Plain words for the row-16 refusal (§6 enum, §7 next action). Other
// reasons fall back honestly to the generic words.
const BUILD_WORDS: Record<string, string> = {
  TraderAccountExists: "A Phoenix trader account already exists for this wallet.",
};

export default function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = use(searchParams);
  const authority =
    typeof params.authority === "string" ? params.authority : undefined;
  const [checks, setChecks] = useState<PreflightCheck[] | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [running, setRunning] = useState(false);

  async function run() {
    if (!authority || running) return;
    setRunning(true);
    setNotice(null);
    setChecks(null);
    setReceipt(null);
    const built = await api.accountBuild(authority);
    if (!built.ok) {
      setNotice({ title: "The transaction could not be built — belay could not reach its data." });
      setRunning(false);
      return;
    }
    if ("outcome" in built.data) {
      setNotice({ title: "", reason: built.data.refusalReason });
      setRunning(false);
      return;
    }
    setChecks(built.data.preflightChecks);
    // §4 row 16: the checks render before the signature is asked for — one
    // frame so the table commits before the wallet popup opens. No state
    // derives from this frame; it only orders the ask.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    if (!built.data.preflightChecks.every((check) => check.passed)) {
      setNotice({ title: "The transaction cannot be signed until every check passes." });
      setRunning(false);
      return;
    }
    let signedTx: string;
    try {
      signedTx = await signTransactionBase64(built.data.transactionBase64);
    } catch (error) {
      setNotice({
        title: error instanceof Error ? error.message : "The wallet refused to sign.",
      });
      setRunning(false);
      return;
    }
    const submitted = await api.orderSubmit({
      signedTxBase64: signedTx,
      policyPda: "",
      kind: "account",
    });
    setRunning(false);
    if (!submitted.ok) {
      setNotice({
        title: "The signed transaction could not be submitted — belay could not reach its data.",
      });
      return;
    }
    setReceipt(submitted.data);
  }

  const refusal = notice?.reason ? notice.reason : null;
  const refusalWords = refusal
    ? (BUILD_WORDS[refusal] ?? "Refused — the gateway rejected this build.")
    : null;

  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">Create trader account</h1>
      <p className="text-sm">
        <span className="text-label uppercase text-text-muted">Owner</span>{" "}
        {authority ? (
          <span className="break-all font-mono text-micro">{authority}</span>
        ) : (
          "—"
        )}
      </p>
      <div className="flex flex-col gap-2 text-sm text-text-secondary">
        <p>
          Creates your Phoenix trader account. Your wallet signs once — belay submits the
          transaction. Nothing is delegated here; delegation happens when you arm the guardian.
        </p>
        <p>Cost: the account rent, shown in the checks before you sign.</p>
      </div>
      {authority ? (
        <div>
          <Button size="lg" onClick={run} disabled={running}>
            Create trader account (1 signature)
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <Button size="lg" disabled>
            Create trader account (1 signature)
          </Button>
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
        </div>
      )}
      {checks ? <ChecksTable checks={checks} /> : null}
      {receipt ? (
        <JourneyReceipt receipt={receipt}>
          {receipt.outcome === "filled" ? (
            <div className="flex flex-col gap-1">
              <p className="text-sm">Trader account created.</p>
              <p className="text-sm">
                <Link
                  href="/setup/rope?step=1"
                  className="text-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-accent"
                >
                  Continue to the rope
                </Link>
              </p>
            </div>
          ) : null}
          {receipt.outcome === "pending" ? (
            <p className="text-sm text-text-secondary">
              Waiting to land — the journey continues when the account exists.
            </p>
          ) : null}
        </JourneyReceipt>
      ) : null}
      {refusalWords ? (
        <>
          <JourneyNotice
            title={refusalWords}
            reason={refusal}
            action={refusal === "TraderAccountExists" ? { label: "Preview on /connect", href: "/connect?mode=paste" } : undefined}
          >
            {refusal === "TraderAccountExists" ? (
              <p className="text-sm">
                Or continue to setup with the existing account —{" "}
                <Link
                  href="/setup/rope?step=1"
                  className="text-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-accent"
                >
                  go to the rope
                </Link>
                .
              </p>
            ) : null}
          </JourneyNotice>
        </>
      ) : notice ? (
        <JourneyNotice title={notice.title} />
      ) : null}
    </section>
  );
}

