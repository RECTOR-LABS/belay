// tests/be/12-csp-report.test.ts — deploy-hardening sink POST /api/csp-report
// (RECTOR approval 2026-12-06): the FE production CSP sends violations to
// report-uri /api/csp-report; this pins the fail-safe contract — browsers
// fire-and-forget, so a sink that errors or reflects just breeds noise.
// Contract under test (SPEC-BE §8 row, deploy-hardening 2026-12-06):
//   non-POST → 405 · body > 64 KiB → 413 · malformed JSON / wrong shape → 400
//   · everything else → 204 No Content + one structured log line whose
//   blocked target is reduced to scheme+host (query strings carry tokens).
// Logging runs through the injected sink seam (the same deps-injection
// convention as every other service); nothing hits the network, nothing
// persists — the sink's only output IS the log entry.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CSP_MAX_BODY_BYTES,
  cspReport,
  reduceToSchemeHost,
  type CspViolationLog,
} from "../../services/csp-report.ts";

function captureSink(): { entries: CspViolationLog[]; log: (entry: CspViolationLog) => void } {
  const entries: CspViolationLog[] = [];
  return { entries, log: (entry) => entries.push(entry) };
}

function post(body: string, headers: Record<string, string> = {}): Request {
  return new Request("https://belay.example/api/csp-report", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

/** Narrows a parsed error body to its `error` code (the 07 detailOf pattern). */
async function errorOf(res: Response): Promise<unknown> {
  const body: unknown = await res.json();
  if (typeof body === "object" && body !== null && "error" in body) return body.error;
  return undefined;
}

test("csp_report_valid_json_accepts_204 — standard csp-report shape logs the reduced target", async () => {
  const sink = captureSink();
  const res = await cspReport(
    post(
      JSON.stringify({
        "csp-report": {
          "document-uri": "https://belay.example/connect",
          "violated-directive": "script-src-elem",
          "effective-directive": "script-src-elem",
          "status-code": 200,
          "blocked-uri": "https://evil.example/tracker.js?token=secret-token",
          "disposition": "enforce",
        },
      }),
    ),
    sink.log,
  );
  assert.equal(res.status, 204, "a valid report is accepted, never an error");
  assert.equal(await res.text(), "", "204 carries an empty body");
  assert.equal(sink.entries.length, 1, "exactly one structured log line per violation");
  const entry = sink.entries[0];
  assert.equal(entry.event, "csp-violation");
  assert.equal(entry.directive, "script-src-elem");
  assert.equal(entry.effectiveDirective, "script-src-elem");
  assert.equal(entry.statusCode, 200);
  // The token-carrying URL must NEVER reach the log: scheme+host only.
  assert.equal(entry.blocked, "https://evil.example");
  assert.ok(!JSON.stringify(entry).includes("secret-token"), "no query string in the log");
});

test("csp_report_report_to_body_shape — camelCase Report-To body accepted and logged", async () => {
  const sink = captureSink();
  const res = await cspReport(
    post(
      JSON.stringify({
        body: {
          documentURL: "https://belay.example/connect",
          violatedDirective: "connect-src",
          effectiveDirective: "connect-src",
          statusCode: 0,
          blockedURL: "wss://ws.evil.example:8443/feed#frag",
        },
      }),
    ),
    sink.log,
  );
  assert.equal(res.status, 204, "Report-To {body} shape is the same sink");
  const entry = sink.entries[0];
  assert.equal(entry.directive, "connect-src");
  assert.equal(entry.effectiveDirective, "connect-src");
  assert.equal(entry.statusCode, 0);
  assert.equal(entry.blocked, "wss://ws.evil.example:8443", "fragment dropped with the path");
});

test("csp_report_legacy_content_type — application/csp-report accepted (type never policed)", async () => {
  const sink = captureSink();
  const res = await cspReport(
    post(
      JSON.stringify({
        "csp-report": { "violated-directive": "default-src", "effective-directive": "default-src", "status-code": 200, "blocked-uri": "inline" },
      }),
      { "content-type": "application/csp-report" },
    ),
    sink.log,
  );
  assert.equal(res.status, 204, "browsers vary the media type; parsing is type-agnostic");
  assert.equal(sink.entries[0].blocked, "inline", "scheme-less venue tokens stay literal (nothing to reduce)");
});

test("csp_report_oversized_body_413 — past the 64 KiB cap the body is rejected unread-in-spirit", async () => {
  const sink = captureSink();
  const big = JSON.stringify({
    "csp-report": { "violated-directive": "default-src", "blocked-uri": "https://evil.example/?x=" + "A".repeat(CSP_MAX_BODY_BYTES) },
  });
  assert.ok(big.length > CSP_MAX_BODY_BYTES, "fixture clears the cap");
  const res = await cspReport(post(big), sink.log);
  assert.equal(res.status, 413);
  assert.equal(await res.text(), "", "413 carries an empty body");
  assert.equal(sink.entries.length, 0, "a rejected body is never logged");
});

test("csp_report_malformed_json_400 — undecodable body is a typed 400, never a 500, never logged", async () => {
  const sink = captureSink();
  const res = await cspReport(post("{not json"), sink.log);
  assert.equal(res.status, 400);
  assert.equal(await errorOf(res), "csp_report_malformed_json");
  assert.equal(sink.entries.length, 0);
});

test("csp_report_wrong_shape_400 — JSON without a report object is a typed 400", async () => {
  const sink = captureSink();
  const wrong = await cspReport(post(JSON.stringify({ hello: "world" })), sink.log);
  assert.equal(wrong.status, 400);
  assert.equal(await errorOf(wrong), "csp_report_wrong_shape");

  const wrongInner = await cspReport(post(JSON.stringify({ "csp-report": "just-a-string" })), sink.log);
  assert.equal(wrongInner.status, 400, "the report slot must hold an object");
  assert.equal(await errorOf(wrongInner), "csp_report_wrong_shape");

  const array = await cspReport(post(JSON.stringify([1, 2, 3])), sink.log);
  assert.equal(array.status, 400, "a top-level array is not a report envelope");
  assert.equal(sink.entries.length, 0, "no shape-failing body is ever logged");
});

test("csp_report_non_post_405 — wrong method is 405 with Allow: POST, empty body", async () => {
  const sink = captureSink();
  const res = await cspReport(
    new Request("https://belay.example/api/csp-report", { method: "GET" }),
    sink.log,
  );
  assert.equal(res.status, 405);
  assert.equal(await res.text(), "");
  assert.equal(res.headers.get("allow"), "POST");
  assert.equal(sink.entries.length, 0);
});

test("reduce_to_scheme_host — the reduction helper pins every blocked-target class", () => {
  assert.equal(reduceToSchemeHost("https://cdn.evil.example/a.js?q=token"), "https://cdn.evil.example");
  assert.equal(reduceToSchemeHost("http://evil.example:8080/x#fragment"), "http://evil.example:8080");
  assert.equal(reduceToSchemeHost("wss://ws.evil.example/feed"), "wss://ws.evil.example");
  assert.equal(reduceToSchemeHost("data:text/html;base64,PHNjcmlwdD4="), "data:", "opaque schemes keep the scheme only");
  assert.equal(reduceToSchemeHost("inline"), "inline", "directive-style tokens carry nothing to strip");
  assert.equal(reduceToSchemeHost("eval"), "eval");
  // A FORGED relative URI with a query has no scheme and no host — the
  // fallback must still never carry the query (tokens live there).
  assert.equal(reduceToSchemeHost("/account?token=secret-token"), "/account");
  assert.equal(reduceToSchemeHost("/redirect#frag=leak"), "/redirect", "fragment boundary truncates too");
  // Residual cap: a long scheme-less target cannot bloat the log line.
  const long = "a".repeat(200);
  assert.equal(reduceToSchemeHost(long).length, 128, "scheme-less residuals cap at 128 chars");
});

test("csp_report_forged_relative_blocked_uri — a token-carrying relative target logs stripped, never verbatim", async () => {
  const sink = captureSink();
  const res = await cspReport(
    post(
      JSON.stringify({
        "csp-report": {
          "violated-directive": "script-src-elem",
          "effective-directive": "script-src-elem",
          "status-code": 200,
          "blocked-uri": "/account?token=secret-token",
        },
      }),
    ),
    sink.log,
  );
  assert.equal(res.status, 204, "a forged relative blocked-uri is still accepted (fail-safe sink)");
  assert.equal(sink.entries.length, 1);
  assert.equal(sink.entries[0].blocked, "/account", "the fallback strips at the query boundary");
  assert.ok(!JSON.stringify(sink.entries).includes("secret-token"), "the token never reaches the serialized log entry");
});
