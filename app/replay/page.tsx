// /replay — §2 row 11: the recorded demo run, beat by beat, fork-labelled
// throughout (SPEC-UIUX §3 flow C). Read-only by construction — the viewer
// renders recorded evidence and navigation links, never a write affordance.
// ?run=<id>&beat=<n> is §2 URL state.
import { ReplayViewer } from "@/components/replay-viewer";

export const metadata = { title: "belay — replay" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const runId = typeof params.run === "string" && params.run !== "" ? params.run : undefined;
  const beat =
    typeof params.beat === "string" && /^\d+$/.test(params.beat) ? Number(params.beat) : undefined;
  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">Replay</h1>
      <ReplayViewer runId={runId} beat={beat} />
    </section>
  );
}
