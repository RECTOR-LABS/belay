// lib/api.ts — the §4 fetch layer (SPEC-FE §4): one function per §8 endpoint
// row, every response parsed at the boundary with the shared Plan 2 schemas
// (shared/schemas — never restated). Transport only: no state-machine logic —
// parsed data flows to the caller (lib/store.ts dispatch); failures are typed
// for the §7 render, never thrown. Retry is transport-only (§4 universal
// obligations): network errors and 5xx retry ≤ 3 times with exponential
// backoff; schema violations and 4xx never retry — they render per §7.
// Domain outcomes are HTTP-200 product data (§8.1), so a refusal arrives as
// a parsed union arm, not an error. The only request-shaped knowledge here
// is the §8 body field set (typed, server-gated); §8/§8.2 response schemas
// are always the shared ones.
import { z } from "zod";
import { AsOf, Schemas } from "../shared/schemas/api.ts";
import { ForkNetwork, OrderKind, Side } from "../shared/schemas/enums.ts";
import type {
  BuildTxResponse,
  DomainRefusal,
  HealthResponse,
  PositionsResponse,
  Receipt,
  RefusalsResponse,
  RescueReceipt,
  RopeResponse,
  StateResponse,
  VenueFindingResponse,
} from "../shared/schemas/api.ts";
import type { AccountResponse } from "../shared/schemas/api.ts";
import type { EventsEnvelope } from "../shared/schemas/events.ts";

/** Wire body for POST /api/orders/build (§8): the caller's typed intent; the
 * server is the validation gate — a malformed body is §8.1 class (i) 400 and
 * renders per §7 without retry. */
export interface OrderIntent {
  policy: string;
  agentKey?: string;
  owner?: string;
  order: {
    market: string;
    side: z.infer<typeof Side>;
    notionalUsd: number;
    kind: z.infer<typeof OrderKind>;
    limitPrice?: number;
  };
  issuedAt?: number;
  signature?: string;
}

/** Rope arm of POST /api/delegate/build and POST /api/policy setLimits (§8).
 * Request-side projection of the rope — `lostTodayUsd`/`baseline` are
 * response fields and are never sent up. */
export interface DelegateRope {
  maxLeverage: number;
  markets: string[];
  dailyLossLimitUsd: number;
  maxSlippageBp: number;
  autoCloseEnabled: boolean;
}

/** Wire body for POST /api/policy (§8): Owner-signed transition. */
export interface OwnerAction {
  action: "addAgent" | "revokeAgent" | "setLimits" | "setAutoClose" | "rearm";
  policy: string;
  owner: string;
  ownerSignature: string;
  issuedAt: number;
  agent?: string;
  limits?: DelegateRope;
  autoClose?: boolean;
}

/** Wire body for POST /api/rescue (§8): close ONLY — a top-up is never an
 * endpoint (§8.1(i)). */
export interface RescueInput {
  policy: string;
  kind: string;
  params: { market: string; maxSlippageBpOverride?: number };
  owner: string;
  ownerSignature: string;
  issuedAt: number;
}

/** Wire body for POST /api/kill (§8). */
export interface KillInput {
  policy: string;
  owner: string;
  ownerSignature: string;
  issuedAt: number;
}

/** Wire body for POST /api/orders/submit (§8.2 receipt needs policyPda + kind;
 * the FE knows both, so the body carries them alongside signedTxBase64). */
export interface SubmitInput {
  signedTxBase64: string;
  policyPda: string;
  kind: string;
}

/** §8 preamble envelope: every response carries as-of (body field or the
 * `x-as-of` header for array bodies) and fork-labelled data carries network. */
export type Network = z.infer<typeof ForkNetwork>;

export type ApiOk<T> = {
  ok: true;
  data: T;
  asOf: AsOf;
  network: Network | null;
};

/** Typed failure for the §7 render: `transport` (retries exhausted), `rejected`
 * (4xx — rendered, never retried), `schema` (boundary violation — rendered,
 * never retried), `in-flight` (row 7 single-flight double-submit block). */
export type ApiFailure = {
  ok: false;
  reason: "transport" | "rejected" | "schema" | "in-flight";
  status?: number;
  detail: string;
};

export type Fetched<T> = ApiOk<T> | ApiFailure;

