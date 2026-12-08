import type { ReactNode } from "react";
import Link from "next/link";

// InlineText — minimal inline markup for README-verbatim copy: **bold**,
// `code`, and [label](href) links. No markdown renderer exists in the repo
// and the landing needs nothing more than these three (lib/format.ts formats
// event payloads, not prose).
const TOKEN = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/;

const linkClass =
  "text-accent underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-accent";

export function InlineText({ text }: { text: string }): ReactNode {
  return text.split(TOKEN).map((piece, i) => {
    if (piece.startsWith("**") && piece.endsWith("**")) {
      return (
        <strong key={i} className="font-medium text-text">
          {piece.slice(2, -2)}
        </strong>
      );
    }
    if (piece.startsWith("`") && piece.endsWith("`")) {
      return (
        <code key={i} className="font-mono text-sm text-text">
          {piece.slice(1, -1)}
        </code>
      );
    }
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(piece);
    if (link) {
      const [, label, href] = link;
      if (href.startsWith("/")) {
        return (
          <Link key={i} href={href} className={linkClass}>
            {label}
          </Link>
        );
      }
      return (
        <a key={i} href={href} target="_blank" rel="noopener noreferrer" className={linkClass}>
          {label}
        </a>
      );
    }
    return piece;
  });
}
