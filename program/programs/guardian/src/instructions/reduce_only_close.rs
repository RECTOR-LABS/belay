//! §3.10 `reduce_only_close` — the permissionless reduce-only market close
//! (S-2). ANY signer may close the delegated trader's position in one market;
//! the checks deliberately omit caps/leverage/band/oracle/baseline/daily-loss
//! (§7: closing risk is always permitted — uncapped closes are THIS
//! instruction's job per the Task 5 review ruling). The order is reduce-only
//! by construction and slippage-bounded by the policy's `max_slippage_bp`
//! (an override may only TIGHTEN the band). Landing follows §6's split:
//! `NotDelegated` is the misuse abort, allowlist failures land as §7 domain
//! refusals, and the receipt is S-4-authenticated (§7, third site per the
//! fix-round ruling): a decoded, authenticatable response with executed lots
//! lands `filled`; a zero-fill close stays honest `unknown` — never a
//! guessed `filled`; a forged response refuses `BadReturnData`.

use crate::checks;
use crate::error::GuardianError;
use crate::events::{
    OrderOutcome, OrderSettled, Outcome, Refusal, RefusalDetails, RefusalReason, RiskClass, Side,
};
use crate::instructions::order::{
    authority_bump, check_index, hawkeye_view_bbo, hawkeye_view_margin_for_asset, load_authority,
    load_policy, mark_price_ticks, mark_reference, match_engine_response, orderbook_asset_id,
    position_notional_cents, response_fill_evidence, tail_accounts,
};
use crate::instructions::trader::{
    global_configuration_bytes, log_authority_bytes, phoenix_id_bytes, to_anchor_instruction,
    to_rise_pubkey,
};
use anchor_lang::prelude::*;

use phoenix_rise::ix::hawkeye::{ViewAssetReturn, HAWKEYE_PROGRAM_ID};
use phoenix_rise::ix::market_order::{
    create_place_market_order_delegated_ix, MarketOrderDelegatedParams, MarketOrderParams,
};
use phoenix_rise::ix::types::{Instruction as RiseInstruction, OrderFlags, Side as RiseSide};

#[derive(Accounts)]
pub struct ReduceOnlyClose<'info> {
    /// Permissionless (S-2): any signer may close; pays the fees.
    pub caller: Signer<'info>,

    /// CHECK: decoded and PDA-verified in the handler (`load_policy`).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,

    /// CHECK: the `["authority", owner_wallet]` PDA from the decoded policy,
    /// verified in the handler; signs the delegated close CPI, whose account
    /// group passes it writable (the permission-account meta), so clients
    /// must send it writable or every close aborts (the Task 5 I5 finding).
    #[account(mut)]
    pub authority_pda: UncheckedAccount<'info>,

    /// CHECK: pinned Phoenix program-owned trader account; delegation seat
    /// read byte-wise (`ensure_delegation`, S-5); Phoenix mutates it.
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,

    /// The market's orderbook/config account; allowlist-checked in the
    /// handler (binding the ACCOUNT, not the §3.10 `market` argument — the
    /// Task 5 ruling), header read for the mark math, mutated by the CPI.
    ///
    /// CHECK: allowlist membership + header length checked in the handler.
    #[account(mut)]
    pub market: UncheckedAccount<'info>,

    /// Perp asset map — §3.10's oracle surface in this fixture (the delegated
    /// price oracle's entry lives in the map; order.rs's recorded finding) and
    /// a mutated CPI account.
    ///
    /// CHECK: Phoenix validates against global configuration in the CPI.
    #[account(mut)]
    pub perp_asset_map: UncheckedAccount<'info>,

    /// Phoenix log authority — required by the delegated order account group.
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

    /// Hawkeye margin-view program (S-4): the view CPIs' return data
    /// authenticates against this pinned id in `decode_return`.
    ///
    /// CHECK: the pinned Hawkeye id; the view return data must carry it (S-4).
    #[account(constraint = hawkeye_program.key().as_ref() == HAWKEYE_PROGRAM_ID.as_ref() @ GuardianError::AccountMismatch)]
    pub hawkeye_program: UncheckedAccount<'info>,

    /// CHECK: pinned Phoenix program id (S-5).
    #[account(constraint = phoenix_program.key().as_ref() == phoenix_id_bytes() @ GuardianError::AccountMismatch)]
    pub phoenix_program: UncheckedAccount<'info>,
}

