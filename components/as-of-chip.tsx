import { cn } from "cn";
import type { z } from "zod";
import { Freshness } from "../shared/schemas/enums.ts";
import { formatAsOf } from "../lib/format.ts";
import { ForkChip } from "./fork-chip.tsx";
import type { Network } from "./fork-chip.tsx";

/** The §4 freshness union, derived from the shared schema — never restated. */
type FreshnessValue = z.infer<typeof Freshness>;

// AsOfChip — SPEC-FE §5: micro-type "slot 1234 · 12:03:11 UTC" adjacent to
// every number. freshness beyond live dims the chip and adds the enum word
// (closed enums render by name, never paraphrased); fork routing appends the
// fork chip (SPEC-UIUX §11). Absence beside a number is a build failure
// (§12), enforced by assertAsOfAdjacency below.
export function AsOfChip({
  slot,
  at,
  freshness = "live",
  network,
}: {
  slot?: number;
  at?: string;
  freshness?: FreshnessValue;
  network?: Network;
}) {
  return (
    <span
      data-as-of={formatAsOf(slot, at)}
      data-freshness={freshness === "live" ? undefined : freshness}
      className={cn(
        "inline-flex items-center gap-1 text-micro text-text-muted",
        freshness !== "live" && "opacity-60",
      )}
    >
      {formatAsOf(slot, at)}
      {freshness !== "live" ? <span>{freshness}</span> : null}
      <ForkChip network={network} />
    </span>
  );
}

// --- §12 A-5 invariant helper ------------------------------------------------
// The convention the gate enforces: a DATA numeral carries `tabular-nums`
// (copy text like "1 transaction · 1 signature" never does); an AsOfChip
// carries `data-as-of`. Every tabular-nums element must have an AsOfChip
// SIBLING in the same parent — the chip adjacent to the number. A chip
// elsewhere in the tree is not adjacency.

interface HtmlNode {
  attrs: string;
  children: HtmlNode[];
}

const VOID_ELEMENTS: Record<string, true> = {
  area: true,
  base: true,
  br: true,
  col: true,
  embed: true,
  hr: true,
  img: true,
  input: true,
  link: true,
  meta: true,
  param: true,
  source: true,
  track: true,
  wbr: true,
};

const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)(\/?)>/g;

/**
 * §12 render gate: throws when rendered HTML shows a numeric value
 * (tabular-nums) without an adjacent AsOfChip (data-as-of sibling in the
 * same parent). Runs on server-rendered markup — "absence is a build
 * failure", so a component that breaks it breaks the test suite.
 */
export function assertAsOfAdjacency(html: string): void {
  const root: HtmlNode = { attrs: "", children: [] };
  const stack: HtmlNode[] = [root];
  for (const match of html.matchAll(TAG_RE)) {
    const [, name, attrs, selfClose] = match;
    if (match[0].startsWith("</")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node: HtmlNode = { attrs: attrs ?? "", children: [] };
    stack[stack.length - 1]!.children.push(node);
    const void_ = name!.toLowerCase() in VOID_ELEMENTS;
    if (!void_ && selfClose !== "/") stack.push(node);
  }
  const offenders: string[] = [];
  const visit = (parent: HtmlNode): void => {
    for (const child of parent.children) {
      if (
        /tabular-nums/.test(child.attrs) &&
        !parent.children.some((sibling) => /data-as-of/.test(sibling.attrs))
      ) {
        offenders.push(child.attrs.trim().slice(0, 120));
      }
      visit(child);
    }
  };
  visit(root);
  if (offenders.length > 0) {
    throw new Error(
      `A-5 (SPEC-FE §12): number(s) rendered without an adjacent as-of chip — ` +
        `every tabular-nums element needs a data-as-of sibling: ${offenders.join(" | ")}`,
    );
  }
}
