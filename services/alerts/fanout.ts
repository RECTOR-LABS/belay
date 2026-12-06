// services/alerts/fanout.ts — Discord + Telegram fan-out behind injected
// sinks with delivery receipts (SPEC-BE §9 delivery semantics: dedupe on
// insert, sinks retry on 429 with backoff, message stays `pending` until
// acked; §11 alert format: subject "belay — {plain words}", body the
// matching row line, deep link to the event's /activity page). No live
// sinks anywhere in the backend tests — the sink is the injected seam.
// Retry scheduling is the RetryStore seam (Redis in production — state
// only in Neon + Redis, §9; memory store for tests). Sink tokens reach
// the sinks only as env NAMES through env(); the daemon wires the sinks.
import { simClock, type Clock } from "../../daemon/clock.ts";
import { createDelivery, deliveryKey, type DeliveryDb } from "../../db/repos/delivery.ts";
import type { Db } from "../../db/repos/ledger.ts";
import { evaluateAlerts, type AlertDraft, type AlertsInput } from "./rules.ts";

const DEFAULT_NETWORK = "mainnet-fork";

/** §11/Plan-2 pinned deep-link shape: /activity route keyed by the event. */
export function deepLink(eventId: string): string {
  const id = encodeURIComponent(eventId);
  return `/activity/${id}?event=${id}`;
}

export interface SinkMessage {
  subject: string;
  body: string;
  deepLink: string;
}

/** subject + body + deep link, one block per §11 alert format. */
export function renderMessage(message: SinkMessage): string {
  return `${message.subject}\n${message.body}\n${message.deepLink}`;
}

export type SinkResult =
  | { ok: true; messageId: string | null }
  | { ok: false; status: number; retryAfterMs: number | null; error: string };

export interface AlertSink {
  send(message: SinkMessage): Promise<SinkResult>;
}

/** POST transport seam — fetch in production, mocks in tests. */
export type Transport = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string },
) => Promise<{ status: number; retryAfterMs: number | null; json: unknown }>;

function secondsToMs(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : null;
}

export const fetchTransport: Transport = async (url, init) => {
  const res = await fetch(url, { ...init });
  const header = res.headers.get("retry-after");
  const retryAfterMs = header === null ? null : secondsToMs(header);
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    // 204/empty bodies are normal (Discord webhook execute) — not an error.
  }
  return { status: res.status, retryAfterMs, json };
};

function resultFromStatus(
  sink: string,
  res: { status: number; retryAfterMs: number | null; json: unknown },
  retryAfterFromBody: number | null,
  messageId: string | null,
): SinkResult {
  if (res.status >= 200 && res.status < 300) return { ok: true, messageId };
  if (res.status === 429) {
    return {
      ok: false,
      status: 429,
      retryAfterMs: retryAfterFromBody ?? res.retryAfterMs,
      error: `${sink} rate limited`,
    };
  }
  return { ok: false, status: res.status, retryAfterMs: null, error: `${sink} HTTP ${res.status}` };
}

/** Discord webhook sink. No message id exists for webhook executes (204). */
export function createDiscordSink(opts: { webhookUrl: string; transport?: Transport }): AlertSink {
  const transport = opts.transport ?? fetchTransport;
  return {
    async send(message) {
      const res = await transport(opts.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: renderMessage(message) }),
      });
      const id = (res.json as { id?: unknown } | null)?.id;
      return resultFromStatus(
        "discord",
        res,
        secondsToMs((res.json as { retry_after?: unknown } | null)?.retry_after),
        typeof id === "string" ? id : null,
      );
    },
  };
}

/** Telegram Bot API sendMessage sink (message_id from the response). */
export function createTelegramSink(opts: {
  token: string;
  chatId: string;
  transport?: Transport;
  apiUrl?: string;
}): AlertSink {
  const transport = opts.transport ?? fetchTransport;
  const url = `${opts.apiUrl ?? "https://api.telegram.org"}/bot${opts.token}/sendMessage`;
  return {
    async send(message) {
      const res = await transport(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: opts.chatId, text: renderMessage(message) }),
      });
      const body = res.json as { ok?: unknown; result?: { message_id?: unknown } } | null;
      const id = body?.result?.message_id;
      return resultFromStatus(
        "telegram",
        res,
        secondsToMs((body as { parameters?: { retry_after?: unknown } } | null)?.parameters?.retry_after),
        typeof id === "number" || typeof id === "string" ? String(id) : null,
      );
    },
  };
}

/** Next retry time + attempt count for one pending row (§9 backoff). */
export interface RetryState {
  atMs: number;
  attempts: number;
}

