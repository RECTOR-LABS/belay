// lib/format.ts — the ONE formatter pair (SPEC-UIUX §10: numbers from a
// single pair, mono numerals via tabular-nums) plus the as-of label and the
// Details-excerpt formatter shared by the refusal row and evidence drawer.
// Presentation of server-provided values only — no derivation, no clock
// reads (SPEC-FE §3 hard constraint).
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

/** "$38" / "$100.25" — the USD half of the formatter pair. */
export function formatUsd(n: number): string {
  return usd.format(n);
}

/** "12:03:11 UTC" from an ISO-8601 at-stamp (§5 AsOfChip format); an
 * unparseable stamp renders the honest "—", never a guessed time. */
export function formatClock(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "—";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}

/** §5 AsOfChip label: "slot 1234 · 12:03:11 UTC". Present parts render,
 * absent parts are omitted, no data at all renders "—" (§6 honest empty). */
export function formatAsOf(slot?: number, at?: string): string {
  const parts: string[] = [];
  if (typeof slot === "number") parts.push(`slot ${slot}`);
  if (at) parts.push(formatClock(at));
  return parts.length > 0 ? parts.join(" · ") : "—";
}

/** Program-log excerpt behind a Details disclosure (§5): strings pass
 * through, structures render as JSON; long payloads excerpt, never truncated
 * silently. */
export function formatDetails(details: unknown): string {
  const s =
    typeof details === "string"
      ? details
      : JSON.stringify(details ?? null, null, 2);
  return s.length > 2000 ? `${s.slice(0, 2000)}…` : s;
}
