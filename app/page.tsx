// Landing — the marketing page (SPEC-UIUX §1c: the marketing register lives
// only on "/"): the thesis, the live instrument with the single demo CTA, how
// the rope works, what is proven, and how to run it. Every claim is verbatim
// from README.md at the shipped commit; numbers are unchanged. Public, no
// wallet. §2 row 1's ?demo=1 URL state is inherently satisfied: this surface
// always renders the demo Guardian.
import Link from "next/link";
import { DemoInstrument } from "@/components/demo-instrument";
import { DemoVideo } from "@/components/fe/demo-video";
import { InlineText } from "@/components/fe/inline-text";
import { Button } from "@/components/ui/button";
import {
  FAQ,
  GATES,
  GUARDIAN_MODEL,
  HERO,
  LADDER,
  LIMITATIONS,
  PROVENANCE,
  QUICKSTART,
  TEST_SUITES,
  TESTS_NOTE,
  THIRTY_SECOND,
} from "@/lib/marketing-content";
import { PITCH_CAPTIONS_URL, PITCH_VIDEO_URL, TECH_CAPTIONS_URL, TECH_VIDEO_URL } from "@/lib/media";
import { GITHUB_REPO_URL } from "@/lib/site";

const FORK_PROVENANCE = "Proven on a mainnet fork. Mainnet deploy pending.";
const BETA_STATEMENT =
  "belay is a beta program. It has not been audited. Use funds you can afford to lose.";
const GEOBLOCK_NOTICE = "Phoenix blocks the US, Canada and the UK.";

const th =
  "border-b border-border py-1 pr-3 text-left font-normal text-label uppercase text-text-muted";
const td = "border-b border-border py-1 pr-3 align-top";
const extLink =
  "text-accent underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-accent";

// Poster for both demo videos: the hero card frame (1280×640), served from
// public/ — docs/media/hero.png is outside the app tree and Turbopack does
// not resolve static image imports from there in this worktree layout.
const heroPoster = { src: "/hero-poster.png", width: 1280, height: 640 } as const;

export const metadata = { title: "belay" };

