use crate::events::{PolicyAction, PolicyTransition};
use crate::state::*;
use anchor_lang::prelude::*;

/// §3.2: Owner-only rope overwrite. Changing limits never lifts `trip_state`.
#[derive(Accounts)]
pub struct SetLimits<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    /// CHECK: the Owner-guarded `["policy", owner_wallet]` PDA, verified in
    /// `guard_owner_policy` (S-6 owner guard first).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,
}

pub fn set_limits(ctx: Context<SetLimits>, rope: RopeArgs) -> Result<()> {
    let slot = Clock::get()?.slot;
    let mut policy = guard_owner_policy(ctx.accounts.owner.key(), &ctx.accounts.policy)?;
    validate_rope(&rope)?;

    let previous = policy.snapshot();
    policy.max_leverage = rope.max_leverage;
    policy.max_slippage_bp = rope.max_slippage_bp;
    policy.daily_loss_limit_usd_cents = rope.daily_loss_limit_usd_cents;
    policy.markets_allowlist = [Pubkey::default(); MAX_MARKETS];
    for (i, market) in rope.markets_allowlist.iter().enumerate() {
        policy.markets_allowlist[i] = *market;
    }
    policy.markets_allowlist_len = rope.markets_allowlist.len() as u8;
    policy.updated_slot = slot;
    let new = policy.snapshot();
    policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;

    emit!(PolicyTransition {
        action: PolicyAction::SetLimits,
        previous: Some(previous),
        new,
        owner: ctx.accounts.owner.key(),
    });
    Ok(())
}
