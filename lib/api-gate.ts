// lib/api-gate.ts — parked API gate (2026-12-25). Pure decision: given a
// request pathname and the API_PARKED flag, return the 410 parked Response
// (built with plain Response so node --test can exercise it without
// next/server, same pattern as app/api/health/route.ts), or null when the
// request should proceed. Unset API_PARKED = parked; "0" disables the gate.
import { buildCspHeader, rpcOriginFromEndpoint } from "./csp.ts";

export function parkedApiResponse(
  pathname: string,
  apiParked: string | undefined,
  rpcEndpoint: string | undefined,
  nodeEnv: string | undefined,
): Response | null {
  if (
    (pathname === "/api" || pathname.startsWith("/api/")) &&
    apiParked !== "0"
  ) {
    const csp = buildCspHeader({
      nonce: Buffer.from(crypto.randomUUID()).toString("base64"),
      rpcOrigin: rpcOriginFromEndpoint(rpcEndpoint),
      isDev: nodeEnv === "development",
    });
    const response = new Response(
      JSON.stringify({
        status: "parked",
        reason: "project parked — hackathon wind-down 2026-12-25",
      }),
      {
        status: 410,
        headers: {
          "Content-Type": "application/json",
          "Content-Security-Policy": csp,
        },
      },
    );
    return response;
  }
  return null;
}
