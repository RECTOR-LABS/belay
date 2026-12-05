use crate::state::PolicySnapshot;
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

/// Previous and new values always (S-6); `previous` is null on create.
#[event]
pub struct PolicyTransition {
    pub action: PolicyAction,
    pub previous: Option<PolicySnapshot>,
    pub new: PolicySnapshot,
    pub owner: Pubkey,
}
