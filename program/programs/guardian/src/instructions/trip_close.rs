//! §3.13 `trip_close` — the permissionless, CONDITION-GATED auto-close
//! (FR-09, S-2, ADR-6). ANY signer may close the delegated trader's position
//! in one market while BOTH conditions hold on-chain in THAT transaction:
//! `auto_close_enabled == true` (the owner's §3.5 toggle) and
//! `D = baseline − E_now ≥ daily_loss_limit_usd_cents` with `E_now` read live
//! through Hawkeye `ViewMargin`. Either condition false is `ConditionNotMet`
//! — a misuse abort per §6's landing split (a caller probing the gate, not a
//! domain event), exactly like `trip`'s false-condition abort (§3.12).
//!
//! The close itself is reduce-only by construction and bounded by the
//! policy's `max_slippage_bp` (§3.13 names no override argument; the rope's
//! band is the bound). The §3.9 check-8 deviation is 0 by construction — the
//! close's expected price IS the Hawkeye mark — so `SlippageBandExceeded`
//! cannot fire program-side here (the Task 8 reviewer's ruling carried to
//! this path); the band's enforceable form is the venue packet bound
//! (`price_in_ticks` = mark ∓ band). ONE attempt per transaction: a band
//! breach or fill failure is never retried inside the program (the keeper's
//! retry policy is SPEC-BE §9's).
//!
//! G-2/G-3: the CPI LANDS on the chain through Flight's `proxy_instruction`
//! wrapping the delegated reduce-only order — the program's builder code (the
//! registered builder authority passed in the account set) accrues the Flight
//! builder fee in the fill transaction, collected through the
//! collateral-transfer tail a position-authority-signed order requires. The
//! receipt is S-4-authenticated (§7): a present, authenticatable response
//! upgrades it to `filled` on executed lots; a zero-fill close and a response
//! the proxy consumed mid-flow stay honest `unknown` — never a guessed
//! `filled`; a present but forged response refuses `BadReturnData`.
//! `landed_slot` records where the order landed.

use crate::checks;
use crate::error::GuardianError;
use crate::events::{
    OrderOutcome, OrderSettled, Outcome, Refusal, RefusalDetails, RefusalReason, RiskClass, Side,
};
use crate::instructions::order::{
    authority_bump, check_index, hawkeye_view_bbo, hawkeye_view_margin,
    hawkeye_view_margin_for_asset, load_authority, load_policy, margin_cents, mark_price_ticks,
    mark_reference, match_engine_response_lenient, orderbook_asset_id, position_notional_cents,
    response_fill_evidence,
};
use crate::instructions::reduce_only_close::reduce_only_market_order_ix;
use crate::instructions::trader::{
    global_configuration_bytes, log_authority_bytes, phoenix_id_bytes, to_anchor_instruction,
    to_rise_pubkey,
};
use anchor_lang::prelude::*;

use phoenix_rise::ix::constants::get_trader_address;
use phoenix_rise::ix::flight::{
    create_proxy_instruction_ix, get_flight_authorized_collateral_transfer_permission_address,
    get_flight_builder_state_address, get_flight_collateral_transfer_authority_address,
    get_flight_global_state_address, ProxyInstructionParams, FLIGHT_PROGRAM_ID,
};
use phoenix_rise::ix::hawkeye::{ViewAssetReturn, HAWKEYE_PROGRAM_ID};
use phoenix_rise::ix::types::Side as RiseSide;

/// The Guardian's own Flight builder authority — the ONLY builder the gated
/// auto-close may route its fee to (controller design ruling, 2026-12-05;
/// [Addition] per the §6 additions convention — appended to the
/// program-internal surface, never reordered). The value below is the TEST
/// FIXTURE's builder authority stand-in; RECTOR swaps the product value at
/// deploy, and the fixture registers THIS authority as its builder (the fee
/// then accrues to the program's own builder code, G-3).
pub const BUILDER_AUTHORITY: anchor_lang::prelude::Pubkey =
    anchor_lang::prelude::pubkey!("4aGbsgmMxptuj4tKZLReZjh1obsH4fGaayLYa93qa9aR");

