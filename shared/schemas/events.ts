// shared/schemas/events.ts — ledger event envelope for GET /api/events
// (SPEC-BE §8): `{events[], nextCursor}` — ledger events incl. refusals,
// typed. Event fields mirror the §4 `event` entity; identity is
// (signature, ix_index) (Layer 1) with digest_sha256 change detection
// (Layer 2).
import { z } from "zod";
import { LedgerKind } from "./enums.ts";

export const LedgerEvent = z.object({
  // (signature, ix_index), unique per §4.
  eventId: z.string(),
  slot: z.number().int(),
  // §4: kind is an enum — closed by Task 5 to the program-emitted event
  // names (LedgerKind, IDL order per ruling A11).
  kind: LedgerKind,
  payload: z.unknown(),
  digestSha256: z.string(),
  receivedAt: z.string(),
});

export const EventsEnvelope = z.object({
  events: z.array(LedgerEvent),
  nextCursor: z.string().nullable(),
});

export type LedgerEvent = z.infer<typeof LedgerEvent>;
export type EventsEnvelope = z.infer<typeof EventsEnvelope>;
