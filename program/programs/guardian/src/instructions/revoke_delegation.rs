use crate::error::GuardianError;
use crate::events::{PolicyAction, PolicyTransition};
use crate::instructions::trader::{
    delegate_trader_ix, global_configuration_bytes, log_authority_bytes, phoenix_id_bytes,
    trader_seats,
};
use crate::state::*;
use anchor_lang::prelude::*;

/// G-4 (PROGRAM-SPEC §3.8): restore the trader account's `position_authority`
/// to the owner's wallet in ONE transaction. The wallet can also revoke
/// directly with Phoenix's own unset transaction and no program cooperation —
/// this instruction only exists so the program can do it with the rest of its
/// surface; it never blocks the direct wallet path.
#[derive(Accounts)]
pub struct RevokeDelegation<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    /// The belt's record is kept (marked `WalletAuthority`), never closed —
    /// closing must not orphan the delegation reference (§4).
    #[account(
    mut,
    seeds = [b"policy", owner.key().as_ref()],
    bump,
  )]
    pub policy: Account<'info, Policy>,

    /// CHECK: seeds verify against the owner (§4).
    #[account(
    seeds = [b"authority", owner.key().as_ref()],
    bump,
  )]
    pub authority_pda: UncheckedAccount<'info>,

    /// CHECK: owned by the pinned Phoenix program; read byte-wise (S-5).
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,

    /// CHECK: pinned Phoenix program id (S-5).
    #[account(constraint = phoenix_program.key().as_ref() == phoenix_id_bytes() @ GuardianError::AccountMismatch)]
    pub phoenix_program: UncheckedAccount<'info>,

    /// CHECK: pinned mainnet Phoenix log authority.
    #[account(constraint = log_authority.key().as_ref() == log_authority_bytes() @ GuardianError::AccountMismatch)]
    pub log_authority: UncheckedAccount<'info>,

    /// CHECK: pinned mainnet Phoenix global configuration.
    #[account(constraint = global_configuration.key().as_ref() == global_configuration_bytes() @ GuardianError::AccountMismatch)]
    pub global_configuration: UncheckedAccount<'info>,
}

pub fn revoke_delegation(ctx: Context<RevokeDelegation>) -> Result<()> {
    let owner = &ctx.accounts.owner;

    // Nothing to revoke unless the belt's PDA holds the seat (§3.8).
    let seats = trader_seats(&ctx.accounts.trader_account)?;
    require!(
        seats.position_authority == ctx.accounts.authority_pda.key().to_bytes(),
        GuardianError::NotDelegated
    );
    require!(
        seats.authority == owner.key().to_bytes(),
        GuardianError::OwnerOnly
    );

    let snapshot = ctx.accounts.policy.snapshot();
    let slot = Clock::get()?.slot;
    let policy = &mut ctx.accounts.policy;
    policy.delegate_state = DelegateState::WalletAuthority;
    policy.updated_slot = slot;

    // G-4 unset: passing the wallet as the new position authority resets.
    let unset_ix = delegate_trader_ix(owner.key, &ctx.accounts.trader_account.key(), &owner.key())?;
    let accounts = [
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.log_authority.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        owner.to_account_info(),
        ctx.accounts.trader_account.to_account_info(),
        ctx.accounts.authority_pda.to_account_info(),
    ];
    anchor_lang::solana_program::program::invoke(&unset_ix, &accounts)?;

    emit!(PolicyTransition {
        action: PolicyAction::RevokeDelegation,
        previous: Some(snapshot),
        new: ctx.accounts.policy.snapshot(),
        owner: owner.key(),
    });
    Ok(())
}
