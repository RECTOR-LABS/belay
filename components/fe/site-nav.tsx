"use client";

// SiteNav — primary navigation, rendered on every route between TopBar and
// main (SPEC-UIUX §2). Active state: "/" only on the landing, "/replay" on
// the replay routes; hash links into landing sections never take
// aria-current.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { GITHUB_REPO_URL, SITE_LINKS } from "@/lib/site";
import { GitHubMark } from "@/components/fe/github-mark";

export function SiteNav() {
  const pathname = usePathname();
  return (
    <nav
      aria-label="Primary"
      className="flex h-10 items-center gap-4 overflow-x-auto border-b border-border px-4 text-sm"
    >
      {SITE_LINKS.map(({ href, label }) => {
        const active =
          href === "/"
            ? pathname === "/"
            : href === "/replay"
              ? pathname.startsWith("/replay")
              : false;
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={`whitespace-nowrap text-text-secondary transition-opacity duration-150 hover:opacity-80 hover:text-text focus-visible:outline-2 focus-visible:outline-accent${active ? " text-accent" : ""}`}
          >
            {label}
          </Link>
        );
      })}
      <a
        href={GITHUB_REPO_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="belay on GitHub"
        className="ml-auto inline-flex items-center focus-visible:outline-2 focus-visible:outline-accent"
      >
        <GitHubMark className="size-4" />
      </a>
    </nav>
  );
}