export interface ApiDeps {
  fetch?: typeof fetch;
  /** Transport backoff wait (§4: retry with exponential backoff). Awaited
   * delay only — it schedules no state; injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Absolute origin for server-component callers. A server fetch cannot use
   * a relative URL, and /armed's initial §4 fetches are server-side (the
   * SPEC-FE §10 first-paint pin, pre-approved seam: lib/api.ts + route
   * bodies). Browser callers keep relative URLs — the app-wide `api` below
   * sets nothing, so Playwright's browser-context mocking stays exact. */
  baseUrl?: string;
}

// §4 default transport retry budget (most rows: "5xx ×3 backoff").
const MAX_RETRIES = 3;
const BACKOFF_BASE_MS = 500;

function detailOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** §8 preamble envelope extraction: array bodies (positions, refusals) carry
 * the envelope in the `x-as-of` response header; object bodies carry it
 * in-band. Nothing is invented when both are absent — the empty as-of is the
 * honest value. */
function envelope(raw: unknown, headers: Headers): { asOf: AsOf; network: Network | null } {
  const rawEnv: Record<string, unknown> =
    raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  let headerEnv: Record<string, unknown> = {};
  const headerValue = headers.get("x-as-of");
  if (headerValue) {
    try {
      const parsed: unknown = JSON.parse(headerValue);
      if (parsed !== null && typeof parsed === "object") headerEnv = parsed as Record<string, unknown>;
    } catch {
      // malformed header — treated as absent, never guessed around
    }
  }
  const fromBody = AsOf.safeParse(rawEnv.asOf);
  // the x-as-of header value IS the as-of envelope ({slot, at, network}) —
  // parse it directly; AsOf strips the network sibling
  const fromHeader = AsOf.safeParse(headerEnv);
  const asOf: AsOf = fromBody.success ? fromBody.data : fromHeader.success ? fromHeader.data : {};
  const network: Network | null =
    rawEnv.network === "mainnet-fork" || headerEnv.network === "mainnet-fork" ? "mainnet-fork" : null;
  return { asOf, network };
}

async function request<T>(
  deps: { fetch: typeof fetch; sleep: (ms: number) => Promise<void> },
  schema: z.ZodType<T>,
  url: string,
  init?: RequestInit,
  // per-row retry budget (§4 table): every row is ×3 except row 12
  // /api/health, pinned at ×2
  maxRetries: number = MAX_RETRIES,
): Promise<Fetched<T>> {
  let attempt = 0;
  for (;;) {
    let res: Response;
    try {
      res = await deps.fetch(url, init);
    } catch (err) {
      if (attempt < maxRetries) {
        attempt += 1;
        await deps.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
        continue;
      }
      return { ok: false, reason: "transport", detail: `network error after ${maxRetries} retries: ${detailOf(err)}` };
    }
    if (res.status >= 500) {
      if (attempt < maxRetries) {
        attempt += 1;
        await deps.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
        continue;
      }
      return { ok: false, reason: "transport", status: res.status, detail: `server error ${res.status} after ${maxRetries} retries` };
    }
    // 4xx is malformed input or an unknown route — a boundary fact, rendered
    // per §7; retrying it would only repeat the answer.
    if (res.status >= 400) {
      return { ok: false, reason: "rejected", status: res.status, detail: `request rejected: ${res.status}` };
    }
    let raw: unknown;
    try {
      raw = await res.json();
    } catch (err) {
      return { ok: false, reason: "schema", status: res.status, detail: `response body is not JSON: ${detailOf(err)}` };
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        reason: "schema",
        status: res.status,
        detail: `response violates the endpoint schema: ${parsed.error.issues[0]?.path.join(".") ?? "?"} ${parsed.error.issues[0]?.message ?? ""}`.trim(),
      };
    }
    return { ok: true, data: parsed.data, ...envelope(raw, res.headers) };
  }
}

// §4: the client never caches beyond the fetch in flight — every GET is
// pinned `no-store` against any ambient fetch-caching layer (shared const:
// ten call sites must stay in lockstep).
const GET_INIT: RequestInit = { cache: "no-store" };

