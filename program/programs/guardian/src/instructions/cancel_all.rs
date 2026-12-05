//! §3.11 `cancel_all` — the permissionless cancel (S-2). ANY signer may cancel
//! the delegated trader's resting and conditional orders in one market;
//! cancelling is never gated on trip state or conditions — pending risk may
//! always be pulled. The only check is delegation (S-5, a §6 misuse abort);
//! the landing is the §3.11 receipt itself (`risk_class: cancel, outcome:
//! filled` — the venue aborts on failure, so CPI success is the cancel's
//! evidence). Venue-API reality measured in this task: `CancelAllPlus-
//! Conditional` requires the trader's conditional-orders PDA to exist (a
//! 96-byte header; `create_conditional_orders_account` is payer-signed and
//! needs no trader signature, so any keeper can provision it) — an
//! uninitialized account aborts venue-side, which is fail-closed.

use crate::checks;
use crate::error::GuardianError;
use crate::events::{OrderOutcome, OrderSettled, Outcome, RiskClass, Side};
use crate::instructions::order::{authority_bump, load_authority, load_policy};
use crate::instructions::trader::{
    global_configuration_bytes, log_authority_bytes, phoenix_id_bytes, to_anchor_instruction,
    to_rise_pubkey,
};
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction as AnchorInstruction;

use phoenix_rise::ix::constants::{get_conditional_orders_address, PHOENIX_PROGRAM_ID};
use phoenix_rise::ix::types::{AccountMeta as RiseAccountMeta, Instruction as RiseInstruction};
use phoenix_rise::ix::PhoenixInstruction;

/// The index tails for the CancelAllPlusConditional account set: one global
/// trader index arena, one active trader buffer arena, the market's spline
/// collection, then the trader's conditional-orders PDA (§3.11).
const REMAINING_ACCOUNTS: usize = 4;

#[derive(Accounts)]
pub struct CancelAll<'info> {
    /// Permissionless (S-2): any signer may cancel; pays the fees.
    pub caller: Signer<'info>,

    /// CHECK: decoded and PDA-verified in the handler (`load_policy`).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,

    /// CHECK: the `["authority", owner_wallet]` PDA from the decoded policy,
    /// verified in the handler; signs the delegated cancel CPI, whose account
    /// group passes it as a signer meta, so clients must send it writable or
    /// every cancel aborts (the Task 5 I5 finding).
    #[account(mut)]
    pub authority_pda: UncheckedAccount<'info>,

    /// CHECK: pinned Phoenix program-owned trader account; delegation seat
    /// read byte-wise (`ensure_delegation`, S-5); Phoenix mutates it.
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,

    /// The market's orderbook/config — the cancel is market-scoped (§3.11 has
    /// NO allowlist check: cancelling pending risk is always permitted, on any
    /// market, by anyone).
    ///
    /// CHECK: header not read (no price math on this path); Phoenix mutates it.
    #[account(mut)]
    pub market: UncheckedAccount<'info>,

    /// Perp asset map, mutated by the cancel CPI.
    ///
    /// CHECK: Phoenix validates against global configuration in the CPI.
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,

    /// Phoenix log authority — required by the cancel account group.
    ///
    /// CHECK: the pinned mainnet address; Phoenix verifies it itself.
    #[account(constraint = log_authority.key().as_ref() == log_authority_bytes() @ GuardianError::AccountMismatch)]
    pub log_authority: UncheckedAccount<'info>,

    /// Phoenix global configuration.
    ///
    /// CHECK: the pinned mainnet address; Phoenix derives its own state from it.
    #[account(mut)]
    #[account(constraint = global_configuration.key().as_ref() == global_configuration_bytes() @ GuardianError::AccountMismatch)]
    pub global_configuration: UncheckedAccount<'info>,

    /// CHECK: pinned Phoenix program id (S-5).
    #[account(constraint = phoenix_program.key().as_ref() == phoenix_id_bytes() @ GuardianError::AccountMismatch)]
    pub phoenix_program: UncheckedAccount<'info>,
}

