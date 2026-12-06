// Setup step 1 — leverage cap + market allowlist (SPEC-UIUX §4 #4): the
// max-leverage control with labelled marks, the market allowlist, and the
// running rope-preview sentence. The draft lives in session memory (F-4);
// ?step=1 is the deep link (§2).
import { SetupSteps, RopeStep } from "@/components/setup-steps";

export const metadata = { title: "belay — setup rope" };

export default function Page() {
  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-6 px-4 py-8">
      <h1 className="font-grotesk text-h1">Setup — rope</h1>
      <SetupSteps current={1} />
      <RopeStep />
    </section>
  );
}
