use crate::error::GuardianError;
use crate::events::{PolicyAction, PolicyTransition};
use crate::instructions::trader::{
    delegate_trader_ix, global_configuration_bytes, log_authority_bytes, phoenix_id_bytes,
    trader_seats,
};
use crate::state::*;
use anchor_lang::prelude::*;

/// G-1 (PROGRAM-SPEC §3.1): create the policy account and delegate the trader
/// account's position authority to the owner's `["authority", owner]` PDA in
/// ONE transaction — a policy without delegation can never exist (§7B).
///
/// §3.1's normative check order (Checks, in order — A2: the spec's normative
/// check chain wins over plan prose): policy-PDA absence → S-5 seat
/// ownership → third-party delegation guard → rope validation. As ruled, the
/// handler checks the pure rope arguments first (they read no account state)
/// and lands the account checks before the policy account is allocated, so a
/// misuse abort never pays rent.
#[derive(Accounts)]
pub struct CreatePolicyAndDelegate<'info> {
    /// Wallet authority of the trader account; pays for and signs the arm.
    #[account(mut)]
    pub owner: Signer<'info>,

    /// One policy per owner, enforced by derivation (§4); allocated in the
    /// handler after the §3.1 checks.
    ///
    /// CHECK: seeds verify against the owner; written only here.
    #[account(
    mut,
    seeds = [b"policy", owner.key().as_ref()],
    bump,
  )]
    pub policy: UncheckedAccount<'info>,

    /// Stateless delegation signer PDA (§4); never allocated on-chain. Its bump
    /// is stored on the policy for the program's later CPI signatures.
    ///
    /// CHECK: seeds verify against the owner; never written by this instruction.
    #[account(
    seeds = [b"authority", owner.key().as_ref()],
    bump,
  )]
    pub authority_pda: UncheckedAccount<'info>,

    /// Phoenix trader account whose seat is delegated.
    ///
    /// CHECK: owned by the pinned Phoenix program and read byte-wise via
    /// `trader_seats` (S-5 seat checks in the handler).
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,

    /// CHECK: pinned Phoenix program id (S-5).
    #[account(constraint = phoenix_program.key().as_ref() == phoenix_id_bytes() @ GuardianError::AccountMismatch)]
    pub phoenix_program: UncheckedAccount<'info>,

    /// Phoenix log authority — required by the DelegateTrader account group.
    ///
    /// CHECK: the pinned mainnet address; Phoenix verifies it itself.
    #[account(constraint = log_authority.key().as_ref() == log_authority_bytes() @ GuardianError::AccountMismatch)]
    pub log_authority: UncheckedAccount<'info>,

    /// Phoenix global configuration — read by DelegateTrader.
    ///
    /// CHECK: the pinned mainnet address; Phoenix derives its own state from it.
    #[account(constraint = global_configuration.key().as_ref() == global_configuration_bytes() @ GuardianError::AccountMismatch)]
    pub global_configuration: UncheckedAccount<'info>,

    pub system_program: Program<'info, System>,
}

pub fn create_policy_and_delegate(
    ctx: Context<CreatePolicyAndDelegate>,
    rope: RopeArgs,
) -> Result<()> {
    let owner = &ctx.accounts.owner;
    let policy = &ctx.accounts.policy;
    validate_rope(&rope)?;

    // S-5 seat ownership: only the wallet authority of the trader account arms it.
    let seats = trader_seats(&ctx.accounts.trader_account)?;
    require!(
        seats.authority == owner.key().to_bytes(),
        GuardianError::OwnerOnly
    );

    // SPEC-BE §6 inverse guard (§3.1 check 3): refuse to arm over ANY existing
    // third-party delegation — including a double arm over the belt's own PDA.
    // An unset seat (zeroed) or the wallet's own seat is fine.
    let undelegated =
        seats.position_authority == [0u8; 32] || seats.position_authority == seats.authority;
    require!(undelegated, GuardianError::AlreadyDelegated);

    // §3.1 check 1 — one policy per owner: the derived account must be
    // unallocated (§4).
    require!(policy.data_len() == 0, GuardianError::AlreadyDelegated);

    let slot = Clock::get()?.slot;

    // Effect, in order: create the policy, then delegate the seat (§3.1).
    let rent = Rent::get()?;
    let create_ix = anchor_lang::solana_program::system_instruction::create_account(
        owner.key,
        &policy.key(),
        rent.minimum_balance(Policy::SPACE),
        Policy::SPACE as u64,
        &crate::ID,
    );
    let bumps = ctx.bumps.policy;
    let create_accounts = [owner.to_account_info(), policy.to_account_info()];
    anchor_lang::solana_program::program::invoke_signed(
        &create_ix,
        &create_accounts,
        &[&[b"policy", owner.key().as_ref(), &[bumps]]],
    )?;

    let snapshot = PolicySnapshot::from_rope(&rope);
    {
        let policy = &mut ctx.accounts.policy;
        let mut initialized = Policy {
            owner_wallet: owner.key(),
            delegate_state: DelegateState::PolicyPda,
            max_leverage: 0,
            max_notional_per_market_bp: 0,
            max_notional_total_bp: 0,
            daily_loss_limit_usd_cents: 0,
            max_slippage_bp: 0,
            auto_close_enabled: false,
            trip_state: TripState::Armed,
            markets_allowlist: [Pubkey::default(); MAX_MARKETS],
            markets_allowlist_len: 0,
            agents_allowlist: [Pubkey::default(); MAX_AGENTS],
            agents_allowlist_len: 0,
            baseline: None,
            latest_snapshot: None,
            updated_slot: slot,
            created_slot: slot,
            tripwire_stale_slots: ROPE_TRIPWIRE_STALE_SLOTS,
            tripwire_divergence_bp: ROPE_TRIPWIRE_DIVERGENCE_BP,
            bumps: [bumps, ctx.bumps.authority_pda],
        };
        apply_rope(
            &mut initialized,
            &rope,
            bumps,
            ctx.bumps.authority_pda,
            slot,
        );
        let mut data = policy.try_borrow_mut_data()?;
        initialized.try_serialize(&mut *data)?;
    }

    // G-1: delegate the seat to the authority PDA; the owner's outer signature
    // satisfies Phoenix's trader-wallet signer requirement.
    let delegate_ix = delegate_trader_ix(
        owner.key,
        &ctx.accounts.trader_account.key(),
        &ctx.accounts.authority_pda.key(),
    )?;
    let accounts = [
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.log_authority.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        owner.to_account_info(),
        ctx.accounts.trader_account.to_account_info(),
        ctx.accounts.authority_pda.to_account_info(),
    ];
    anchor_lang::solana_program::program::invoke(&delegate_ix, &accounts)?;

    emit!(PolicyTransition {
        action: PolicyAction::CreatePolicyAndDelegate,
        previous: None,
        new: snapshot,
        owner: owner.key(),
    });
    Ok(())
}