/// §3.11: delegation check, then the CancelAllPlusConditional CPI (all resting
/// and conditional orders in this market), then the §3.11 receipt. No trip
/// state, no conditions, no allowlist — cancelling pending risk is never
/// gated (S-2).
pub fn cancel_all<'a>(ctx: Context<'a, CancelAll<'a>>) -> Result<OrderOutcome> {
    let slot = Clock::get()?.slot;
    let policy = load_policy(&ctx.accounts.policy)?;
    let authority = load_authority(&policy, &ctx.accounts.authority_pda)?;
    let caller = ctx.accounts.caller.key();

    // The only check (§3.11, S-5): a misuse abort per §6's landing split.
    checks::ensure_delegation(&ctx.accounts.trader_account, &authority)?;

    let tails = cancel_tails(ctx.remaining_accounts.to_vec())?;

    // The conditional-orders account is the venue's own PDA over the trader
    // account; a mismatched account is a constraint abort (S-5 shape). The
    // venue aborts when it is uninitialized (measured in this task) — a
    // fail-closed surface, never a guessed success.
    let trader_key = ctx.accounts.trader_account.key();
    let derived_conditional = get_conditional_orders_address(&to_rise_pubkey(&trader_key))
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    require!(
        derived_conditional.as_ref() == tails.conditional_orders.key().as_ref(),
        GuardianError::AccountMismatch
    );

    // CPI CancelAllPlusConditional (discriminant-only data) through the same
    // field-by-field bridge as `trader.rs`/`order.rs`; the authority PDA signs
    // with its stored bump.
    let cancel_ix = cancel_all_plus_conditional_ix(
        &authority,
        &ctx.accounts.trader_account.key(),
        &ctx.accounts.perp_asset_map.key(),
        &ctx.accounts.market.key(),
        &tails.spline.key(),
        &[tails.gti.key()],
        &[tails.atb.key()],
        &tails.conditional_orders.key(),
    )?;
    let cpi_accounts: &[AccountInfo] = &[
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.log_authority.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        ctx.accounts.authority_pda.to_account_info(),
        ctx.accounts.trader_account.to_account_info(),
        ctx.accounts.perp_asset_map.to_account_info(),
        tails.gti.to_account_info(),
        tails.atb.to_account_info(),
        ctx.accounts.market.to_account_info(),
        tails.spline.to_account_info(),
        tails.conditional_orders.to_account_info(),
    ];
    let authority_seeds = &[
        b"authority",
        policy.owner_wallet.as_ref(),
        &[authority_bump(&policy)],
    ] as &[&[u8]];
    anchor_lang::solana_program::program::invoke_signed(
        &cancel_ix,
        cpi_accounts,
        &[authority_seeds],
    )?;

    // S-4 stub (Task 10 hook): if the venue returned data, its program id is
    // the pinned Phoenix id; a cancel carries no payload, so absent return
    // data stands — the venue aborts on failure, so invoke success IS the
    // cancel's evidence (§3.11's receipt is the honest landing).
    if let Some((return_pid, _)) = anchor_lang::solana_program::program::get_return_data() {
        require!(
            return_pid.as_ref() == PHOENIX_PROGRAM_ID.as_ref(),
            GuardianError::BadReturnData
        );
    }

    emit!(OrderSettled {
        policy_pda: ctx.accounts.policy.key(),
        agent_key: caller,
        market: ctx.accounts.market.key(),
        // A cancel carries no direction; the event field is mandatory, so it
        // stays the closed enum's first variant with a zero notional — the
        // risk_class is what keys this receipt (SPEC-BE §4).
        side: Side::Long,
        notional_usd_cents: 0,
        risk_class: RiskClass::Cancel,
        outcome: Outcome::Filled,
        refusal_reason: None,
        slot,
        landed_slot: Some(slot),
    });
    Ok(OrderOutcome::Filled)
}

// --- tails ---------------------------------------------------------------------

struct CancelTails<'a> {
    gti: AccountInfo<'a>,
    atb: AccountInfo<'a>,
    spline: AccountInfo<'a>,
    conditional_orders: AccountInfo<'a>,
}

/// Unwraps the CancelAllPlusConditional tail layout (gti, atb, spline,
/// conditional orders). Wrong shape is a constraint-failure abort.
fn cancel_tails<'a>(remaining: Vec<AccountInfo<'a>>) -> Result<CancelTails<'a>> {
    let mut remaining = remaining;
    if remaining.len() != REMAINING_ACCOUNTS {
        return err!(GuardianError::AccountMismatch);
    }
    let conditional_orders = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let spline = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let atb = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let gti = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    Ok(CancelTails {
        gti,
        atb,
        spline,
        conditional_orders,
    })
}

// --- Phoenix cancel CPI --------------------------------------------------------

/// Builds the Phoenix `CancelAllPlusConditional` instruction (discriminant-only
/// data; account metas per the venue's cancel account group — the same shape
/// the typed `CancelAll` builder emits, plus the trailing conditional-orders
/// account). The authority PDA is the trader seat and the sole signer meta.
#[allow(clippy::too_many_arguments)]
fn cancel_all_plus_conditional_ix(
    authority: &Pubkey,
    trader_account: &Pubkey,
    perp_asset_map: &Pubkey,
    orderbook: &Pubkey,
    spline_collection: &Pubkey,
    global_trader_index: &[Pubkey],
    active_trader_buffer: &[Pubkey],
    trader_conditional_orders: &Pubkey,
) -> Result<AnchorInstruction> {
    let mut accounts =
        Vec::with_capacity(6 + global_trader_index.len() + active_trader_buffer.len() + 2);
    // LogAccountGroupAccounts (2 accounts).
    accounts.push(RiseAccountMeta::readonly(*PHOENIX_PROGRAM_ID));
    accounts.push(RiseAccountMeta::readonly(to_rise_pubkey(&Pubkey::from(
        log_authority_bytes(),
    ))));
    // CancelOrderInstructionGroupAccounts.
    accounts.push(RiseAccountMeta::writable(to_rise_pubkey(&Pubkey::from(
        global_configuration_bytes(),
    ))));
    accounts.push(RiseAccountMeta::readonly_signer(to_rise_pubkey(authority)));
    accounts.push(RiseAccountMeta::writable(to_rise_pubkey(trader_account)));
    accounts.push(RiseAccountMeta::writable(to_rise_pubkey(perp_asset_map)));
    for key in global_trader_index {
        accounts.push(RiseAccountMeta::writable(to_rise_pubkey(key)));
    }
    for key in active_trader_buffer {
        accounts.push(RiseAccountMeta::writable(to_rise_pubkey(key)));
    }
    accounts.push(RiseAccountMeta::writable(to_rise_pubkey(orderbook)));
    accounts.push(RiseAccountMeta::writable(to_rise_pubkey(spline_collection)));
    accounts.push(RiseAccountMeta::writable(to_rise_pubkey(
        trader_conditional_orders,
    )));
    Ok(to_anchor_instruction(RiseInstruction {
        program_id: *PHOENIX_PROGRAM_ID,
        accounts,
        data: PhoenixInstruction::CancelAllPlusConditional
            .discriminant()
            .to_vec(),
    }))
}