export interface RetryStore {
  get(key: string): Promise<RetryState | null>;
  set(key: string, state: RetryState): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Test seam. Production wires a Redis store (§9 state-only rule). */
export function memoryRetryStore(): RetryStore {
  const map = new Map<string, RetryState>();
  return {
    async get(key) {
      return map.get(key) ?? null;
    },
    async set(key, state) {
      map.set(key, state);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

// 429 without Retry-After: exponential backoff, capped (§9 no retry storms).
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

export type AlertChannel = "discord" | "telegram";

export interface AlertSinkBinding {
  channel: AlertChannel;
  sink: AlertSink;
}

export interface FanoutDeps {
  db: DeliveryDb | Db;
  clock?: Clock;
  sinks: AlertSinkBinding[];
  /**
   * Required — the daemon wires a Redis-backed store (§9 state-only rule:
   * backoff state never lives in disposable function memory; a restart
   * must not re-fire early). Tests pass memoryRetryStore() explicitly.
   */
  retryStore: RetryStore;
}

export type FanoutInput = AlertsInput & { network?: string };

/**
 * The fan-out loop: evaluate the five rules over the batch, claim one
 * delivery receipt per (channel, rule, event_id), send fresh claims
 * immediately, and retry every due `pending` receipt (429 backoff, §9).
 * Rows pending from events outside this batch's window keep waiting for
 * a tick that re-covers them — at-least-once, never lost.
 */
export function createFanout(deps: FanoutDeps) {
  const delivery = createDelivery(deps.db);
  const clock = deps.clock ?? simClock();
  const retry = deps.retryStore;

  async function attempt(
    key: string,
    draft: AlertDraft,
    binding: AlertSinkBinding,
    network: string,
  ): Promise<void> {
    let result: SinkResult;
    try {
      result = await binding.sink.send({
        subject: draft.subject,
        body: draft.body,
        deepLink: deepLink(draft.eventId),
      });
    } catch (err) {
      result = { ok: false, status: 0, retryAfterMs: null, error: String(err) };
    }
    if (result.ok) {
      // The ack: message id + sent_at land on the receipt (§4), and the
      // row leaves pending — exactly-once EFFECT via the dedupe key (§9).
      // Both UPDATEs filter on the ROW's network (§9 fork-RPC targeting):
      // a non-default run must ack its own rows, never the default's.
      await delivery.markSent(key, result.messageId ?? key, network);
      await retry.delete(key);
      return;
    }
    if (result.status >= 400 && result.status < 500 && result.status !== 429) {
      // 4xx ≠ 429 is fatal, not retried (§9 RPC-provider discipline).
      await delivery.markFailed(key, network);
      await retry.delete(key);
      return;
    }
    // 429 (Retry-After honored verbatim) and transient failures (5xx,
    // transport throw) stay pending; the next due tick retries (§9).
    const current = await retry.get(key);
    const attempts = (current?.attempts ?? 0) + 1;
    const delayMs =
      result.status === 429 && result.retryAfterMs !== null
        ? result.retryAfterMs
        : Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_MAX_MS);
    await retry.set(key, { atMs: clock.now() + delayMs, attempts });
  }

  return {
    async run(input: FanoutInput): Promise<void> {
      const network = input.network ?? DEFAULT_NETWORK;
      const drafts = evaluateAlerts(input);

      const pending = new Set<string>(); // claimed+attempted within this run
      for (const draft of drafts) {
        for (const binding of deps.sinks) {
          const key = deliveryKey(network, binding.channel, draft.rule, draft.eventId);
          const { inserted } = await delivery.claim({
            channel: binding.channel,
            rule: draft.rule,
            eventId: draft.eventId,
            slot: draft.slot,
            network,
          });
          if (inserted) {
            pending.add(key);
            await attempt(key, draft, binding, network);
          }
        }
      }

      // Retry pass: due pending receipts whose draft this batch re-derives.
      // Keys mirror claim's network-scoped composition — a fork row must
      // never be matched (or fed) by a mainnet run, and vice versa.
      const now = clock.now();
      const byKey = new Map<string, { draft: AlertDraft; binding: AlertSinkBinding }>();
      for (const draft of drafts) {
        for (const binding of deps.sinks) {
          byKey.set(deliveryKey(network, binding.channel, draft.rule, draft.eventId), { draft, binding });
        }
      }
      for (const row of await delivery.pendingDue(network)) {
        if (pending.has(row.dedupeKey)) continue; // this run already drove it
        const state = await retry.get(row.dedupeKey);
        if (state !== null && state.atMs > now) continue;
        const hit = byKey.get(row.dedupeKey);
        if (!hit) continue; // aged out of the window — a later tick re-covers
        await attempt(row.dedupeKey, hit.draft, hit.binding, network);
      }
    },
  };
}