/// The order-CPI index tails (gti, atb, spline) then the Flight builder legs
/// (§3.9's "Flight builder fee accounts when routed through the program's
/// builder code"): the builder authority (pinned to `BUILDER_AUTHORITY`
/// below) and its Phoenix trader subaccount, Flight's derived global state /
/// builder state / collateral-transfer authority (passed and re-derived
/// here — the cancel_all precedent), the exchange root authority the
/// permission PDA derives from, and the collateral-transfer permission PDA.
const REMAINING_ACCOUNTS: usize = 10;

#[derive(Accounts)]
pub struct TripClose<'info> {
    /// Permissionless while both §3.13 conditions hold (S-2): any signer pays
    /// the fees.
    pub caller: Signer<'info>,

    /// CHECK: decoded and PDA-verified in the handler (`load_policy`); the
    /// gates read `auto_close_enabled` and the baseline from its bytes.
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
    /// handler (binding the ACCOUNT, not the §3.13 `market` argument — the
    /// Task 5 ruling), header read for the mark math, mutated by the CPI.
    ///
    /// CHECK: allowlist membership + header length checked in the handler.
    #[account(mut)]
    pub market: UncheckedAccount<'info>,

    /// §3.13's `oracle_price_account` — the delegated price oracle's entry
    /// lives in Phoenix's perp asset map in this fixture (the Task 5/7
    /// recorded finding; no Pyth feed). Read for the E_now margin view and
    /// mutated by the CPI.
    ///
    /// CHECK: Phoenix validates against global configuration in the CPI.
    #[account(mut)]
    pub oracle_price_account: UncheckedAccount<'info>,

    /// The Flight program — the CPI target for the builder-fee proxy (G-3).
    ///
    /// CHECK: pinned Flight program id (§3.9's builder-code routing).
    #[account(constraint = flight_program.key().as_ref() == FLIGHT_PROGRAM_ID.as_ref() @ GuardianError::AccountMismatch)]
    pub flight_program: UncheckedAccount<'info>,

    /// CHECK: pinned Phoenix program id (S-5).
    #[account(constraint = phoenix_program.key().as_ref() == phoenix_id_bytes() @ GuardianError::AccountMismatch)]
    pub phoenix_program: UncheckedAccount<'info>,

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
}

/// §3.13: reads both gates on-chain in this transaction, then lands the close
/// with ONE reduce-only, band-bounded IOC packet through Flight's builder
/// proxy. Check order per §3.13: delegation (S-5); the gates; the band shapes
/// the venue packet. `ConditionNotMet` is a misuse abort (§6) — probing the
/// gate produces no on-chain landing. The close machinery lives in
/// `land_flight_close`: the SBF stack frame is capped at 4 KiB per function
/// and gates + packet + CPI slice do not fit one frame (measured 4104 bytes).
pub fn trip_close<'a>(ctx: Context<'a, TripClose<'a>>, _market: Pubkey) -> Result<OrderOutcome> {
    let slot = Clock::get()?.slot;
    let policy = load_policy(&ctx.accounts.policy)?;
    let authority = load_authority(&policy, &ctx.accounts.authority_pda)?;
    let caller = ctx.accounts.caller.key();

    // Delegation first (§3.13 checks, S-5): a misuse abort per §6's landing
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

    // Allowlist binds the ACCOUNT actually read and CPI'd (the Task 5
    // ruling); the refusal names §3.9 row 7, where the order path carries
    // the bound.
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

    // --- the §3.13 gates, read on-chain in THIS transaction -------------------
    //
    // Toggle first (a plain policy read, no venue touch). Off is a misuse
    // abort: the permissionless close exists only while the owner armed it
    // (O-3 default off; S-9k).
    require!(policy.auto_close_enabled, GuardianError::ConditionNotMet);

    let tails = trip_close_tails(ctx.remaining_accounts.to_vec())?;

    // D = B − E_now ≥ daily_loss_limit_usd_cents, E_now LIVE through Hawkeye
    // `ViewMargin` (ADR-6). A view failure is the §6 domain refusal
    // (BadReturnData — the order-path landing), named against the row-6
    // check it feeds. No valid baseline means no D: the condition cannot
    // hold, fail closed (StaleBaseline is not §3.13's error set).
    let margin = match hawkeye_view_margin(
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        tails.gti.to_account_info(),
        tails.atb.to_account_info(),
        ctx.accounts.oracle_price_account.to_account_info(),
        ctx.accounts.trader_account.to_account_info(),
    ) {
        Ok(view) => view,
        Err(GuardianError::BadReturnData) => {
            return refuse(
                RefusalReason::BadReturnData,
                check_index::DAILY_LOSS,
                RefusalDetails::default(),
            );
        }
        Err(e) => return Err(anchor_lang::error::Error::from(e)),
    };
    let equity_now_cents = margin_cents(&margin);
    let loss_cents = match policy.baseline.as_ref() {
        Some(baseline) => baseline.equity_usd_cents.saturating_sub(equity_now_cents),
        None => 0,
    };
    require!(
        loss_cents >= policy.daily_loss_limit_usd_cents,
        GuardianError::ConditionNotMet
    );

    // Gates hold: land the close (child frame).
    land_flight_close(
        &ctx,
        tails,
        &authority,
        &caller,
        &policy.owner_wallet,
        authority_bump(&policy),
        slot,
        policy.max_slippage_bp,
    )
}

