// Connect-or-paste (SPEC-UIUX §4 #2, §7 geoblock placement): the identity
// entry — wallet connect via the injected provider, or a paste field with
// validation for the read-only §4 row-15 preview. Public.
import { ConnectPanel } from "@/components/paste-preview";

const READ_ONLY_LINE =
  "Previewing an address is read-only — nothing is delegated and nothing is signed.";
const GEOBLOCK_NOTICE = "Phoenix blocks the US, Canada and the UK.";

export const metadata = { title: "belay — connect" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  // §2 row 2 URL state: ?mode=connect|paste picks the initially emphasised
  // identity entry; anything else falls back to connect.
  const mode = (await searchParams).mode === "paste" ? "paste" : "connect";
  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">Connect or paste</h1>
      <ConnectPanel mode={mode} />
      <p className="text-micro text-text-muted">{READ_ONLY_LINE}</p>
      <footer className="text-micro text-text-muted">
        <p>{GEOBLOCK_NOTICE}</p>
      </footer>
    </section>
  );
}
