import { NextResponse, type NextRequest } from "next/server";
import { buildCspHeader, rpcOriginFromEndpoint } from "./lib/csp.ts";
import { parkedApiResponse } from "./lib/api-gate.ts";

// proxy.ts — the §13 production CSP with per-request nonce plumbing.
//
// This file is `proxy.ts`, NOT `middleware.ts`: this repo's Next.js (v16)
// deprecated the middleware file convention and renamed it to proxy
// (node_modules/next/dist/docs/app/api-reference/file-conventions/proxy.md —
// authoritative for this version; the plan's `middleware.ts` name predates
// that, recorded in docs/VERSIONS-FE.md). The CSP guidance followed here is
// node_modules/next/dist/docs/app/guides/content-security-policy.md.
//
// Mechanics (per the current docs): the proxy generates a fresh nonce per
// request, sets the CSP on BOTH the request headers (Next's SSR parses the
// `nonce-…` token out of the request CSP header and applies it to framework
// scripts, page bundles and the inline bootstrap) and the response headers
// (the browser's enforced policy). Pages must be dynamically rendered for
// the nonce to exist — app/layout.tsx awaits connection() once for the whole
// route tree. F-3's single RPC origin rides connect-src from
// SOLANA_RPC_ENDPOINT (lib/csp.ts holds the per-directive §13 rationale);
// no venue origin is ever derivable — the builder takes only that one origin.
export function proxy(request: NextRequest) {
  // API gate (parked 2026-12-25): lib/api-gate.ts returns the 410 parked
  // response before any handler, provider, DB, or KV call. Unset
  // API_PARKED = parked; API_PARKED=0 disables the gate.
  const gated = parkedApiResponse(
    request.nextUrl.pathname,
    process.env.API_PARKED,
    process.env.SOLANA_RPC_ENDPOINT,
    process.env.NODE_ENV,
  );
  if (gated !== null) {
    const res = NextResponse.json(
      { status: "parked", reason: "project parked — hackathon wind-down 2026-12-25" },
      { status: 410 },
    );
    res.headers.set("Content-Security-Policy", gated.headers.get("Content-Security-Policy") ?? "");
    return res;
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = buildCspHeader({
    nonce,
    rpcOrigin: rpcOriginFromEndpoint(process.env.SOLANA_RPC_ENDPOINT),
    isDev: process.env.NODE_ENV === "development",
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      // API routes only — the parked gate above. Runs before every
      // route handler, including orders/submit and orders/build.
      source: "/api/:path*",
    },
    {
      // Pages and client navigations only — the docs' recommended matcher:
      // static assets and image optimization carry no CSP header
      // (the page's connect-src/img-src governs those loads), and nonce
      // plumbing is skipped for next/link prefetches.
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
