use crate::state::{PolicySnapshot, SnapshotWriter};
use anchor_lang::prelude::*;

/// PROGRAM-SPEC §5 event set. Task 3 emits `PolicyTransition` only; the rest of
/// the closed event set lands with the order path (Tasks 4+).
///
/// `RefusalReason` is declared here now because the TypeScript harness decodes
/// `Refusal` payloads by variant index (§5 event table wire layout); the Rust
/// enum order and `tests/guardian/harness.ts` `REFUSAL_REASONS` are kept in
/// lockstep in the same commit.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum RefusalReason {
    UnauthorizedAgent,
    StaleBaseline,
    DailyLossLimit,
    MarketNotAllowed,
    ExposureCapExceeded,
    LeverageCapExceeded,
    SlippageBandExceeded,
    VenueTripwire,
    BadReturnData,
}

/// Closed policy-transition actions (PROGRAM-SPEC §5); §3.x defines each.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum PolicyAction {
    CreatePolicyAndDelegate,
    SetLimits,
    AddAgent,
    RevokeAgent,
    SetAutoClose,
    Rearm,
    Kill,
    RevokeDelegation,
}

/// §5 closed trip kinds, in §5 order.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum TripKind {
    ReduceOnly,
    Killed,
}

/// §5 closed `by` set for the trip condition snapshot.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum TripBy {
    ByOwner,
    ByCondition,
}

/// §5 event payload field set for `Refusal`; `check_index` is the §3.9 table
/// row whose bound fired (S-8, FR-14).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, Default)]
pub struct RefusalDetails {
    pub market: Option<Pubkey>,
    pub notional_usd_cents: Option<u64>,
    pub expected: Option<u64>,
    pub reference: Option<u64>,
    pub oracle_age_slots: Option<u64>,
    pub divergence_bp: Option<u32>,
    pub check_index: u8,
}

/// §7 refusal landing: a domain refusal is a SUCCESSFUL transaction — no CPI,
/// no state change, `Refusal` emitted, `Ok(OrderOutcome::Refused{..})` returned.
#[event]
pub struct Refusal {
    pub reason: RefusalReason,
    pub agent_key: Pubkey,
    pub slot: u64,
    pub details: RefusalDetails,
}

/// §5 closed `Side`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Side {
    Long,
    Short,
}

/// §5 closed risk classes (SPEC-BE §4: `risk_increasing · reduce_only ·
/// cancel · …`); `Cancel` appends for §3.11 `cancel_all`'s receipt — the
/// append keeps every existing variant index stable.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum RiskClass {
    RiskIncreasing,
    ReduceOnly,
    Cancel,
}

/// §5 closed outcomes. S-4 (§7): an authenticated response with executed lots
/// upgrades the receipt to `Filled`; `Unknown` remains only where no fill can
/// be confirmed — a zero-fill IOC, or a response that fails authentication.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Outcome {
    Filled,
    Refused,
    Pending,
    Unknown,
}

/// §5 order receipt — the on-chain mirror of the §8.2 fixed field set.
#[event]
pub struct OrderSettled {
    pub policy_pda: Pubkey,
    pub agent_key: Pubkey,
    pub market: Pubkey,
    pub side: Side,
    pub notional_usd_cents: u64,
    pub risk_class: RiskClass,
    pub outcome: Outcome,
    pub refusal_reason: Option<RefusalReason>,
    pub slot: u64,
    pub landed_slot: Option<u64>,
}

/// §7 program return data for `order`: `Refused` carries the typed reason and
/// the §3.9 table row that fired.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum OrderOutcome {
    Filled,
    /// S-4 honesty: the authenticated response showed no executed lots (a
    /// zero-fill IOC) — a guessed `filled` is never returned (§7).
    Unknown,
    Refused {
        reason: RefusalReason,
        check_index: u8,
    },
}

/// §5 trip event: the owner `kill` (kind `killed`, by-owner snapshot, §3.7)
/// and the permissionless condition-gated `trip` (kind `reduce_only`, §3.12,
/// Task 7).
#[event]
pub struct Tripped {
    pub kind: TripKind,
    pub condition_snapshot: ConditionSnapshot,
}

/// §5 `condition_snapshot` payload; the oracle fields stay zero on the
/// owner-path kill, which reads no oracle.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct ConditionSnapshot {
    pub oracle_slot: u64,
    pub oracle_age_slots: u64,
    pub divergence_bp: u32,
    pub by: TripBy,
    pub slot: u64,
}

/// Previous and new values always (S-6); `previous` is null on create.
#[event]
pub struct PolicyTransition {
    pub action: PolicyAction,
    pub previous: Option<PolicySnapshot>,
    pub new: PolicySnapshot,
    pub owner: Pubkey,
}

/// §5 snapshot event (SPEC-BE §4 `snapshot` entity fields): the equity read,
/// the `Clock`-stamped `taken_at` (seconds UTC), the slot, and the closed §5
/// writer that produced it (`order_path` inline, permissionless `keeper`,
/// owner via the API). Emitted by `snapshot_equity` (§3.14) and by the `order`
/// path's inline write (D-2).
#[event]
pub struct SnapshotWritten {
    pub equity_usd_cents: u64,
    pub taken_at: i64,
    pub slot: u64,
    pub writer: SnapshotWriter,
}
