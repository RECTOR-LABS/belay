// Before you arm — setup step 3, the signature moment (SPEC-UIUX §4 #6):
// this page composes the page-level zones around T5's BeforeYouArm card —
// the "3 of 3" step marker, the "It cannot withdraw." sentence, the
// auto-close row + caption, and the beta statement footer (§7 placement).
// ?step=3 deep links (§2); the arm signature request runs over
// POST /api/delegate/build + POST /api/orders/submit (§4 row 14, F-5).
// `authority`/`demo` are the session-identity and demo-policy URL context
// the reads key on.
import { SetupSteps, ConfirmStep } from "@/components/setup-steps";

const BETA_STATEMENT =
  "belay is a beta program. It has not been audited. Use funds you can afford to lose.";

export const metadata = { title: "belay — before you arm" };

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const authority = typeof params.authority === "string" ? params.authority : undefined;
  const demo = params.demo === "1";
  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">Before you arm</h1>
      <SetupSteps current={3} />
      <ConfirmStep authority={authority} demo={demo} />
      <footer className="text-micro text-text-muted">
        <p>{BETA_STATEMENT}</p>
      </footer>
    </section>
  );
}
