// lib/site.ts — site-level constants shared by the primary nav and the
// global footer. Hash links target landing sections; they never take
// aria-current.
export const GITHUB_REPO_URL = "https://github.com/RECTOR-LABS/belay";
export const SITE_LINKS = [
  { href: "/", label: "Overview" },
  { href: "/replay", label: "Replay" },
  { href: "/#how-it-works", label: "How it works" },
  { href: "/#evidence", label: "Evidence" },
  { href: "/#faq", label: "FAQ" },
] as const;
