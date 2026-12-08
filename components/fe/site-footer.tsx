// SiteFooter — the global footer (SPEC-UIUX §7 placements): explore links,
// build links, live status, and the §7 attribution lines. Rendered as a
// direct child of <body> after <main>, so this <footer> is the page's one
// contentinfo landmark (a footer nested inside main/section would not be).
import Link from "next/link";
import { ForkChip } from "@/components/fork-chip";
import { GitHubMark } from "@/components/fe/github-mark";
import { PITCH_DURATION, PITCH_VIDEO_URL, TECH_DURATION, TECH_VIDEO_URL } from "@/lib/media";
import { GITHUB_REPO_URL, SITE_LINKS } from "@/lib/site";

const VENUE_ATTRIBUTION =
  "Built on Phoenix by Ellipsis Labs. Rise SDK (MIT). Market data: Phoenix public API.";
const LIBRARY_ATTRIBUTION = "UI: shadcn/ui · Radix · Tailwind CSS. Charts: lightweight-charts.";

const footerLinkClass =
  "text-text-secondary underline underline-offset-2 transition-opacity duration-150 hover:opacity-80 hover:text-text focus-visible:outline-2 focus-visible:outline-accent";

const buildLinks: ReadonlyArray<{ href: string; label: string; mark?: boolean }> = [
  { href: GITHUB_REPO_URL, label: "Source on GitHub", mark: true },
  { href: `${GITHUB_REPO_URL}#quickstart`, label: "README and quickstart" },
  { href: `${GITHUB_REPO_URL}/blob/main/docs/DESIGN.md`, label: "Design spec" },
  { href: `${GITHUB_REPO_URL}/tree/main/infra/fork`, label: "Fork lab" },
  { href: PITCH_VIDEO_URL, label: `Pitch video (${PITCH_DURATION})` },
  { href: TECH_VIDEO_URL, label: `Technical video (${TECH_DURATION})` },
];

export function SiteFooter() {
  return (
    <footer className="border-t border-border px-4 py-8 text-sm">
      <div className="mx-auto flex w-full max-w-[45rem] flex-col gap-6">
        <div className="grid gap-6 md:grid-cols-3">
          <div className="flex flex-col gap-2">
            <Link
              href="/"
              className="font-mono text-base font-medium tracking-tight lowercase"
            >
              belay
            </Link>
            <p className="text-text-secondary">On-chain rope for delegated perps trading</p>
          </div>
          <nav aria-label="Explore" className="flex flex-col gap-2">
            <h2 className="font-grotesk text-h3">Explore</h2>
            {SITE_LINKS.map(({ href, label }) => (
              <Link key={href} href={href} className={footerLinkClass}>
                {label}
              </Link>
            ))}
          </nav>
          <nav aria-label="Build" className="flex flex-col gap-2">
            <h2 className="font-grotesk text-h3">Build</h2>
            {buildLinks.map(({ href, label, mark }) => (
              <a
                key={href}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className={`${footerLinkClass}${mark ? " inline-flex items-center gap-1.5" : ""}`}
              >
                {mark ? <GitHubMark className="size-4" /> : null}
                {label}
              </a>
            ))}
          </nav>
        </div>
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <h2 className="font-grotesk text-h3">Status</h2>
          <div className="flex flex-wrap items-center gap-2">
            <ForkChip network="mainnet-fork" />
            <span className="rounded-chip border border-border px-1.5 py-0.5 text-label text-text-muted">
              Beta · unaudited
            </span>
          </div>
          {/* Static README counts, not freshness-bearing readings — plain text
              keeps the A-5 as-of-adjacency gate honest (no fake as-of). */}
          <p className="text-text-secondary">
            66 program · 177 backend · 146 frontend tests passing · 4 of 7 gate artifacts green
          </p>
          <p className="text-text-secondary">License: none — all rights reserved.</p>
        </div>
        <div className="flex flex-col gap-1 text-micro text-text-muted">
          <p>{VENUE_ATTRIBUTION}</p>
          <p>{LIBRARY_ATTRIBUTION}</p>
        </div>
      </div>
    </footer>
  );
}