export default function Page() {
  return (
    <section className="mx-auto flex w-full max-w-[45rem] flex-col gap-10 px-4 py-8">
      <header className="flex flex-col gap-4">
        <h1 className="font-grotesk text-display">{HERO.headline}</h1>
        <figure className="flex flex-col gap-1 rounded-card border border-border bg-surface p-4">
          <blockquote className="text-sm">
            The Phoenix rule: a position authority cannot withdraw collateral from
            Phoenix.
          </blockquote>
          <figcaption className="text-micro text-text-muted">
            Sourced: the frozen judge path, verified on the mainnet fork, 2026-12-05.
          </figcaption>
        </figure>
        <figure className="flex flex-col gap-1">
          <blockquote className="border-l-2 border-accent pl-3 text-text-secondary">
            “{HERO.quote}”
          </blockquote>
          <figcaption className="text-micro text-text-muted">— {HERO.quoteSource}</figcaption>
        </figure>
        <p className="text-micro text-text-muted">{FORK_PROVENANCE}</p>
      </header>

      <DemoVideo
        src={PITCH_VIDEO_URL}
        captions={PITCH_CAPTIONS_URL}
        poster={heroPoster}
        label="belay pitch video"
        caption="The pitch (2:57) — the agent's order refused with `StaleBaseline`, the owner's kill switch, the post-kill refusal, live on the fork."
      />

      <section id="instrument" aria-labelledby="instrument-title" className="flex flex-col gap-3">
        <h2 id="instrument-title" className="font-grotesk text-h2">
          The live instrument
        </h2>
        <DemoInstrument />
        <div>
          <Button asChild size="lg">
            <Link href="/replay">Open the demo</Link>
          </Button>
        </div>
      </section>

      <section id="how-it-works" aria-labelledby="how-it-works-title" className="flex flex-col gap-3">
        <h2 id="how-it-works-title" className="font-grotesk text-h2">
          How it works
        </h2>
        <ul className="flex flex-col gap-2">
          {THIRTY_SECOND.map(({ label, text }) => (
            <li key={label} className="text-sm text-text-secondary">
              <strong className="font-medium text-text">{label}</strong> <InlineText text={text} />
            </li>
          ))}
        </ul>
        <h3 className="font-grotesk text-h3">The guardian model</h3>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr>
                <th className={th}>Property</th>
                <th className={th}>How</th>
              </tr>
            </thead>
            <tbody>
              {GUARDIAN_MODEL.map(({ property, how }) => (
                <tr key={property}>
                  <td className={`${td} font-medium text-text`}>{property}</td>
                  <td className={td}>
                    <InlineText text={how} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section id="ladder" aria-labelledby="ladder-title" className="flex flex-col gap-3">
        <h2 id="ladder-title" className="font-grotesk text-h2">
          The check ladder
        </h2>
        <p className="text-sm text-text-secondary">
          <InlineText text={LADDER.intro} />
        </p>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr>
                <th className={th}>#</th>
                <th className={th}>Check</th>
                <th className={th}>Refusal</th>
              </tr>
            </thead>
            <tbody>
              {LADDER.rows.map(({ n, check, refusal }) => (
                <tr key={n}>
                  <td className={td}>{n}</td>
                  <td className={td}>
                    <InlineText text={check} />
                  </td>
                  <td className={td}>
                    <InlineText text={refusal} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-sm text-text-secondary">
          <InlineText text={LADDER.rule} />
        </p>
      </section>

      <section id="evidence" aria-labelledby="evidence-title" className="flex flex-col gap-3">
        <h2 id="evidence-title" className="font-grotesk text-h2">
          Evidence
        </h2>
        <h3 className="font-grotesk text-h3">Gate evidence</h3>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr>
                <th className={th}>Gate</th>
                <th className={th}>Claim</th>
                <th className={th}>Result</th>
              </tr>
            </thead>
            <tbody>
              {GATES.rows.map(({ gate, claim, state, evidence }) => (
                <tr key={gate}>
                  <td className={td}>{gate}</td>
                  <td className={td}>
                    <InlineText text={claim} />
                  </td>
                  <td className={td}>
                    <span className={state === "pass" ? "text-text" : "text-risk-medium"}>
                      {state}
                    </span>
                    <span className="mt-1 flex flex-wrap gap-x-3">
                      {evidence.map((file) => (
                        <a
                          key={file}
                          href={`${GITHUB_REPO_URL}/blob/main/infra/fork/gates/evidence/${file}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={extLink}
                        >
                          {file}
                        </a>
                      ))}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-sm text-text-secondary">
          <InlineText text={GATES.footer} />
        </p>
        <h3 className="font-grotesk text-h3">Test suite</h3>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr>
                <th className={th}>Suite</th>
                <th className={th}>Count</th>
                <th className={th}>Runner</th>
                <th className={th}>Proves</th>
              </tr>
            </thead>
            <tbody>
              {TEST_SUITES.map(({ suite, count, runner, proves }) => (
                <tr key={suite}>
                  <td className={td}>{suite}</td>
                  <td className={td}>{count}</td>
                  <td className={td}>
                    <InlineText text={runner} />
                  </td>
                  <td className={td}>
                    <InlineText text={proves} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-sm text-text-secondary">
          <InlineText text={TESTS_NOTE} />
        </p>
        <h3 className="font-grotesk text-h3">Technical deep-dive</h3>
        <DemoVideo
          src={TECH_VIDEO_URL}
          captions={TECH_CAPTIONS_URL}
          poster={heroPoster}
          label="belay technical video"
          caption="The technical video (3:44) — the Guardian program, the ingest stream, the armed surface, the test suites and the gate evidence."
        />
      </section>

      <section id="provenance" aria-labelledby="provenance-title" className="flex flex-col gap-3">
        <h2 id="provenance-title" className="font-grotesk text-h2">
          Proven where?
        </h2>
        <p className="text-sm text-text-secondary">
          <InlineText text={PROVENANCE.intro} />
        </p>
        <ul className="flex flex-col gap-2">
          {PROVENANCE.bullets.map((bullet) => (
            <li key={bullet} className="text-sm text-text-secondary">
              <InlineText text={bullet} />
            </li>
          ))}
        </ul>
      </section>

      <section id="run-it" aria-labelledby="run-it-title" className="flex flex-col gap-3">
        <h2 id="run-it-title" className="font-grotesk text-h2">
          Run it yourself
        </h2>
        <pre className="overflow-x-auto rounded-card border border-border bg-surface p-4 text-sm">
          <code>{QUICKSTART.join("\n")}</code>
        </pre>
        <p className="text-sm text-text-secondary">
          <InlineText
            text={`The fork lab (validator boot, oracle pusher, gate runner) is documented in [infra/fork README](${GITHUB_REPO_URL}/blob/main/infra/fork/README.md) — it clones production Phoenix state into a local agave 4.4.2 validator and needs a mainnet RPC URL in \`FORK_MAINNET_RPC_URL\`.`}
          />
        </p>
      </section>

      <section id="limitations" aria-labelledby="limitations-title" className="flex flex-col gap-3">
        <h2 id="limitations-title" className="font-grotesk text-h2">
          Limitations (stated, not discovered)
        </h2>
        <ul className="flex flex-col gap-2">
          {LIMITATIONS.map((limitation) => (
            <li key={limitation} className="text-sm text-text-secondary">
              <InlineText text={limitation} />
            </li>
          ))}
        </ul>
      </section>

      <section id="faq" aria-labelledby="faq-title" className="flex flex-col gap-3">
        <h2 id="faq-title" className="font-grotesk text-h2">
          FAQ
        </h2>
        {FAQ.map(({ q, a }) => (
          <div key={q} className="flex flex-col gap-1">
            <h3 className="font-grotesk text-h3">{q}</h3>
            <p className="text-text-secondary">
              <InlineText text={a} />
            </p>
          </div>
        ))}
      </section>

      <footer className="flex flex-col gap-1 text-micro text-text-muted">
        <p>{BETA_STATEMENT}</p>
        <p>{GEOBLOCK_NOTICE}</p>
      </footer>
    </section>
  );
}
