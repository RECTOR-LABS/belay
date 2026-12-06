// services/ingest/materialize.ts — the §4 domain-table materialization plane
// (final-review I-2 fix wave, SPEC-BE §3 stage 3 "raw venue event → typed
// row"): Guardian events write through to the read-model tables the §8 read
// plane serves — PolicyTransition/Tripped → `policies`, SnapshotWritten →
// `snapshots` (writer order_path included), OrderSettled → `order_records`.
// Before this module the domain tables had NO writer: every read-model GET
// 404'd for a product-created policy, `order_records` was dead schema, and
// order-path snapshot events never reached `snapshots`.
//
// Discipline mirrors refusal-ingest.ts: ALL wire parsing goes through the
// shared IDL decoder's normalization (services/venue/guardian-events.ts —
// unwrapEnum/asNumber/toBase58), every write is idempotent on its §4
// identity, and a payload that fails its field shape is NEVER coerced —
// it materializes nothing and the ledger row (written by the pipeline)
// stays the system of record. Fields the event genuinely does not carry
// (PolicyTransition has no notional bps / auto_close value / agent set) are
// NOT fabricated: the columns hold the documented defaults and the
// conflict-update keeps the row's existing value.
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { orderRecords, policies, snapshots } from "../../db/schema.ts";
import { DelegateState, Side, SnapshotWriter, TripState } from "../../shared/schemas/enums.ts";
import { asNumber, toBase58, unwrapEnum } from "../venue/guardian-events.ts";

type Db = PgliteDatabase | PostgresJsDatabase;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

// on-chain PascalCase → §4/§6 enum value (same mapping discipline as
// guardian-events.ts Tripped kinds).
const TRIP_STATE_BY_ACTION: Record<string, string> = {
  Kill: "killed",
  Rearm: "armed",
};

/**
 * PolicyTransition → `policies` materialization. `create_policy_and_delegate`
 * emits the full rope snapshot (PolicySnapshot: max_leverage, max_slippage_bp,
 * daily_loss_limit_usd_cents, markets_allowlist) plus the owner — enough to
 * create the row honestly; later transitions carry the same full snapshot,
 * so every action upserts. Fields NOT in the event: the §4 notional bps
 * (program-side exposure caps the rope plane never sets — held at 0), the
 * auto_close value (the SetAutoClose variant carries no payload) and the
 * agent set (no agent field on the event). The ACTION is returned alongside
 * the row because the conflict-update derives from it (see
 * ingestPolicyTransition). `null` for a payload that fails its field shape
 * (never coerced).
 */
export function policyFromTransitionPayload(
  payload: Record<string, unknown>,
  slot: number,
  network: string,
): { action: string; row: typeof policies.$inferInsert } | null {
  if (payload.event !== "PolicyTransition") return null;
  const data = asRecord(payload.data);
  if (data === null) return null;
  const action = unwrapEnum(data.action);
  const next = asRecord(data.new);
  if (action === null || next === null || typeof payload.policyPda !== "string") return null;
  const maxLeverage = asNumber(next.max_leverage);
  const maxSlippageBp = asNumber(next.max_slippage_bp);
  const dailyLossLimitUsd = asNumber(next.daily_loss_limit_usd_cents);
  const ownerWallet = toBase58(data.owner);
  if (maxLeverage === null || maxSlippageBp === null || dailyLossLimitUsd === null || ownerWallet === null) return null;
  const rawMarkets = Array.isArray(next.markets_allowlist) ? next.markets_allowlist : null;
  if (rawMarkets === null) return null;
  const marketsAllowlist = rawMarkets.map((m) => toBase58(m));
  if (marketsAllowlist.some((m) => m === null)) return null;
  const delegateState = action === "RevokeDelegation" ? "wallet_authority" : "policy_pda";
  const parsedDelegate = DelegateState.safeParse(delegateState);
  const tripState = TRIP_STATE_BY_ACTION[action] ?? "armed";
  const parsedTrip = TripState.safeParse(tripState);
  if (!parsedDelegate.success || !parsedTrip.success) return null;
  return {
    action,
    row: {
      policyPda: payload.policyPda,
      ownerWallet,
      delegateState: parsedDelegate.data,
      maxLeverage,
      // PolicyTransition carries no notional bps (§5 caps live program-side;
      // the rope plane never sets them) — documented zero, never invented.
      maxNotionalPerMarketBp: 0,
      maxNotionalTotalBp: 0,
      dailyLossLimitUsd,
      maxSlippageBp,
      autoCloseEnabled: false,
      tripState: parsedTrip.data,
      marketsAllowlist: marketsAllowlist as string[],
      agentsAllowlist: [],
      updatedSlot: slot,
      network,
      slot,
    },
  };
}

