// shared/schemas/health.ts — Zod schema for GET /api/health (SPEC-BE §8):
// every §8 response body validates against a shared Zod schema exported from
// a shared package that SPEC-FE parses at the network boundary.
import { z } from "zod";

// Values are stubbed "unknown" until Task 9 wires the real probes; the SHAPE
// is the contract (task brief). freshness enum per SPEC-BE §4 closed enums.
export const HealthResponse = z.object({
  ledgerLag: z.string(),
  daemonHeartbeat: z.string(),
  cursorLag: z.string(),
  freshness: z.enum(["live", "delayed", "stale", "disagrees", "unknown"]),
});

export type HealthResponse = z.infer<typeof HealthResponse>;
