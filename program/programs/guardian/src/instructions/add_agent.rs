use crate::error::GuardianError;
use crate::events::{PolicyAction, PolicyTransition};
use crate::state::*;
use anchor_lang::prelude::*;

/// §3.3: Owner-only agent allowlist append (`AlreadyDelegated` repurposed as
/// "already recorded"; capacity `MAX_AGENTS`, `InvalidLimitArgs` when full).
#[derive(Accounts)]
pub struct AddAgent<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    /// CHECK: the Owner-guarded `["policy", owner_wallet]` PDA, verified in
    /// `guard_owner_policy` (S-6 owner guard first).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,
}

pub fn add_agent(ctx: Context<AddAgent>, agent_key: Pubkey) -> Result<()> {
    let slot = Clock::get()?.slot;
    let mut policy = guard_owner_policy(ctx.accounts.owner.key(), &ctx.accounts.policy)?;

    let len = policy.agents_allowlist_len as usize;
    require!(
        !policy.agents_allowlist[..len].contains(&agent_key),
        GuardianError::AlreadyDelegated
    );
    require!(len < MAX_AGENTS, GuardianError::InvalidLimitArgs);

    let previous = policy.snapshot();
    policy.agents_allowlist[len] = agent_key;
    policy.agents_allowlist_len = (len + 1) as u8;
    policy.updated_slot = slot;
    let new = policy.snapshot();
    policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;

    emit!(PolicyTransition {
        action: PolicyAction::AddAgent,
        previous: Some(previous),
        new,
        owner: ctx.accounts.owner.key(),
    });
    Ok(())
}
