// /agents — §2 row 10, the allowlist (SPEC-UIUX §4 #10). The client surface
// (components/agent-allowlist.tsx) folds §4 row 5's refusals and row 4's
// order events into per-key last-order rows; add/revoke are owner-signature
// renderers over POST /api/policy (§4 row 8). ?policy= overrides the
// demo-policy key (VERSIONS-FE).
import { AgentAllowlist } from "@/components/agent-allowlist";
import { DEMO_POLICY } from "@/components/setup-steps";

export const metadata = { title: "belay — agent allowlist" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const policy =
    typeof params.policy === "string" && params.policy !== "" ? params.policy : DEMO_POLICY;
  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">Agent allowlist</h1>
      <AgentAllowlist policy={policy} network="mainnet-fork" />
    </section>
  );
}
