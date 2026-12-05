use crate::error::GuardianError;
use crate::events::{PolicyAction, PolicyTransition};
use crate::state::*;
use anchor_lang::prelude::*;

/// §3.4: Owner-only agent removal; the key's future signatures fail
/// `UnauthorizedAgent` (S-9f). Revoking a key that was never allowed is a
/// caller error (`UnauthorizedAgent`).
#[derive(Accounts)]
pub struct RevokeAgent<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    /// CHECK: the Owner-guarded `["policy", owner_wallet]` PDA, verified in
    /// `guard_owner_policy` (S-6 owner guard first).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,
}

pub fn revoke_agent(ctx: Context<RevokeAgent>, agent_key: Pubkey) -> Result<()> {
    let slot = Clock::get()?.slot;
    let mut policy = guard_owner_policy(ctx.accounts.owner.key(), &ctx.accounts.policy)?;

    let len = policy.agents_allowlist_len as usize;
    let idx = policy.agents_allowlist[..len]
        .iter()
        .position(|k| *k == agent_key)
        .ok_or(GuardianError::UnauthorizedAgent)?;

    let previous = policy.snapshot();
    for i in idx..len - 1 {
        policy.agents_allowlist[i] = policy.agents_allowlist[i + 1];
    }
    policy.agents_allowlist[len - 1] = Pubkey::default();
    policy.agents_allowlist_len = (len - 1) as u8;
    policy.updated_slot = slot;
    let new = policy.snapshot();
    policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;

    emit!(PolicyTransition {
        action: PolicyAction::RevokeAgent,
        previous: Some(previous),
        new,
        owner: ctx.accounts.owner.key(),
    });
    Ok(())
}
