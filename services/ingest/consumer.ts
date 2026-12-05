// services/ingest/consumer.ts — the queue consumer wrapper (SPEC-BE §3
// stages 2–3): at-least-once deliveries (Vercel Queues idempotency key =
// event_id) are routed through the ingest pipeline; ALL dedupe is on
// insert (A-3) — the consumer holds no in-process dedupe state (Global
// Constraints: nothing durable in function memory). `handle` resolves only
// after the DB commit + stream fan-out, so the ack-after-commit contract
// (§1 Daemon row / §9) holds: a redelivered message re-runs the pipeline
// and no-ops.
import type { IngestResult } from "./pipeline.ts";
import type { VenueUpdate } from "../venue/types.ts";

export interface ConsumerDeps {
  ingest: {
    process(update: VenueUpdate, policyPda: string): Promise<IngestResult>;
  };
  policyPda: string;
}

export interface QueueConsumer {
  /** Process one delivery; resolves after commit — safe to ack (§9). */
  handle(delivery: VenueUpdate): Promise<IngestResult>;
}

export function createConsumer(deps: ConsumerDeps): QueueConsumer {
  return {
    handle(delivery: VenueUpdate) {
      return deps.ingest.process(delivery, deps.policyPda);
    },
  };
}
