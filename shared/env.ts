// shared/env.ts — provider contract config (SPEC-BE §1). Fails fast on a
// missing required var NAME: constructing the config without one throws,
// naming the var. Values may legitimately be absent only via this throw —
// there is no default URL or key anywhere in the repo (house convention).
//
// Deterministic-test pattern: env() accepts an explicit env source record
// (default process.env), so a test can pass a copy of the environment minus
// the var under test and trigger the throw in a clean env.
import { z } from "zod";

const EnvSchema = z.object({
  // Neon Postgres — system of record (§1 provider table).
  DATABASE_URL: z.string().min(1),
  // Upstash Redis — cache, dedupe locks, streams (§1 provider table).
  UPSTASH_REDIS_REST_URL: z.string().url(),
  UPSTASH_REDIS_REST_TOKEN: z.string().min(1),
  // Fork-RPC targeting: one endpoint for FE venue reads, Daemon subscriber,
  // trip-close keeper (SPEC-BE §9). Mainnet Helius URL is NOT stored here —
  // FORK_MAINNET_RPC_URL (infra fork preflight) covers that surface.
  SOLANA_RPC_ENDPOINT: z.string().url(),
  // Alert fan-out sink credentials (Task 11, §9 delivery semantics):
  // NAMES only here — values live in the per-repo .env (gitignored, §1
  // Secrets). Optional: a deployment may ship without fan-out wired.
  DISCORD_WEBHOOK_URL: z.string().url().optional(),
  TELEGRAM_BOT_TOKEN: z.string().min(1).optional(),
  TELEGRAM_CHAT_ID: z.string().min(1).optional(),
});

export type Env = z.infer<typeof EnvSchema>;

export function env(
  source: Record<string, string | undefined> = process.env,
): Env {
  const result = EnvSchema.safeParse({
    DATABASE_URL: source.DATABASE_URL,
    UPSTASH_REDIS_REST_URL: source.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: source.UPSTASH_REDIS_REST_TOKEN,
    SOLANA_RPC_ENDPOINT: source.SOLANA_RPC_ENDPOINT,
    DISCORD_WEBHOOK_URL: source.DISCORD_WEBHOOK_URL,
    TELEGRAM_BOT_TOKEN: source.TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHAT_ID: source.TELEGRAM_CHAT_ID,
  });
  if (!result.success) {
    const missing = result.error.issues
      .map((issue) => String(issue.path[0]))
      .filter((name) => !source[name]);
    throw new Error(
      `Missing required environment variable(s): ${missing.join(", ")}`,
    );
  }
  return result.data;
}

// Build-safe construction: Next's build imports every route module to
// collect page data, so module scope must never resolve env. lazy() defers
// an env-derived construction to the first call — which fails closed there
// with the same actionable missing-var error — and caches the value only
// after that first success (per-lambda reuse); a failed construction leaves
// the cache empty, so the next request retries.
export function lazy<T>(make: () => T): () => T {
  let cell: { value: T } | undefined;
  return () => {
    cell ??= { value: make() };
    return cell.value;
  };
}
