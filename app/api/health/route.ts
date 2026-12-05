// app/api/health/route.ts — GET /api/health (SPEC-BE §8). Values are stubbed
// "unknown" until Task 9 wires the real probes; the SHAPE is the contract.
// Plain Response (not NextResponse): identical in route handlers, and the
// contract test runs under node --test where bare specifiers like
// "next/server" do not resolve.
export async function GET() {
  return Response.json({
    ledgerLag: "unknown",
    daemonHeartbeat: "unknown",
    cursorLag: "unknown",
    freshness: "unknown",
  });
}
