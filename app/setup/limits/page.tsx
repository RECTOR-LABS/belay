// Setup step 2 — daily loss limit, auto-close, slippage, agent keys
// (SPEC-UIUX §4 #5): the daily-loss input with the honest caption, the
// auto-close toggle (default off) with its gap caveat, the slippage cap,
// the agent key (applied after arming — one owner signature), and the
// StaleBaseline explainer behind the plain-language legend. ?step=2 deep
// links (§2); the draft lives in session memory (F-4).
import { SetupSteps, LimitsStep } from "@/components/setup-steps";

export const metadata = { title: "belay — setup limits" };

export default function Page() {
  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">Setup — limits</h1>
      <SetupSteps current={2} />
      <LimitsStep />
    </section>
  );
}
