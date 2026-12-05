// shared/schemas/api.ts — one Zod schema per SPEC-BE §8 endpoint response,
// plus the §8.2 receipt with its fixed field set. Every later Plan 2
// endpoint task parses responses with these at the network boundary; field
// names and enum values are the §8 contract verbatim. Domain outcomes are
// HTTP-200 `outcome: refused|pending|unknown` bodies (§8.1) — only malformed
// input is 4xx.
import { z } from "zod";
import {
  Agreement,
  DelegateState,
  DomainOutcome,
  ForkNetwork,
  Freshness,
  MarginHealth,
  OrderKind,
  Outcome,
  RefusalReason,
  RiskClass,
  Side,
  TripState,
} from "./enums.ts";
import { EventsEnvelope } from "./events.ts";

// Every number carries asOf (§8 preamble).
export const AsOf = z.object({
  slot: z.number().int().optional(),
  at: z.string().optional(),
});

export const PreflightCheck = z.object({
  check: z.string(),
  passed: z.boolean(),
  detail: z.string(),
});

// §8.2 receipt — fixed field set; every field always present, optionals
// null, never absent.
export const Receipt = z.object({
  signature: z.string(),
  policyPda: z.string(),
  kind: z.string(),
  outcome: Outcome,
  refusalReason: RefusalReason.nullable(),
  slot: z.number().int(),
  landedSlot: z.number().int().nullable(),
  asOf: AsOf,
  network: ForkNetwork,
  checks: z.array(PreflightCheck),
});

// Domain-outcome body (§8.1 terminal gate failure): typed refusal_reason
// from §6, in-body, HTTP 200.
export const DomainRefusal = z.object({
  outcome: z.literal("refused"),
  refusalReason: RefusalReason,
  details: z.unknown().nullable().optional(),
});

// GET /api/state → {policy, rope, tripState, freshness, ownerStatusLine}
export const StateResponse = z.object({
  policy: z.object({ delegate_state: DelegateState, trip_state: TripState }).loose(),
  rope: z.record(z.string(), z.unknown()),
  tripState: TripState,
  freshness: Freshness,
  ownerStatusLine: z.string(),
});

// GET /api/positions → [{market, side, size, entry, collateral,
// liqPriceVenue, liqPriceModelled, agreement, marginHealth,
// ttl: {seconds, assumptions}, asOf}]
export const PositionItem = z.object({
  market: z.string(),
  side: Side,
  size: z.number(),
  entry: z.number(),
  collateral: z.number(),
  liqPriceVenue: z.number(),
  liqPriceModelled: z.number(),
  agreement: Agreement,
  marginHealth: MarginHealth,
  ttl: z.object({ seconds: z.number().int(), assumptions: z.string() }),
  asOf: AsOf,
});
export const PositionsResponse = z.array(PositionItem);

// GET /api/rope → {maxLeverage, markets, dailyLossLimitUsd, autoCloseEnabled,
// maxSlippageBp, lostTodayUsd, baseline: {equityUsd, takenAt, ageMinutes,
// fresh}}
export const RopeResponse = z.object({
  maxLeverage: z.number().int(),
  markets: z.array(z.string()),
  dailyLossLimitUsd: z.number(),
  autoCloseEnabled: z.boolean(),
  maxSlippageBp: z.number().int(),
  lostTodayUsd: z.number(),
  baseline: z.object({
    equityUsd: z.number(),
    takenAt: z.string(),
    ageMinutes: z.number(),
    fresh: z.boolean(),
  }),
});

// GET /api/events → {events[], nextCursor}
export const EventsResponse = EventsEnvelope;

// GET /api/refusals → [{reason, details, slot, agentKey, at}]
export const RefusalItem = z.object({
  reason: RefusalReason,
  details: z.unknown(),
  slot: z.number().int(),
  agentKey: z.string(),
  at: z.string(),
});
export const RefusalsResponse = z.array(RefusalItem);

// Build responses (§8: orders/build, delegate/build, account/build):
// {transactionBase64, preflightChecks[], signers[]} with refusal-class
// outcomes in-body (§8.1).
export const BuildTxResponse = z.object({
  transactionBase64: z.string(),
  preflightChecks: z.array(PreflightCheck),
  signers: z.array(z.string()),
});
export const OrdersBuildResponse = z.union([BuildTxResponse, DomainRefusal]);
export const DelegateBuildResponse = z.union([BuildTxResponse, DomainRefusal]);
export const AccountBuildResponse = z.union([BuildTxResponse, DomainRefusal]);

