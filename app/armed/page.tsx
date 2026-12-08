// /armed — §2 row 7, the one live screen. The initial §4 reads (rows 1–4)
// are SERVER-side (the SPEC-FE §10 first-paint pin: server components fetch
// + parse, then hydrate — no client waterfall), through the api layer's
// absolute-origin seam. The stream takes over after hydration
// (components/armed-surface.tsx owns the §4-row-11 connection). Guards are
// server-side (§2): delegate_state = wallet_authority redirects to
// /setup/rope. ?event=<id> highlights an event; ?policy= overrides the
// demo-policy key (documented in docs/VERSIONS-FE.md).
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { createApi } from "@/lib/api";
import { ArmedSurface } from "@/components/armed-surface";
import { DEMO_POLICY } from "@/components/setup-steps";

export const metadata = { title: "belay — armed" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const policy =
    typeof params.policy === "string" && params.policy !== "" ? params.policy : DEMO_POLICY;
  const highlightEventId = typeof params.event === "string" ? params.event : undefined;

  // Server-component fetches need an absolute origin (the pre-approved
  // lib/api.ts seam); the request's own host is the API plane's origin.
  const h = await headers();
  const host = h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  const serverApi = createApi({ baseUrl: `${proto}://${host}` });

  const [state, rope, positions, events] = await Promise.all([
    serverApi.state(policy),
    serverApi.rope(policy),
    serverApi.positions(policy),
    serverApi.events(policy),
  ]);

  // §2 row 7's server-side guard — the parsed read decides, never a flag.
  if (state.ok && state.data.policy.delegate_state === "wallet_authority") {
    redirect("/setup/rope");
  }

  return (
    <section className="mx-auto flex w-full max-w-[60rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">Armed</h1>
      <ArmedSurface
        policy={policy}
        initial={{ state, rope, positions, events }}
        highlightEventId={highlightEventId}
        network="mainnet-fork"
      />
    </section>
  );
}