/// §3.10: reads the open position, then closes it with a reduce-only,
/// band-bounded IOC market order the authority PDA signs. The §3.9 rows 4–8
/// refusal paths are deliberately ABSENT (§7): a stale baseline, a breached
/// daily-loss limit, a tripped tripwire and a blown cap never block a close.
pub fn reduce_only_close<'a>(
    ctx: Context<'a, ReduceOnlyClose<'a>>,
    _market: Pubkey,
    max_slippage_bp_override: Option<u16>,
) -> Result<OrderOutcome> {
    let slot = Clock::get()?.slot;
    let policy = load_policy(&ctx.accounts.policy)?;
    let authority = load_authority(&policy, &ctx.accounts.authority_pda)?;
    let caller = ctx.accounts.caller.key();

    // Delegation first (§3.10 checks, S-5): a misuse abort per §6's landing
    // split — not a refusal transaction.
    checks::ensure_delegation(&ctx.accounts.trader_account, &authority)?;

    // Local refusal landing (§7): emit, return the typed outcome, no CPI.
    let refuse = |reason: RefusalReason,
                  check_index: u8,
                  mut details: RefusalDetails|
     -> Result<OrderOutcome> {
        details.check_index = check_index;
        emit!(Refusal {
            reason,
            agent_key: caller,
            slot,
            details,
        });
        Ok(OrderOutcome::Refused {
            reason,
            check_index,
        })
    };

    // Allowlist binds the ACCOUNT actually read and CPI'd (the Task 5 ruling);
    // the refusal names §3.9 row 7, where the order path carries the bound.
    let traded_market = ctx.accounts.market.key();
    if checks::ensure_market(&policy, &traded_market).is_err() {
        return refuse(
            RefusalReason::MarketNotAllowed,
            check_index::CAPS,
            RefusalDetails {
                market: Some(traded_market),
                ..RefusalDetails::default()
            },
        );
    }

    let tails = tail_accounts(ctx.remaining_accounts.to_vec())?;

    // The mark reference and this market's open position (the §3.9 check-8 /
    // check-7 reads, shared from order.rs). BadReturnData is the §6 domain
    // refusal on this path, exactly as on the order path.
    let bbo = match hawkeye_view_bbo(
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        tails.gti.to_account_info(),
        tails.atb.to_account_info(),
        ctx.accounts.perp_asset_map.to_account_info(),
        ctx.accounts.market.to_account_info(),
        tails.spline.to_account_info(),
    ) {
        Ok(view) => view,
        Err(GuardianError::BadReturnData) => {
            return refuse(
                RefusalReason::BadReturnData,
                check_index::BAND,
                RefusalDetails::default(),
            );
        }
        Err(e) => return Err(anchor_lang::error::Error::from(e)),
    };
    let (_reference_bp, price_qpb) = mark_reference(&ctx.accounts.market.to_account_info(), &bbo)?;
    let asset_id = orderbook_asset_id(&ctx.accounts.market.to_account_info())?;
    let position: ViewAssetReturn = match hawkeye_view_margin_for_asset(
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        tails.gti.to_account_info(),
        tails.atb.to_account_info(),
        ctx.accounts.perp_asset_map.to_account_info(),
        ctx.accounts.trader_account.to_account_info(),
        asset_id,
    ) {
        Ok(view) => view,
        Err(GuardianError::BadReturnData) => {
            return refuse(
                RefusalReason::BadReturnData,
                check_index::CAPS,
                RefusalDetails::default(),
            );
        }
        Err(e) => return Err(anchor_lang::error::Error::from(e)),
    };
    let position_cents = position_notional_cents(&position, price_qpb);
    let position_lots = position.base_lots.unsigned_abs();

    // The close side is opposite the position sign (a long closes with an
    // ask). A flat account probes with one reduce-only lot — the venue's
    // ReduceOnly clamp makes any such packet risk-free, so the CPI always
    // fires and the receipt stays honest.
    let close_side = if position.base_lots > 0 {
        RiseSide::Ask
    } else {
        RiseSide::Bid
    };
    let close_lots = position_lots.max(1);

    // §3.10 slippage bound: the override may only TIGHTEN the rope's band.
    // The close's expected price is the mark itself, so the §3.9 check-8
    // deviation is zero by construction (no client price can breach); the
    // band shapes the venue-side packet bound — an always-price-bounded IOC,
    // never an unbounded market order (S-3).
    let band_bp = match max_slippage_bp_override {
        Some(override_bp) => override_bp.min(policy.max_slippage_bp),
        None => policy.max_slippage_bp,
    };
    let mark = mark_price_ticks(&bbo);
    let bound_ticks = match close_side {
        RiseSide::Ask => mark.saturating_mul(10_000 - u64::from(band_bp)) / 10_000,
        RiseSide::Bid => mark
            .saturating_mul(u64::from(band_bp) + 10_000)
            .div_ceil(10_000),
    };

    // CPI the reduce-only market close through the pinned typed context (the
    // order.rs bridge); the authority PDA signs with its stored bump.
    let close_ix = to_anchor_instruction(reduce_only_market_order_ix(
        &authority,
        &ctx.accounts.trader_account.key(),
        &ctx.accounts.perp_asset_map.key(),
        &ctx.accounts.market.key(),
        &tails.spline.key(),
        &[tails.gti.key()],
        &[tails.atb.key()],
        close_side,
        close_lots,
        bound_ticks,
        slot,
    )?);
    let cpi_accounts: &[AccountInfo] = &[
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.log_authority.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        ctx.accounts.authority_pda.to_account_info(),
        ctx.accounts.authority_pda.to_account_info(),
        ctx.accounts.trader_account.to_account_info(),
        ctx.accounts.perp_asset_map.to_account_info(),
        tails.gti.to_account_info(),
        tails.atb.to_account_info(),
        ctx.accounts.market.to_account_info(),
        tails.spline.to_account_info(),
    ];
    let authority_seeds = &[
        b"authority",
        policy.owner_wallet.as_ref(),
        &[authority_bump(&policy)],
    ] as &[&[u8]];
    anchor_lang::solana_program::program::invoke_signed(
        &close_ix,
        cpi_accounts,
        &[authority_seeds],
    )?;

    // S-4 return-data authentication (§7, third site per the fix-round
    // ruling): the direct close CPI's response is the matching-engine
    // response — the same decode + verify the order path runs
    // (`match_engine_response`). A forged or undecodable response is the §6
    // domain refusal `BadReturnData`: the close is treated as NOT PLACED — a
    // successful transaction carrying `Refusal` with the §7 auth step as its
    // check_index, and NO `OrderSettled` (the old landing for a foreign pid
    // here was an `AccountMismatch` ABORT — misuse class, the wrong split
    // for forged data). §3.10 writes no pre-CPI state, so the refusal is
    // genuinely zero-state; every post-close read stays on the accounts,
    // never on unverified return data.
    let response = match match_engine_response() {
        Ok(response) => response,
        Err(GuardianError::BadReturnData) => {
            return refuse(
                RefusalReason::BadReturnData,
                check_index::RETURN_DATA_AUTH,
                RefusalDetails::default(),
            );
        }
        Err(e) => return Err(anchor_lang::error::Error::from(e)),
    };
    // Receipt (the Task 5→10 handoff, A8): the authenticated response's
    // executed lots upgrade a filled close to `filled`; a zero-fill close
    // (venue clamp on a flat probe) stays honest `unknown` — never a guessed
    // `filled` (§7).
    let filled = response_fill_evidence(&response) > 0;
    emit!(OrderSettled {
        policy_pda: ctx.accounts.policy.key(),
        agent_key: caller,
        market: traded_market,
        side: match close_side {
            RiseSide::Bid => Side::Long,
            RiseSide::Ask => Side::Short,
        },
        notional_usd_cents: position_cents,
        risk_class: RiskClass::ReduceOnly,
        outcome: if filled {
            Outcome::Filled
        } else {
            Outcome::Unknown
        },
        refusal_reason: None,
        slot,
        landed_slot: Some(slot),
    });
    Ok(if filled {
        OrderOutcome::Filled
    } else {
        OrderOutcome::Unknown
    })
}

