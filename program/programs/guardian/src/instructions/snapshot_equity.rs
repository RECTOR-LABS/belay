//! §3.14 `snapshot_equity`: the permissionless equity write (S-11, D-1/D-2).
//!
//! Any signer may call it — that is why every snapshot carries a §5 writer
//! tag: `owner` for the policy owner (API path), `keeper` for any other
//! caller; the `order` path writes `order_path` inline (D-2). The S-4 guard:
//! the equity value is accepted only when the view's return-data program id
//! is the pinned Hawkeye id and the payload decodes (`decode_return`);
//! otherwise `BadReturnData` aborts and the snapshot is not written.

use crate::error::GuardianError;
use crate::events::SnapshotWritten;
use crate::instructions::order::{hawkeye_view_margin, load_policy, margin_cents};
use crate::instructions::trader::{global_configuration_bytes, phoenix_id_bytes};
use crate::state::*;
use anchor_lang::prelude::*;

use phoenix_rise::ix::hawkeye::HAWKEYE_PROGRAM_ID;

/// The `hawkeye::ViewMargin` index tails: one global trader index arena, one
/// active trader buffer arena (the §3.14 view account set — no orderbook).
const MARGIN_TAILS: usize = 2;

#[derive(Accounts)]
pub struct SnapshotEquity<'info> {
    /// Permissionless (§3.14): any signer pays the fees and takes the writer
    /// tag.
    pub caller: Signer<'info>,

    /// CHECK: decoded and PDA-verified in the handler (`load_policy`).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,

    /// CHECK: the Phoenix trader account the margin view reads; writability
    /// mirrors the `order` path's ViewMargin CPI account group.
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,

    /// Hawkeye margin-view program (S-4): the view return data must carry
    /// this pinned id.
    ///
    /// CHECK: the pinned Hawkeye id; the view return data must carry it (S-4).
    #[account(constraint = hawkeye_program.key().as_ref() == HAWKEYE_PROGRAM_ID.as_ref() @ GuardianError::AccountMismatch)]
    pub hawkeye_program: UncheckedAccount<'info>,

    /// CHECK: pinned Phoenix program id (S-5).
    #[account(constraint = phoenix_program.key().as_ref() == phoenix_id_bytes() @ GuardianError::AccountMismatch)]
    pub phoenix_program: UncheckedAccount<'info>,

    /// Phoenix global configuration.
    ///
    /// CHECK: the pinned mainnet address; Phoenix derives its own state from it.
    #[account(mut)]
    #[account(constraint = global_configuration.key().as_ref() == global_configuration_bytes() @ GuardianError::AccountMismatch)]
    pub global_configuration: UncheckedAccount<'info>,

    /// CHECK: read by the Hawkeye view; carries no program-owned state.
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,
}

/// §3.14: reads `E` via `hawkeye::ViewMargin`, stamps `taken_at` from the
/// `Clock` sysvar (`unix_timestamp`, seconds UTC), writes the snapshot state
/// with the §3.14 promotion rule (S-11), emits `SnapshotWritten`.
pub fn snapshot_equity<'a>(ctx: Context<'a, SnapshotEquity<'a>>) -> Result<()> {
    let clock = Clock::get()?;
    let mut policy = load_policy(&ctx.accounts.policy)?;

    let tails = margin_tails(ctx.remaining_accounts.to_vec())?;
    let margin = hawkeye_view_margin(
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        tails.gti.to_account_info(),
        tails.atb.to_account_info(),
        ctx.accounts.perp_asset_map.to_account_info(),
        ctx.accounts.trader_account.to_account_info(),
    )
    .map_err(anchor_lang::error::Error::from)?;
    let equity_cents = margin_cents(&margin);

    let writer = if ctx.accounts.caller.key() == policy.owner_wallet {
        SnapshotWriter::Owner
    } else {
        SnapshotWriter::Keeper
    };
    let written = policy.record_snapshot(equity_cents, clock.unix_timestamp, clock.slot, writer);
    policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;

    emit!(SnapshotWritten {
        equity_usd_cents: written.equity_usd_cents,
        taken_at: written.taken_at,
        slot: written.slot,
        writer: written.writer,
    });
    Ok(())
}

struct MarginTails<'a> {
    gti: AccountInfo<'a>,
    atb: AccountInfo<'a>,
}

/// Unwraps the ViewMargin tail layout (one gti arena, one atb arena). Wrong
/// shape is a constraint-failure abort.
fn margin_tails<'a>(remaining: Vec<AccountInfo<'a>>) -> Result<MarginTails<'a>> {
    let mut remaining = remaining;
    if remaining.len() != MARGIN_TAILS {
        return err!(GuardianError::AccountMismatch);
    }
    let atb = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let gti = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    Ok(MarginTails { gti, atb })
}