function post(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export interface BelayApi {
  state(policy: string): Promise<Fetched<StateResponse>>;
  positions(policy: string): Promise<Fetched<PositionsResponse>>;
  rope(policy: string): Promise<Fetched<RopeResponse>>;
  events(policy: string, cursor?: string | null, limit?: number): Promise<Fetched<EventsEnvelope>>;
  refusals(policy: string): Promise<Fetched<RefusalsResponse>>;
  orderBuild(intent: OrderIntent): Promise<Fetched<BuildTxResponse | DomainRefusal>>;
  orderSubmit(input: SubmitInput): Promise<Fetched<Receipt>>;
  policy(input: OwnerAction): Promise<Fetched<Receipt>>;
  rescue(input: RescueInput): Promise<Fetched<RescueReceipt>>;
  kill(input: KillInput): Promise<Fetched<Receipt>>;
  health(): Promise<Fetched<HealthResponse>>;
  venueFinding(): Promise<Fetched<VenueFindingResponse>>;
  delegateBuild(mode: "delegate" | "revoke", rope: DelegateRope | undefined, owner: string): Promise<Fetched<BuildTxResponse | DomainRefusal>>;
  account(authority: string): Promise<Fetched<AccountResponse>>;
  accountBuild(owner: string): Promise<Fetched<BuildTxResponse | DomainRefusal>>;
}

export function createApi(deps: ApiDeps = {}): BelayApi {
  const d = {
    fetch: deps.fetch ?? fetch.bind(globalThis),
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
  };
  const base = deps.baseUrl?.replace(/\/+$/, "") ?? "";
  const url = (path: string) => `${base}${path}`;
  // Row 7: submit is single-flight, double-submit blocked — the second call
  // returns a typed failure without touching the wire.
  let submitInFlight: Promise<Fetched<Receipt>> | null = null;

  return {
    state: (policy) => request(d, Schemas.state, url(`/api/state?policy=${encodeURIComponent(policy)}`), GET_INIT),
    positions: (policy) => request(d, Schemas.positions, url(`/api/positions?policy=${encodeURIComponent(policy)}`), GET_INIT),
    rope: (policy) => request(d, Schemas.rope, url(`/api/rope?policy=${encodeURIComponent(policy)}`), GET_INIT),
    events: (policy, cursor, limit) =>
      request(
        d,
        Schemas.events,
        url(
          `/api/events?policy=${encodeURIComponent(policy)}` +
            (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "") +
            (limit !== undefined ? `&limit=${limit}` : ""),
        ),
        GET_INIT,
      ),
    refusals: (policy) => request(d, Schemas.refusals, url(`/api/refusals?policy=${encodeURIComponent(policy)}`), GET_INIT),
    orderBuild: (intent) => request(d, Schemas.ordersBuild, url("/api/orders/build"), post(intent)),
    orderSubmit: (input) => {
      if (submitInFlight) {
        return Promise.resolve({
          ok: false,
          reason: "in-flight",
          detail: "a submit is already in flight — double-submit blocked (§4 row 7)",
        } satisfies ApiFailure);
      }
      submitInFlight = request(d, Schemas.ordersSubmit, url("/api/orders/submit"), post(input)).finally(() => {
        submitInFlight = null;
      });
      return submitInFlight;
    },
    policy: (input) => request(d, Schemas.policy, url("/api/policy"), post(input)),
    rescue: (input) => request(d, Schemas.rescue, url("/api/rescue"), post(input)),
    kill: (input) => request(d, Schemas.kill, url("/api/kill"), post(input)),
    // §4 row 12: health is "5xx ×2" — the only row off the ×3 default
    health: () => request(d, Schemas.health, url("/api/health"), GET_INIT, 2),
    venueFinding: () => request(d, Schemas.venueFinding, url("/api/venue-finding"), GET_INIT),
    delegateBuild: (mode, rope, owner) =>
      request(d, Schemas.delegateBuild, url("/api/delegate/build"), post(rope ? { mode, owner, rope } : { mode, owner })),
    account: (authority) => request(d, Schemas.account, url(`/api/account?authority=${encodeURIComponent(authority)}`), GET_INIT),
    accountBuild: (owner) => request(d, Schemas.accountBuild, url("/api/account/build"), post({ owner })),
  };
}

/** The app-wide instance (§4 produces `api.<row>()` for the screens). */
export const api: BelayApi = createApi();
