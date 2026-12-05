// shared/schemas/enums.ts — closed enums, verbatim from SPEC-BE §4 and the
// §6 typed-outcome list. Ruling A11: these unions are append-only and their
// order must match the §4/§6 lists exactly — never reorder, never extend with
// synonyms or invented values.
import { z } from "zod";

// §4 closed enums
export const DelegateState = z.enum(["wallet_authority", "policy_pda"]);
export const TripState = z.enum(["armed", "reduce_only", "killed"]);
export const RiskClass = z.enum([
  "risk_increasing",
  "reduce_only",
  "cancel",
  "policy_transition",
]);
export const Outcome = z.enum(["filled", "refused", "pending", "unknown"]);
export const MarginHealth = z.enum(["healthy", "watch", "danger", "at_risk"]);
export const Freshness = z.enum(["live", "delayed", "stale", "disagrees"]);
export const DeliveryState = z.enum(["pending", "sent", "delivered", "failed"]);

// §6 typed failure outcomes, in the §6 table's order (A11). Closed — every
// failure outcome is one of these or an explicit `unknown` receipt (§8.3).
export const RefusalReason = z.enum([
  "UnauthorizedAgent",
  "NotDelegated",
  "AlreadyDelegated",
  "TraderAccountExists",
  "NoTraderAccount",
  "StaleBaseline",
  "DailyLossLimit",
  "MarketNotAllowed",
  "ExposureCapExceeded",
  "LeverageCapExceeded",
  "SlippageBandExceeded",
  "VenueTripwire",
  "ConditionNotMet",
  "BadReturnData",
  "OwnerOnly",
  "VenueReadStale",
  "UpstreamFatal",
]);

// Position agreement leg of the continuous G-5 check (§4 freshness
// `disagrees`; §7.3 exposes its state in §8 so the UI can render it).
export const Agreement = z.enum(["agree", "disagrees"]);

// Phoenix position side (§4 receipt/order_record `side`; ruling A8: cancel
// rows carry sentinel side `Long` — consumers key by `risk_class`, never
// derive from side).
export const Side = z.enum(["Long", "Short"]);

// Snapshot writer (§4 snapshot entity).
export const SnapshotWriter = z.enum(["order_path", "keeper", "owner"]);

// Order kind in the API plane (§8 orders/build). Ruling A1: delegated orders
// are IOC-only and `post_only` is not a valid kind here — it must be rejected
// with a typed outcome before any chain surface.
export const OrderKind = z.enum(["market", "limit"]);

// Domain outcome classes are HTTP-200 bodies (§8.1): refused | pending |
// unknown carry product data, never a 4xx/5xx.
export const DomainOutcome = z.enum(["refused", "pending", "unknown"]);

// Fork-labelled data marker (§8 preamble). The whole backend plane targets
// the mainnet fork (G-7), so the literal is the contract.
export const ForkNetwork = z.literal("mainnet-fork");

// §4 ledger event kinds (closed). Task 5 closes LedgerEvent.kind now that
// the decoder names them (services/venue/guardian-events.ts): the five
// program-emitted event names verbatim, in the IDL `events` array order
// (ruling A11: the Anchor Borsh event variants are index-addressed, so this
// union is append-only — never reorder; new program events append).
export const LedgerKind = z.enum([
  "OrderSettled",
  "PolicyTransition",
  "Refusal",
  "SnapshotWritten",
  "Tripped",
]);