/**
 * Upsert the policy row; idempotent on the §4 PK (policy_pda) AND
 * slot-conditional on conflict (A-4: stored slots never regress). The
 * reconcile re-drive replays every swept event NEWEST-FIRST (and known
 * redeliveries re-run this write), so an older transition arriving after a
 * newer one must not clobber the row: `setWhere updated_slot <= :slot`
 * makes the whole update a no-op for stale events (create@100 replayed
 * after kill@200 keeps the killed row at 200). Within a surviving update,
 * fields the ACTION does not derive keep the row's existing value:
 * trip_state only moves on Kill/Rearm, delegate_state only on
 * Create/RevokeDelegation (SetLimits after Kill keeps `killed`).
 */
export async function ingestPolicyTransition(
  db: Db,
  materialization: { action: string; row: typeof policies.$inferInsert },
): Promise<boolean> {
  const row = materialization.row;
  // Event-derived conflict values; everything else self-references (keep).
  const conflictSet: Record<string, unknown> = {
    ownerWallet: row.ownerWallet,
    maxLeverage: row.maxLeverage,
    maxSlippageBp: row.maxSlippageBp,
    dailyLossLimitUsd: row.dailyLossLimitUsd,
    marketsAllowlist: row.marketsAllowlist,
    updatedSlot: row.updatedSlot,
    slot: row.slot,
    updatedAt: new Date(),
    // Not event-carried: keep the existing row's value (never reset).
    maxNotionalPerMarketBp: sql`${policies.maxNotionalPerMarketBp}`,
    maxNotionalTotalBp: sql`${policies.maxNotionalTotalBp}`,
    autoCloseEnabled: sql`${policies.autoCloseEnabled}`,
    agentsAllowlist: sql`${policies.agentsAllowlist}`,
    delegateState: sql`${policies.delegateState}`,
    tripState: sql`${policies.tripState}`,
  };
  if (materialization.action === "CreatePolicyAndDelegate" || materialization.action === "RevokeDelegation") {
    conflictSet.delegateState = row.delegateState;
  }
  if (materialization.action === "Kill" || materialization.action === "Rearm") {
    conflictSet.tripState = row.tripState;
  }
  const inserted = await db
    .insert(policies)
    .values(row)
    // §4 PK is policy_pda; the fork plane is single-network (ForkNetwork).
    .onConflictDoUpdate({
      target: policies.policyPda,
      set: conflictSet,
      setWhere: sql`${policies.updatedSlot} <= ${row.updatedSlot}`,
    })
    .returning();
  return inserted.length > 0;
}

/**
 * Tripped → `policies.trip_state` update. The Tripped event carries no
 * owner (policyPda is subscription context), so a trip with no existing row
 * materializes nothing — it never fabricates a policy row. Slot-conditional
 * (A-4): a stale Tripped redelivered after a newer transition (e.g. a
 * Rearm at a later slot) never regresses the state.
 */
export async function ingestTripState(db: Db, policyPda: string, tripState: string, slot: number): Promise<boolean> {
  const parsed = TripState.safeParse(tripState);
  if (!parsed.success) return false;
  const updated = await db
    .update(policies)
    .set({ tripState: parsed.data, updatedSlot: slot, updatedAt: new Date() })
    .where(
      sql`${policies.policyPda} = ${policyPda} and ${policies.network} = 'mainnet-fork' and ${policies.updatedSlot} <= ${slot}`,
    )
    .returning();
  return updated.length > 0;
}

/**
 * SnapshotWritten → `snapshots` row (writer mapped from the on-chain
 * SnapshotWriter variant — the order path's inline write lands as
 * `order_path`). Identity: the §4 dedupe key (network, policy_pda, slot,
 * writer); insert is idempotent on it (at-least-once redeliveries no-op).
 */
export function snapshotFromWrittenPayload(
  payload: Record<string, unknown>,
  policyPda: string,
  signature: string,
  network: string,
): typeof snapshots.$inferInsert | null {
  if (payload.event !== "SnapshotWritten") return null;
  const data = asRecord(payload.data);
  if (data === null) return null;
  const equityUsdCents = asNumber(data.equity_usd_cents);
  const takenAtSeconds = asNumber(data.taken_at);
  const slot = asNumber(data.slot);
  const writerVariant = unwrapEnum(data.writer);
  if (equityUsdCents === null || takenAtSeconds === null || slot === null || writerVariant === null) return null;
  // OrderPath/Keeper/Owner → order_path/keeper/owner (§4 closed writer set).
  const writer = writerVariant.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  const parsedWriter = SnapshotWriter.safeParse(writer);
  if (!parsedWriter.success) return null;
  const policy = typeof payload.policyPda === "string" && payload.policyPda ? payload.policyPda : policyPda;
  if (!policy) return null;
  return {
    policyPda: policy,
    equityUsdCents,
    takenAt: new Date(takenAtSeconds * 1000), // on-chain taken_at: seconds UTC
    writer: parsedWriter.data,
    signature,
    network,
    slot,
  };
}

