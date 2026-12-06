// app/api/csp-report/route.ts — POST /api/csp-report (deploy hardening,
// RECTOR approval 2026-12-06): browser CSP-violation sink for the FE
// production CSP's report-uri. Thin adapter over services/csp-report.ts,
// which owns the documented fail-safe contract (405/413/400/204) and the
// scheme+host log reduction (query strings can carry tokens — scheme+host
// only, truncated; never a full URL). The log line is a single JSON object
// on stdout (Vercel log drain — CI-era monitoring reads logs; no
// persistence). Plain Response (not NextResponse): the contract tests run
// under node --test where bare specifiers like "next/server" do not
// resolve.
import { cspReport } from "../../../services/csp-report.ts";

export async function POST(request: Request): Promise<Response> {
  return cspReport(request, (entry) => console.log(JSON.stringify(entry)));
}