// GET /api/account → trader-account state by authority, or NoTraderAccount
// in-body. §8 pins no field list for the venue trader state, so the state
// arm is open (documented in the task report).
export const AccountResponse = z.union([
  DomainRefusal,
  z.object({}).loose(),
]);

// POST /api/rescue → rescue receipt {signature, slot, landedSlot, postState}
export const RescueReceipt = z.object({
  signature: z.string(),
  slot: z.number().int(),
  landedSlot: z.number().int(),
  postState: TripState,
});

// §13 G-7 finding fields (verbatim): `{oracleAgeSlots,
// venueAcceptedRiskIncrease: true|false|unknown, venueAcceptedReduceOnly,
// signature, slot, measuredAt}` — an acceptance arm may be genuinely
// unresolvable on the fork, hence `unknown` (never a guessed boolean).
export const VenueAccepted = z.union([z.boolean(), z.literal("unknown")]);

export const VenueFinding = z.object({
  oracleAgeSlots: z.number().int().nonnegative(),
  venueAcceptedRiskIncrease: VenueAccepted,
  venueAcceptedReduceOnly: VenueAccepted,
  signature: z.string().min(1),
  slot: z.number().int().nonnegative(),
  measuredAt: z.string().refine((v) => !Number.isNaN(Date.parse(v)), {
    message: "measuredAt must be an ISO-8601 timestamp",
  }),
});

// GET /api/venue-finding → the recorded G-7 venue finding, `null` until
// measured (honesty rule).
export const VenueFindingResponse = z.union([VenueFinding, z.null()]);

// POST /api/venue-finding — SERVER-ONLY ingest ack (the gate session, not a
// §8 frontend endpoint; the frontend never calls an endpoint §8 does not
// define). Response carries asOf + network per the §8 preamble.
export const VenueFindingIngestAck = z.object({
  stored: z.literal(true),
  finding: VenueFinding,
  asOf: AsOf,
  network: ForkNetwork,
});

// GET /api/health → {ledgerLag, daemonHeartbeat, cursorLag, freshness}
export const HealthResponse = z.object({
  ledgerLag: z.string(),
  daemonHeartbeat: z.string(),
  cursorLag: z.string(),
  freshness: Freshness,
});

// Aggregated surface: `Schemas.<endpoint>` for every §8 response body.
export const Schemas = {
  state: StateResponse,
  positions: PositionsResponse,
  rope: RopeResponse,
  events: EventsResponse,
  refusals: RefusalsResponse,
  ordersBuild: OrdersBuildResponse,
  ordersSubmit: Receipt,
  delegateBuild: DelegateBuildResponse,
  account: AccountResponse,
  accountBuild: AccountBuildResponse,
  policy: Receipt,
  rescue: RescueReceipt,
  kill: Receipt,
  venueFinding: VenueFindingResponse,
  venueFindingIngest: VenueFindingIngestAck,
  health: HealthResponse,
  receipt: Receipt,
  asOf: AsOf,
  preflightCheck: PreflightCheck,
  domainRefusal: DomainRefusal,
  riskClass: RiskClass,
  orderKind: OrderKind,
  domainOutcome: DomainOutcome,
} as const;

export type AsOf = z.infer<typeof AsOf>;
export type VenueFinding = z.infer<typeof VenueFinding>;
export type VenueFindingResponse = z.infer<typeof VenueFindingResponse>;
export type VenueFindingIngestAck = z.infer<typeof VenueFindingIngestAck>;
export type PreflightCheck = z.infer<typeof PreflightCheck>;
export type Receipt = z.infer<typeof Receipt>;
export type DomainRefusal = z.infer<typeof DomainRefusal>;
export type StateResponse = z.infer<typeof StateResponse>;
export type PositionItem = z.infer<typeof PositionItem>;
export type PositionsResponse = z.infer<typeof PositionsResponse>;
export type RopeResponse = z.infer<typeof RopeResponse>;
export type RefusalItem = z.infer<typeof RefusalItem>;
export type RefusalsResponse = z.infer<typeof RefusalsResponse>;
export type BuildTxResponse = z.infer<typeof BuildTxResponse>;
export type OrdersBuildResponse = z.infer<typeof OrdersBuildResponse>;
export type DelegateBuildResponse = z.infer<typeof DelegateBuildResponse>;
export type AccountBuildResponse = z.infer<typeof AccountBuildResponse>;
export type AccountResponse = z.infer<typeof AccountResponse>;
export type RescueReceipt = z.infer<typeof RescueReceipt>;
export type HealthResponse = z.infer<typeof HealthResponse>;
