use crate::error::GuardianError;
use crate::events::{ConditionSnapshot, PolicyAction, PolicyTransition, TripBy, TripKind, Tripped};
use crate::state::*;
use anchor_lang::prelude::*;

/// §3.7: `trip_state → killed`. Owner-ONLY per the S-2 amendment (approval
/// gate, 2026-12-05): the kill is never in the permissionless surface and
/// `trip` never kills. Already killed is `ConditionNotMet`.
#[derive(Accounts)]
pub struct Kill<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    /// CHECK: the Owner-guarded `["policy", owner_wallet]` PDA, verified in
    /// `guard_owner_policy` (S-6 owner guard first).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,
}

pub fn kill(ctx: Context<Kill>) -> Result<()> {
    let slot = Clock::get()?.slot;
    let mut policy = guard_owner_policy(ctx.accounts.owner.key(), &ctx.accounts.policy)?;

    require!(
        policy.trip_state != TripState::Killed,
        GuardianError::ConditionNotMet
    );

    let previous = policy.snapshot();
    policy.trip_state = TripState::Killed;
    policy.updated_slot = slot;
    let new = policy.snapshot();
    policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;

    emit!(PolicyTransition {
        action: PolicyAction::Kill,
        previous: Some(previous),
        new,
        owner: ctx.accounts.owner.key(),
    });
    // §3.7: the kill lands `Tripped{kind: "killed"}` too — the by-owner
    // snapshot carries no oracle context (zeros); `trip` (Task 7) owns the
    // `reduce_only` variant with the live tripwire read.
    emit!(Tripped {
        kind: TripKind::Killed,
        condition_snapshot: ConditionSnapshot {
            oracle_slot: 0,
            oracle_age_slots: 0,
            divergence_bp: 0,
            by: TripBy::ByOwner,
            slot,
        },
    });
    Ok(())
}