/// Builds the Phoenix `PlaceMarketOrderDelegated` close packet (phoenix-rise-ix
/// typed builder, the order.rs bridge). Always `OrderFlags::ReduceOnly` — the
/// close is reduce-only by construction — with the venue clamp as the second
/// guard behind the band bound. Returns the rise-typed instruction: §3.10's
/// own CPI converts it at the call site, and §3.13's `trip_close` wraps it in
/// Flight's `proxy_instruction` verbatim (G-3) before conversion.
#[allow(clippy::too_many_arguments)]
pub(crate) fn reduce_only_market_order_ix(
    authority: &Pubkey,
    trader_account: &Pubkey,
    perp_asset_map: &Pubkey,
    orderbook: &Pubkey,
    spline_collection: &Pubkey,
    global_trader_index: &[Pubkey],
    active_trader_buffer: &[Pubkey],
    close_side: RiseSide,
    num_base_lots: u64,
    bound_ticks: u64,
    slot: u64,
) -> Result<RiseInstruction> {
    let market_order = MarketOrderParams::builder()
        .trader(to_rise_pubkey(authority))
        .trader_account(to_rise_pubkey(trader_account))
        .perp_asset_map(to_rise_pubkey(perp_asset_map))
        .orderbook(to_rise_pubkey(orderbook))
        .spline_collection(to_rise_pubkey(spline_collection))
        .global_trader_index(global_trader_index.iter().map(to_rise_pubkey).collect())
        .active_trader_buffer(active_trader_buffer.iter().map(to_rise_pubkey).collect())
        .side(close_side)
        // S-3: the IOC packet is ALWAYS price-bounded (mark ∓ the effective
        // band) — never an unbounded market order.
        .price_in_ticks(bound_ticks)
        .num_base_lots(num_base_lots)
        .min_base_lots_to_fill(0)
        .min_quote_lots_to_fill(0)
        .client_order_id(slot as u128)
        .order_flags(OrderFlags::ReduceOnly)
        .cancel_existing(false)
        .build()
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    let params = MarketOrderDelegatedParams::builder()
        .market_order(market_order)
        // The authority PDA IS the primary position authority, so the
        // permission account is the same key (phoenix-rise-ix builder docs).
        .trader_wallet(to_rise_pubkey(authority))
        .permission_account(to_rise_pubkey(authority))
        .build()
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    create_place_market_order_delegated_ix(params)
        .map_err(|_| error!(GuardianError::AccountMismatch))
}