/// The post-gate close: mark and position reads, ONE band-bounded reduce-only
/// packet, the Flight builder proxy around it, the CPI landing, the honest
/// receipt. A separate function frame — gates + packet + the 18-account CPI
/// slice exceeded the SBF stack cap in one frame (measured: 4104 bytes).
#[allow(clippy::too_many_arguments)]
fn land_flight_close<'a>(
    ctx: &Context<'a, TripClose<'a>>,
    tails: TripCloseTails<'a>,
    authority: &Pubkey,
    caller: &Pubkey,
    owner_wallet: &Pubkey,
    authority_bump_value: u8,
    slot: u64,
    band_bp: u16,
) -> Result<OrderOutcome> {
    let refuse = |reason: RefusalReason,
                  check_index: u8,
                  mut details: RefusalDetails|
     -> Result<OrderOutcome> {
        details.check_index = check_index;
        emit!(Refusal {
            reason,
            agent_key: *caller,
            slot,
            details,
        });
        Ok(OrderOutcome::Refused {
            reason,
            check_index,
        })
    };

    // The mark reference and this market's open position (the §3.9 check-8 /
    // check-7 reads, shared from order.rs). BadReturnData is the §6 domain
    // refusal on this path, exactly as on the order path.
    let bbo = match hawkeye_view_bbo(
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        tails.gti.to_account_info(),
        tails.atb.to_account_info(),
        ctx.accounts.oracle_price_account.to_account_info(),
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
        ctx.accounts.oracle_price_account.to_account_info(),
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
    // ask). A flat account probes with one reduce-only lot; on these binaries
    // the venue REFUSES such a packet (`OrderReduceOnlyIncreaseExposure` — a
    // 1-lot order over a 0-lot position would increase exposure), so the CPI
    // aborts: no state change, no receipt — honest and fail-closed (measured
    // in the fix round; the Task 8 "venue clamp makes it risk-free" reading
    // does not hold for the flat case).
    let close_side = if position.base_lots > 0 {
        RiseSide::Ask
    } else {
        RiseSide::Bid
    };
    let close_lots = position_lots.max(1);

    // §3.13 slippage bound: the ROPE's band shapes the venue packet bound —
    // an always-price-bounded IOC, never an unbounded market order (S-3).
    // §3.13 names no override argument; the deviation the §3.9 check-8
    // refusal compares is 0 by construction here (the expected price IS the
    // mark), so the typed band refusal cannot fire on this path.
    let mark = mark_price_ticks(&bbo);
    let bound_ticks = match close_side {
        RiseSide::Ask => mark.saturating_mul(10_000 - u64::from(band_bp)) / 10_000,
        RiseSide::Bid => mark
            .saturating_mul(u64::from(band_bp) + 10_000)
            .div_ceil(10_000),
    };

    // The inner reduce-only packet (shared with §3.10), then the Flight
    // builder proxy around it (G-3): the registered builder accrues the fee
    // in the fill transaction. The authority PDA signs as the position
    // authority, so the collateral-transfer tail is mandatory (misdeclaring
    // the signer kind fails closed venue-side — the SDK's recorded rule).
    verify_flight_legs(&tails)?;
    let inner_ix = reduce_only_market_order_ix(
        authority,
        &ctx.accounts.trader_account.key(),
        &ctx.accounts.oracle_price_account.key(),
        &ctx.accounts.market.key(),
        &tails.spline.key(),
        &[tails.gti.key()],
        &[tails.atb.key()],
        close_side,
        close_lots,
        bound_ticks,
        slot,
    )?;
    let proxy_params = ProxyInstructionParams::builder()
        .builder_authority(to_rise_pubkey(&tails.builder_authority.key()))
        .builder_trader_account(to_rise_pubkey(&tails.builder_trader_account.key()))
        // The end trader's signer on this path is the authority PDA itself.
        .trader_wallet(to_rise_pubkey(authority))
        .inner_instruction(inner_ix)
        .root_authority(to_rise_pubkey(&tails.exchange_root.key()))
        .build()
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    let proxy_ix = create_proxy_instruction_ix(proxy_params)
        .map(to_anchor_instruction)
        .map_err(|_| error!(GuardianError::AccountMismatch))?;

    // The proxy's meta order: the six Flight accounts, the inner packet's
    // accounts verbatim, then the collateral-transfer tail. The authority PDA
    // signs the inner delegated order with its stored bump.
    let cpi_accounts: &[AccountInfo] = &[
        tails.flight_global_state.to_account_info(),
        ctx.accounts.phoenix_program.to_account_info(),
        tails.builder_authority.to_account_info(),
        tails.builder_trader_account.to_account_info(),
        tails.builder_state.to_account_info(),
        ctx.accounts.authority_pda.to_account_info(),
        ctx.accounts.log_authority.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        ctx.accounts.authority_pda.to_account_info(),
        ctx.accounts.authority_pda.to_account_info(),
        ctx.accounts.trader_account.to_account_info(),
        ctx.accounts.oracle_price_account.to_account_info(),
        tails.gti.to_account_info(),
        tails.atb.to_account_info(),
        ctx.accounts.market.to_account_info(),
        tails.spline.to_account_info(),
        tails.collateral_transfer_authority.to_account_info(),
        tails.permission.to_account_info(),
    ];
    let authority_seeds =
        &[b"authority", owner_wallet.as_ref(), &[authority_bump_value]] as &[&[u8]];
    // ONE attempt: a single CPI, no internal retry loop on any outcome —
    // the keeper's retry policy is SPEC-BE §9's, never the program's.
    anchor_lang::solana_program::program::invoke_signed(
        &proxy_ix,
        cpi_accounts,
        &[authority_seeds],
    )?;

    // S-4 return-data authentication (§7): the proxy forwards the inner
    // order, and the matching-engine response rides back as the last return
    // data. A PRESENT but unauthenticatable response — a foreign program id
    // or undecodable bytes — is the §6 domain refusal `BadReturnData`: the
    // close is treated as NOT PLACED (successful transaction, `Refusal` with
    // the §7 auth step as its check_index, NO `OrderSettled`). ABSENT return
    // data is the venue's own flow on a filled proxy close (the post-fill
    // settlement leg answers empty — vendor-measured), not a forgery: the
    // fill bound genuinely cannot be confirmed there, so the receipt stays
    // honest `unknown` (§7) rather than a refusal that would mark a LANDED
    // close "not placed".
    let response = match match_engine_response_lenient() {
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

    // Receipt (the Task 5→10 handoff, honest at every branch): the
    // authenticated response's executed lots upgrade a decoded close to
    // `filled`; a zero-fill close (venue clamp or band-bound packet) and a
    // response the proxy consumed mid-flow both stay `unknown` — never a
    // guessed `filled` (§7). No state write: the gates read, the close lands,
    // the receipt records where. No §3.13 state transition exists —
    // `trip_state` is never this instruction's business and `updated_slot`
    // stays untouched.
    let filled = response.is_some_and(|r| response_fill_evidence(&r) > 0);
    emit!(OrderSettled {
        policy_pda: ctx.accounts.policy.key(),
        agent_key: *caller,
        market: ctx.accounts.market.key(),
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

/// The Flight builder legs (§3.9's builder-fee account set): the index tails
/// first (gti, atb, spline — the §3.10 order-CPI shape), then the builder
/// authority (pinned to `BUILDER_AUTHORITY`) and its Phoenix trader
/// subaccount, Flight's derived state accounts (passed and re-derived
/// below — the cancel_all precedent), the exchange root authority the
/// permission PDA derives from, and the collateral-transfer permission PDA.
/// Wrong shape is a constraint-failure abort.
struct TripCloseTails<'a> {
    gti: AccountInfo<'a>,
    atb: AccountInfo<'a>,
    spline: AccountInfo<'a>,
    builder_authority: AccountInfo<'a>,
    builder_trader_account: AccountInfo<'a>,
    flight_global_state: AccountInfo<'a>,
    builder_state: AccountInfo<'a>,
    collateral_transfer_authority: AccountInfo<'a>,
    permission: AccountInfo<'a>,
    exchange_root: AccountInfo<'a>,
}

fn trip_close_tails<'a>(remaining: Vec<AccountInfo<'a>>) -> Result<TripCloseTails<'a>> {
    let mut remaining = remaining;
    if remaining.len() != REMAINING_ACCOUNTS {
        return err!(GuardianError::AccountMismatch);
    }
    let permission = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let exchange_root = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let collateral_transfer_authority = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let builder_state = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let flight_global_state = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let builder_trader_account = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let builder_authority = remaining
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
    Ok(TripCloseTails {
        gti,
        atb,
        spline,
        builder_authority,
        builder_trader_account,
        flight_global_state,
        builder_state,
        collateral_transfer_authority,
        permission,
        exchange_root,
    })
}

/// S-5 fail-closed on the builder legs before any CPI: every derived account
/// is re-derived here and a mismatch aborts. The IDENTITY leg is the
/// controller's design ruling (fix round, 2026-12-05): the passed builder
/// authority must EQUAL the program's pinned `BUILDER_AUTHORITY` constant —
/// a permissionless close can never route the auto-close fee to a
/// caller-chosen registered builder.
fn verify_flight_legs(tails: &TripCloseTails) -> Result<()> {
    let builder_authority = to_rise_pubkey(&tails.builder_authority.key());
    // BUILDER IDENTITY (deploy-time pin): the fee recipient is the Guardian's
    // own builder and nobody else.
    require!(
        builder_authority.as_ref() == BUILDER_AUTHORITY.as_ref(),
        GuardianError::AccountMismatch
    );
    // The builder's fee lands in ITS Phoenix trader subaccount (pda 0/0) —
    // the register_builder contract.
    let builder_trader = get_trader_address(&builder_authority, 0, 0);
    require!(
        builder_trader.as_ref() == tails.builder_trader_account.key().as_ref(),
        GuardianError::AccountMismatch
    );
    let global_state =
        get_flight_global_state_address().map_err(|_| error!(GuardianError::AccountMismatch))?;
    require!(
        global_state.as_ref() == tails.flight_global_state.key().as_ref(),
        GuardianError::AccountMismatch
    );
    let builder_state = get_flight_builder_state_address(&builder_authority)
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    require!(
        builder_state.as_ref() == tails.builder_state.key().as_ref(),
        GuardianError::AccountMismatch
    );
    let cta = get_flight_collateral_transfer_authority_address()
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    require!(
        cta.as_ref() == tails.collateral_transfer_authority.key().as_ref(),
        GuardianError::AccountMismatch
    );
    let permission = get_flight_authorized_collateral_transfer_permission_address(&to_rise_pubkey(
        &tails.exchange_root.key(),
    ))
    .map_err(|_| error!(GuardianError::AccountMismatch))?;
    require!(
        permission.as_ref() == tails.permission.key().as_ref(),
        GuardianError::AccountMismatch
    );
    Ok(())
}
