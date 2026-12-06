// Landing — the live instrument (SPEC-UIUX §4 #1, §7 placements, §9 beat
// 0:00): the Phoenix rule on screen and sourced, one live demo Guardian
// (no wallet needed, anti-slop 11), one rope sentence (inside the
// instrument, from the demo rope), exactly one obvious CTA, and the §7
// attribution lines. Public, no wallet.
import Link from "next/link";
import { DemoInstrument } from "@/components/demo-instrument";
import { Button } from "@/components/ui/button";

const FORK_PROVENANCE = "Proven on a mainnet fork. Mainnet deploy pending.";
const BETA_STATEMENT =
  "belay is a beta program. It has not been audited. Use funds you can afford to lose.";
const GEOBLOCK_NOTICE = "Phoenix blocks the US, Canada and the UK.";
const VENUE_ATTRIBUTION =
  "Built on Phoenix by Ellipsis Labs. Rise SDK (MIT). Market data: Phoenix public API.";
const LIBRARY_ATTRIBUTION = "UI: shadcn/ui · Radix · Tailwind CSS. Charts: lightweight-charts.";

export const metadata = { title: "belay" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  // §2 row 1 URL state: ?demo=1 forces the demo Guardian. The landing is the
  // public pre-wallet surface, so the demo Guardian is always what renders;
  // the parameter is honoured and carried through to the instrument.
  const params = await searchParams;
  const demoForced = params.demo === "1";
  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">The live instrument</h1>
      <p className="text-micro text-text-muted">{FORK_PROVENANCE}</p>
      <figure className="flex flex-col gap-1 rounded-card border border-border bg-surface p-4">
        <blockquote className="text-sm">
          The Phoenix rule: a position authority cannot withdraw collateral from
          Phoenix.
        </blockquote>
        <figcaption className="text-micro text-text-muted">
          Sourced: the frozen judge path, verified on the mainnet fork, 2026-12-05.
        </figcaption>
      </figure>
      <DemoInstrument forced={demoForced} />
      <div>
        <Button asChild size="lg">
          <Link href="/replay">Open the demo</Link>
        </Button>
      </div>
      <footer className="flex flex-col gap-1 text-micro text-text-muted">
        <p>{BETA_STATEMENT}</p>
        <p>{GEOBLOCK_NOTICE}</p>
        <p>{VENUE_ATTRIBUTION}</p>
        <p>{LIBRARY_ATTRIBUTION}</p>
      </footer>
    </section>
  );
}