/** Insert the snapshot row; idempotent by the §4 dedupe key. */
export async function ingestSnapshot(db: Db, row: typeof snapshots.$inferInsert): Promise<boolean> {
  const inserted = await db.insert(snapshots).values(row).onConflictDoNothing().returning();
  return inserted.length > 0;
}

// Outcome enum: Filled/Refused/Pending/Unknown → filled/refused/pending/unknown.
const OUTCOME_BY_VARIANT: Record<string, string> = {
  Filled: "filled",
  Refused: "refused",
  Pending: "pending",
  Unknown: "unknown",
};
// RiskClass: RiskIncreasing/ReduceOnly/Cancel → risk_increasing/reduce_only/cancel.
const RISK_CLASS_BY_VARIANT: Record<string, string> = {
  RiskIncreasing: "risk_increasing",
  ReduceOnly: "reduce_only",
  Cancel: "cancel",
};

/**
 * OrderSettled → `order_records` row (§4 order lifecycle identity). The
 * §4 entity keys by signature (schema.ts order_records PK — parked
 * network-scoping residue lives in the RECTOR id-format register). A8:
 * cancel rows arrive with sentinel side `Long` and notional 0 — stored as
 * the receipt says, never derived.
 */
export function orderRecordFromSettledPayload(
  payload: Record<string, unknown>,
  policyPda: string,
  signature: string,
  network: string,
): typeof orderRecords.$inferInsert | null {
  if (payload.event !== "OrderSettled") return null;
  const data = asRecord(payload.data);
  if (data === null) return null;
  const agentKey = toBase58(data.agent_key);
  const market = toBase58(data.market);
  const notionalUsdCents = asNumber(data.notional_usd_cents);
  const slot = asNumber(data.slot);
  const landedSlot = data.landed_slot === null || data.landed_slot === undefined ? null : asNumber(data.landed_slot);
  const side = unwrapEnum(data.side);
  const outcomeVariant = unwrapEnum(data.outcome);
  const riskClassVariant = unwrapEnum(data.risk_class);
  if (
    agentKey === null ||
    market === null ||
    notionalUsdCents === null ||
    slot === null ||
    side === null ||
    outcomeVariant === null ||
    riskClassVariant === null
  ) {
    return null;
  }
  const outcome = OUTCOME_BY_VARIANT[outcomeVariant];
  const riskClass = RISK_CLASS_BY_VARIANT[riskClassVariant];
  const parsedSide = Side.safeParse(side);
  if (!outcome || !riskClass || !parsedSide.success) return null;
  const policy = typeof payload.policyPda === "string" && payload.policyPda ? payload.policyPda : policyPda;
  if (!policy) return null;
  return {
    signature,
    policyPda: policy,
    agentKey,
    market,
    side: parsedSide.data,
    notionalUsdCents,
    riskClass,
    outcome,
    landedSlot,
    network,
    slot,
  };
}

/** Insert the order record; idempotent on the §4 PK (signature). */
export async function ingestOrderRecord(db: Db, row: typeof orderRecords.$inferInsert): Promise<boolean> {
  const inserted = await db.insert(orderRecords).values(row).onConflictDoNothing().returning();
  return inserted.length > 0;
}

/**
 * Dispatch one decoded Guardian payload to its §4 table. Called from the
 * pipeline next to the refusal write — in BOTH the new-row and the
 * existence-first redelivery path — so a lost materialization after the
 * ledger commit is completed idempotently on redelivery (§9 Delivery
 * semantics, the same discipline as the refusal row). Unknown kinds and
 * field-shape failures materialize nothing (never coerced, §7.3).
 */
export async function ingestMaterialization(
  db: Db,
  payload: Record<string, unknown>,
  opts: { policyPda: string; eventId: string; signature: string; slot: number; network: string },
): Promise<void> {
  const transition = policyFromTransitionPayload(payload, opts.slot, opts.network);
  if (transition) {
    await ingestPolicyTransition(db, transition);
    return;
  }
  const tripState = payload.event === "Tripped" ? payload.tripState : undefined;
  if (typeof tripState === "string") {
    await ingestTripState(db, opts.policyPda, tripState, opts.slot);
    return;
  }
  const snapshot = snapshotFromWrittenPayload(payload, opts.policyPda, opts.signature, opts.network);
  if (snapshot) {
    await ingestSnapshot(db, snapshot);
    return;
  }
  const orderRecord = orderRecordFromSettledPayload(payload, opts.policyPda, opts.signature, opts.network);
  if (orderRecord) {
    await ingestOrderRecord(db, orderRecord);
  }
}
