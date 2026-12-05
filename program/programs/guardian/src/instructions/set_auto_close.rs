use crate::events::{PolicyAction, PolicyTransition};
use crate::state::*;
use anchor_lang::prelude::*;

/// §3.5: Owner-only `auto_close_enabled` write; gates `trip_close` (§3.13).
/// Default off (O-3).
#[derive(Accounts)]
pub struct SetAutoClose<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    /// CHECK: the Owner-guarded `["policy", owner_wallet]` PDA, verified in
    /// `guard_owner_policy` (S-6 owner guard first).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,
}

pub fn set_auto_close(ctx: Context<SetAutoClose>, enabled: bool) -> Result<()> {
    let slot = Clock::get()?.slot;
    let mut policy = guard_owner_policy(ctx.accounts.owner.key(), &ctx.accounts.policy)?;

    let previous = policy.snapshot();
    policy.auto_close_enabled = enabled;
    policy.updated_slot = slot;
    let new = policy.snapshot();
    policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;

    emit!(PolicyTransition {
        action: PolicyAction::SetAutoClose,
        previous: Some(previous),
        new,
        owner: ctx.accounts.owner.key(),
    });
    Ok(())
}
