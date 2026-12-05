use crate::error::GuardianError;
use crate::events::{PolicyAction, PolicyTransition};
use crate::state::*;
use anchor_lang::prelude::*;

/// §3.6: Owner-only rearm, `killed|reduce_only → armed`; already armed is an
/// explicit typed refusal (`ConditionNotMet`), never a silent no-op.
#[derive(Accounts)]
pub struct Rearm<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    /// CHECK: the Owner-guarded `["policy", owner_wallet]` PDA, verified in
    /// `guard_owner_policy` (S-6 owner guard first).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,
}

pub fn rearm(ctx: Context<Rearm>) -> Result<()> {
    let slot = Clock::get()?.slot;
    let mut policy = guard_owner_policy(ctx.accounts.owner.key(), &ctx.accounts.policy)?;

    require!(
        policy.trip_state != TripState::Armed,
        GuardianError::ConditionNotMet
    );

    let previous = policy.snapshot();
    policy.trip_state = TripState::Armed;
    policy.updated_slot = slot;
    let new = policy.snapshot();
    policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;

    emit!(PolicyTransition {
        action: PolicyAction::Rearm,
        previous: Some(previous),
        new,
        owner: ctx.accounts.owner.key(),
    });
    Ok(())
}
