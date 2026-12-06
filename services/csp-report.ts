// services/csp-report.ts — POST /api/csp-report browser CSP-violation sink
// (deploy hardening, RECTOR approval 2026-12-06). The FE production CSP
// (belay-fe lib/csp.ts report-uri /api/csp-report) sends violations here;
// before this route existed they landed as 404s on the deployed preview.
//
// Fail-safe contract — a CSP report is browser fire-and-forget, so a sink
// that errors (or reflects) just breeds retry noise:
//   · non-POST                      → 405, empty body, Allow: POST
//   · body larger than 64 KiB       → 413, empty body (checked on the
//     Content-Length header first, then on the actual bytes)
//   · malformed JSON                → 400 {error: "csp_report_malformed_json"}
//   · wrong shape (parsed but neither a `{"csp-report": {…}}` nor a Report-To
//     `{"body": {…}}` envelope)     → 400 {error: "csp_report_wrong_shape"}
//   · everything else               → 204 No Content, empty body, exactly one
//     structured log line
// Never a 5xx on bad input; the payload is never reflected back (error
// bodies carry a fixed code, never request data).
//
// Media types are deliberately NOT policed: Chrome sends
// `application/csp-report`, Report-To sends `application/reports+json`,
// others send `application/json` — the body parses as JSON in every case,
// so gating on the header would only manufacture 415 noise.
//
// NO auth (browsers cannot authenticate) and NO persistence (CI-era
// monitoring reads logs; no table, no Redis key). Logging goes through the
// injected `log` sink — the route binds the console JSON line, tests capture
// entries — the same deps-injection seam every other service uses.
//
// PRIVACY REDUCTION (this is the deliberate choice): the blocked target is
// logged as scheme+host ONLY — `blocked-uri` values carry full URLs whose
// query strings and fragments routinely contain tokens, session ids or
// injected payloads; the host alone is what "which origin is violating"
// needs. Opaque scheme targets (`data:…`) keep the scheme only; scheme-less
// directive-style tokens (`inline`, `eval`) carry nothing reducible and stay
// literal.
import { z } from "zod";

export const CSP_MAX_BODY_BYTES = 64 * 1024;

export interface CspViolationLog {
  event: "csp-violation";
  directive: string | null;
  effectiveDirective: string | null;
  statusCode: number | null;
  /** Blocked target reduced to scheme+host (never a full URL — see above). */
  blocked: string | null;
}

export type CspLog = (entry: CspViolationLog) => void;

// Either envelope is accepted; the report itself is an open object (the
// browser controls its fields — we never reject a report for extra fields).
const CspReportEnvelope = z.object({
  "csp-report": z.record(z.string(), z.unknown()).optional(),
  body: z.record(z.string(), z.unknown()).optional(),
});

/** `blocked-uri` (Chrome) / `blockedURL` (Report-To) and friends: both spellings. */
function field(report: Record<string, unknown>, kebab: string, camel: string): unknown {
  return report[kebab] ?? report[camel];
}

/** scheme+host reduction (module contract documented above). */
export function reduceToSchemeHost(target: string): string {
  try {
    const url = new URL(target);
    // Opaque schemes (data:, blob:, about:) have no host — scheme only.
    return url.host === "" ? url.protocol : `${url.protocol}//${url.host}`;
  } catch {
    const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(target);
    if (scheme) return scheme[0];
    // No scheme and no host (forged relative URIs, directive tokens): the
    // scheme+host-ONLY invariant still binds — truncate at the first query
    // or fragment boundary and cap the residual, so "/account?token=X"
    // can never log its token verbatim.
    const residual = target.split(/[?#]/, 1)[0];
    return residual.length > 128 ? residual.slice(0, 128) : residual;
  }
}

function violationEntry(report: Record<string, unknown>): CspViolationLog {
  const directive = field(report, "violated-directive", "violatedDirective");
  const effective = field(report, "effective-directive", "effectiveDirective");
  const status = field(report, "status-code", "statusCode");
  const blocked = field(report, "blocked-uri", "blockedURL");
  return {
    event: "csp-violation",
    directive: typeof directive === "string" ? directive : null,
    effectiveDirective: typeof effective === "string" ? effective : null,
    statusCode: typeof status === "number" && Number.isFinite(status) ? status : null,
    blocked: typeof blocked === "string" ? reduceToSchemeHost(blocked) : null,
  };
}

export async function cspReport(request: Request, log: CspLog): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }

  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > CSP_MAX_BODY_BYTES) return new Response(null, { status: 413 });

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > CSP_MAX_BODY_BYTES) return new Response(null, { status: 413 });

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return Response.json({ error: "csp_report_malformed_json" }, { status: 400 });
  }
  const envelope = CspReportEnvelope.safeParse(parsed);
  const report = envelope.success ? (envelope.data["csp-report"] ?? envelope.data.body) : undefined;
  if (!envelope.success || report === undefined) {
    return Response.json({ error: "csp_report_wrong_shape" }, { status: 400 });
  }

  log(violationEntry(report));
  return new Response(null, { status: 204 });
}
