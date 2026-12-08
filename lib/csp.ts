import { BLOB_ORIGIN } from "./media.ts";

// lib/csp.ts — the §13 production Content Security Policy builder (SPEC-FE
// §13, normative). proxy.ts (this repo's Next 16 nonce plumbing — the
// middleware file convention is deprecated and renamed to proxy) builds one
// header per request from this module; tests/fe/09-demo.spec.ts imports the
// same builder so the live header is asserted against the config-derived
// expectation, never re-stated.
//
// Per-directive rationale (§13's table, kept with the policy it justifies):
//   default-src 'self'            — everything is first-party; anything else
//                                   must be justified below.
//   script-src 'self' 'unsafe-inline' 'strict-dynamic' 'nonce-<generated>'
//                                 — Next.js hydration needs the inline
//                                   bootstrap; nonce+strict-dynamic blocks
//                                   injected scripts while allowing the
//                                   framework's loads ('self'/'unsafe-inline'
//                                   are the CSP2 fallbacks; CSP3 browsers
//                                   ignore them under strict-dynamic). Dev
//                                   adds 'unsafe-eval': React uses eval for
//                                   dev debuggability (current Next docs;
//                                   never needed in production).
//   style-src 'self' 'unsafe-inline'
//                                 — Tailwind v4 and Radix inject inline
//                                   styles; no style CDN is used.
//   img-src 'self' data: blob:    — first-party images plus the data/blob
//                                   URIs chart and icon paths use.
//   media-src 'self' [BLOB]       — the two demo recordings stream from the
//                                   public Vercel Blob store (lib/media.ts,
//                                   static content, stable pathnames). <track>
//                                   caption files are same-origin. No other
//                                   media origin; no frame-src (no iframes).
//   font-src 'self'               — next/font self-hosts both faces.
//   connect-src 'self' [+ RPC]    — the client talks only to our API and,
//                                   for the wallet's transaction submission
//                                   (F-3), the ONE configured RPC endpoint —
//                                   its origin derived from
//                                   SOLANA_RPC_ENDPOINT (build/runtime
//                                   config). Phoenix's REST/WS are NEVER
//                                   called from the browser: SPEC-BE §7.0
//                                   places the venue socket on the Daemon
//                                   and all venue reads arrive via /api/*.
//                                   No wildcard, no venue origin — the
//                                   builder structurally cannot emit one.
//   frame-ancestors 'none' /
//   object-src 'none' / base-uri 'self'
//                                 — no embedding, plugins or base hijack on
//                                   an instrument that signs transactions.
//   form-action 'self'            — forms post to our own handlers only.
//   upgrade-insecure-requests     — any http subresource upgrades on the
//                                   https origin (inert on localhost dev).
//   report-uri /api/csp-report    — violations surface in CI-era monitoring
//                                   before submission (§13); the endpoint is
//                                   the BE plane's monitoring sink.

export interface CspInput {
  /** The per-request nonce (base64) — caller generates it fresh. */
  nonce: string;
  /** Origin of SOLANA_RPC_ENDPOINT, or null when none is configured. */
  rpcOrigin: string | null;
  /** Dev builds add 'unsafe-eval' for React's eval-based debuggability. */
  isDev: boolean;
}

/** The one F-3 connect-src origin from config. A missing value is honest
 * (nothing to allow — the policy stays 'self'-only); a value that is not a
 * URL is a config error and fails fast rather than silently weakening the
 * policy (house convention: no silent fallbacks). */
export function rpcOriginFromEndpoint(endpoint: string | undefined): string | null {
  if (endpoint === undefined || endpoint === "") return null;
  const url = new URL(endpoint);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`SOLANA_RPC_ENDPOINT must be an http(s) URL, got: ${endpoint}`);
  }
  return url.origin;
}

export function buildCspHeader({ nonce, rpcOrigin, isDev }: CspInput): string {
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline' 'strict-dynamic' 'nonce-${nonce}'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    `media-src 'self' ${BLOB_ORIGIN}`,
    "font-src 'self'",
    `connect-src 'self'${rpcOrigin === null ? "" : ` ${rpcOrigin}`}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "upgrade-insecure-requests",
    "report-uri /api/csp-report",
  ];
  return directives.join("; ") + ";";
}
