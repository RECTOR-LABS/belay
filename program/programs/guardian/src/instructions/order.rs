use crate::checks;
use crate::error::GuardianError;
use crate::events::{
    OrderOutcome, OrderSettled, Outcome, Refusal, RefusalDetails, RefusalReason, RiskClass, Side,
    SnapshotWritten,
};
use crate::instructions::trader::{
    global_configuration_bytes, log_authority_bytes, phoenix_id_bytes, to_anchor_instruction,
};
use crate::state::*;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction as AnchorInstruction;

use phoenix_rise::ix::constants::PHOENIX_PROGRAM_ID;
use phoenix_rise::ix::hawkeye::{
    create_hawkeye_view_bbo_ix, create_hawkeye_view_margin_for_asset_ix,
    create_hawkeye_view_margin_ix, decode_hawkeye_return_data, HawkeyeBboViewAccounts,
    HawkeyeTraderViewAccounts, ViewBboReturn, ViewMarginReturn, HAWKEYE_PROGRAM_ID,
};
use phoenix_rise::ix::market_order::{
    create_place_market_order_delegated_ix, MarketOrderDelegatedParams, MarketOrderParams,
};
use phoenix_rise::ix::return_data::{
    decode_matching_engine_cpi_response, MatchingEngineCPIResponse,
};
use phoenix_rise::ix::types::{OrderFlags, Side as RiseSide};

/// solana-pubkey 4.4 type behind the phoenix-rise-ix builders.
use solana_pubkey::Pubkey as RisePubkey;

/// Orderbook (market config) header fixed layout (phoenix-rise-accounts
/// `OrderbookHeader`, `repr(C)` at account offset 0): discriminant u64 |
/// market_status u8 | base_lots_decimals i8 | padding 6 | sequence_number 16 |
/// asset_id u32 | pad 4 | asset_symbol [u8;16] | tick_size u64.
const ORDERBOOK_BASE_LOTS_DECIMALS_OFFSET: usize = 9;
const ORDERBOOK_ASSET_ID_OFFSET: usize = 32;
const ORDERBOOK_TICK_SIZE_OFFSET: usize = 56;
const ORDERBOOK_HEADER_MIN_LEN: usize = ORDERBOOK_TICK_SIZE_OFFSET + 8;

/// `remaining_accounts` layout for this slice (§3.9 "index tails"): one global
/// trader index arena, one active trader buffer arena, then the market's
/// spline collection. All writable (the delegated order CPI writes them).
const REMAINING_ACCOUNTS: usize = 3;

/// §3.9 check indices — the §3.9 table rows a `Refusal.details.check_index`
/// names, so the owner sees exactly which bound fired (S-8, FR-14). The exit
/// paths (§3.10/§3.11) name the same rows: allowlist → row 7, band → row 8.
pub(crate) mod check_index {
    pub const CALLER: u8 = 1;
    pub const KILL_TRIP_STATE: u8 = 2;
    pub const TRIPWIRE: u8 = 5;
    pub const BASELINE: u8 = 4;
    pub const DAILY_LOSS: u8 = 6;
    pub const CAPS: u8 = 7;
    pub const BAND: u8 = 8;
    /// §7's post-CPI return-data authentication (S-4): the first step past the
    /// §3.9 table. No table row fires on a forged response, so the refusal
    /// names the auth step itself, keeping the owner's view exact (S-8).
    pub const RETURN_DATA_AUTH: u8 = 9;
}

#[derive(Accounts)]
pub struct Order<'info> {
    /// Owner or allowlisted agent (S-1); any payer may relay.
    pub signer: Signer<'info>,

    /// CHECK: decoded and PDA-verified in the handler (`load_policy`).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,

    /// CHECK: the `["authority", owner_wallet]` PDA from the decoded policy,
    /// verified in the handler; signs the delegated order CPI, whose account
    /// group passes it writable (the permission-account meta), so clients
    /// must send it writable or every fill aborts.
    #[account(mut)]
    pub authority_pda: UncheckedAccount<'info>,

    /// CHECK: pinned Phoenix program-owned trader account; seats read
    /// byte-wise via `trader_seats` (S-5); Phoenix mutates it in the CPI.
    #[account(mut)]
    pub trader_account: UncheckedAccount<'info>,

    /// The market's orderbook/config account; allowlist-checked in the
    /// handler, header read for lot math, mutated by the order CPI.
    ///
    /// CHECK: allowlist membership + header length checked in the handler.
    #[account(mut)]
    pub market: UncheckedAccount<'info>,

    /// Perp asset map, mutated by the delegated order CPI (Phoenix verifies
    /// its linkage to global configuration itself).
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

/// §3.9 `order` — the program's core instruction. Check chain in the §3.9
/// order (S-1 → delegation → kill/trip_state → baseline → daily-loss →
/// tripwire → market/caps/leverage → band), ALL checks precede any CPI (S-3);
/// a domain refusal lands as a successful transaction with a `Refusal` event
/// and `Ok(OrderOutcome::Refused)` return data, zero state change (§7).
pub fn order<'a>(ctx: Context<'a, Order<'a>>, o: OrderArgs) -> Result<OrderOutcome> {
    let clock = Clock::get()?;
    let slot = clock.slot;
    let mut policy = load_policy(&ctx.accounts.policy)?;
    let authority = load_authority(&policy, &ctx.accounts.authority_pda)?;
    let signer = ctx.accounts.signer.key();

    // Local refusal landing (§7): emit, return the typed outcome, no CPI.
    let refuse = |reason: RefusalReason,
                  check_index: u8,
                  mut details: RefusalDetails|
     -> Result<OrderOutcome> {
        details.check_index = check_index;
        emit!(Refusal {
            reason,
            agent_key: signer,
            slot,
            details,
        });
        Ok(OrderOutcome::Refused {
            reason,
            check_index,
        })
    };

    // Check 1 (S-1): Owner or allowlisted Agent.
    let caller = match checks::ensure_caller(&policy, &signer) {
        Ok(kind) => kind,
        Err(_) => {
            return refuse(
                RefusalReason::UnauthorizedAgent,
                check_index::CALLER,
                RefusalDetails::default(),
            );
        }
    };

    // Check 2 (§5.5 step 2): under `killed` only the OWNER's reduce-only order
    // passes — the kill-state refusal is typed UnauthorizedAgent per §6.
    if policy.trip_state == TripState::Killed
        && (o.risk_class == OrderRiskClass::RiskIncreasing || caller == checks::CallerKind::Agent)
    {
        return refuse(
            RefusalReason::UnauthorizedAgent,
            check_index::KILL_TRIP_STATE,
            RefusalDetails::default(),
        );
    }
    // §3.9 row 2: `reduce_only` trip state refuses risk-increasing.
    if o.risk_class == OrderRiskClass::RiskIncreasing && policy.trip_state == TripState::ReduceOnly
    {
        return refuse(
            RefusalReason::VenueTripwire,
            check_index::KILL_TRIP_STATE,
            RefusalDetails::default(),
        );
    }

    // Check 3 (S-5): the seat is the policy's authority PDA. Misuse abort,
    // not a refusal (§6 landing split).
    checks::ensure_delegation(&ctx.accounts.trader_account, &authority)?;

    // Check 4 (S-11, Task 6): baseline validity — the newest pre-midnight
    // snapshot exists and is ≤ 60 minutes old, else `StaleBaseline` refusal
    // (check_index 4). Risk-increasing only: reduce-only passes under
    // StaleBaseline (SPEC-BE §5.0) and stays available while stale (D-1).
    if o.risk_class == OrderRiskClass::RiskIncreasing
        && checks::ensure_baseline(&policy, &clock).is_err()
    {
        return refuse(
            RefusalReason::StaleBaseline,
            check_index::BASELINE,
            RefusalDetails::default(),
        );
    }

    // Check 5 (FR-06): on-chain tripwire — oracle age ≤ `tripwire_stale_slots`
    // and |oracle − mark|/mark ≤ `tripwire_divergence_bp` (risk-increasing
    // only). The fixture's oracle feed is the delegated price oracle inside
    // the perp asset map (`updateOraclePrices` writes the price + publish
    // slot there; the LiteSVM fixture has no Pyth account), so the §3.9
    // "oracle_price_account" is the map this account set already carries and
    // the "market_stats (mark reference)" math comes from this market's
    // orderbook — no new accounts, no reordering of the check chain. A breach
    // is §7's ONE state-writing refusal: `trip_state → reduce_only` inside
    // this successful transaction, then the typed refusal lands with the
    // honest oracle context. Structure failures (`AccountMismatch`,
    // `OraclePriceUnavailable`) abort per the §6 landing split — the `?` on
    // the read — and never trip the policy.
    if o.risk_class == OrderRiskClass::RiskIncreasing {
        let reading = checks::read_tripwire(&ctx.accounts.perp_asset_map, &ctx.accounts.market)?;
        if checks::ensure_tripwire(
            &ctx.accounts.perp_asset_map,
            reading.mark_price_bp,
            &ctx.accounts.market,
        )
        .is_err()
        {
            policy.trip_state = TripState::ReduceOnly;
            policy.updated_slot = slot;
            policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;
            return refuse(
                RefusalReason::VenueTripwire,
                check_index::TRIPWIRE,
                RefusalDetails {
                    oracle_age_slots: Some(reading.oracle_age_slots),
                    divergence_bp: Some(reading.divergence_bp),
                    ..RefusalDetails::default()
                },
            );
        }
    }

    // Check 6 fires at its canonical §3.9 position (row 6, before every row-7
    // check) at the E_now site below — the same Hawkeye margin read the D-2
    // order_path snapshot records (S-11: one read, snapshot and check).

    let tails = tail_accounts(ctx.remaining_accounts.to_vec())?;
    // E_now via Hawkeye `ViewMargin` (§3.14): the single equity read the
    // daily-loss (check 6), caps and leverage checks share.
    let margin = match hawkeye_view_margin(
        ctx.accounts.phoenix_program.to_account_info(),
        ctx.accounts.global_configuration.to_account_info(),
        tails.gti.to_account_info(),
        tails.atb.to_account_info(),
        ctx.accounts.perp_asset_map.to_account_info(),
        ctx.accounts.trader_account.to_account_info(),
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
    let equity_cents = margin_cents(&margin);

    // Check 6 (S-3/ADR-5): `D = B − E_now < daily_loss_limit_usd_cents`, else
    // `DailyLossLimit` refusal (check_index 6); risk-increasing only. E_now is
    // the read the D-2 order_path snapshot records before the CPI; a
    // DailyLossLimit refusal never closes anything (FR-04).
    if o.risk_class == OrderRiskClass::RiskIncreasing
        && checks::ensure_daily_loss(&policy, equity_cents).is_err()
    {
        return refuse(
            RefusalReason::DailyLossLimit,
            check_index::DAILY_LOSS,
            RefusalDetails::default(),
        );
    }

    // Check 7, leg 1: market allowlist. Bind the ACCOUNT actually read and
    // CPI'd, never the caller-supplied argument.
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

    // Check 7, legs 2–3: exposure caps, then POST-fill leverage.
    if checks::ensure_caps(&policy, equity_cents, o.notional_usd_cents).is_err() {
        return refuse(
            RefusalReason::ExposureCapExceeded,
            check_index::CAPS,
            RefusalDetails {
                market: Some(traded_market),
                notional_usd_cents: Some(o.notional_usd_cents),
                ..RefusalDetails::default()
            },
        );
    }

    // Check 8 reference read first: the mark price also denominates the
    // POST-fill notional (check 7, leg 3).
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
    let (reference_bp, price_qpb) = mark_reference(&ctx.accounts.market.to_account_info(), &bbo)?;

    // Check 7, leg 3: POST-fill leverage — current market exposure (this
    // market's open position at the mark) plus this order, never the pre-fill
    // leverage alone (SPEC-BE §6).
    let asset_id = orderbook_asset_id(&ctx.accounts.market.to_account_info())?;
    let position = match hawkeye_view_margin_for_asset(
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
    // POST-fill notional: risk-increasing ADDS exposure; reduce-only LOWERS
    // it (the venue's ReduceOnly flag clamps the fill), so de-risking trims
    // must pass at/above the cap — never `position + order` for reduce-only.
    let position_cents = position_notional_cents(&position, price_qpb);
    let post_fill_notional_cents = match o.risk_class {
        OrderRiskClass::ReduceOnly => position_cents.saturating_sub(o.notional_usd_cents),
        OrderRiskClass::RiskIncreasing => position_cents.saturating_add(o.notional_usd_cents),
    };
    if checks::ensure_leverage(&policy, post_fill_notional_cents, equity_cents).is_err() {
        return refuse(
            RefusalReason::LeverageCapExceeded,
            check_index::CAPS,
            RefusalDetails {
                market: Some(traded_market),
                notional_usd_cents: Some(post_fill_notional_cents),
                ..RefusalDetails::default()
            },
        );
    }

    let expected_bp = o.limit_price_q64.unwrap_or(reference_bp);
    let deviation_bp = ((expected_bp as i128 - reference_bp as i128).unsigned_abs() as u128
        * 10_000
        / reference_bp.max(1) as u128) as u64;
    if checks::ensure_price_band(&o, deviation_bp, policy.max_slippage_bp).is_err() {
        return refuse(
            RefusalReason::SlippageBandExceeded,
            check_index::BAND,
            RefusalDetails {
                market: Some(traded_market),
                expected: Some(expected_bp),
                reference: Some(reference_bp),
                ..RefusalDetails::default()
            },
        );
    }

    // Venue-side order bound (S-3): the IOC packet always carries a price
    // bound — Market: mark ± the rope band; Limit: the client's limit price
    // (fills only within it; `PlaceLimitOrderDelegated` does not exist in
    // phoenix-rise-ix 0.17, so a resting limit is NOT expressible here —
    // recorded in the task report). PostOnly cannot be expressed by the
    // delegated market-order packet at all: aborting is the honest landing.
    let bound_ticks = match o.kind {
        OrderKind::PostOnly => return err!(GuardianError::InvalidLimitArgs),
        OrderKind::Market => match o.side {
            OrderSide::Long => mark_price_ticks(&bbo)
                .saturating_mul(u64::from(policy.max_slippage_bp) + 10_000)
                .div_ceil(10_000),
            OrderSide::Short => {
                mark_price_ticks(&bbo).saturating_mul(10_000 - u64::from(policy.max_slippage_bp))
                    / 10_000
            }
        },
        OrderKind::Limit => limit_price_q64_to_ticks(
            o.limit_price_q64
                .ok_or_else(|| error!(GuardianError::InvalidLimitArgs))?,
            o.side,
            &ctx.accounts.market.to_account_info(),
        )?,
    };

    // All checks passed — record the D-2 order_path snapshot (the same E_now
    // read check 6 measured, S-11) and persist the policy, then CPI into
    // Phoenix through the pinned typed contexts (§3.9 effect). The write rides
    // the CPI path only: a refusal lands with zero state change (§7), and an
    // abort rolls the write back with the transaction.
    let written = policy.record_snapshot(
        equity_cents,
        clock.unix_timestamp,
        slot,
        SnapshotWriter::OrderPath,
    );
    policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;
    emit!(SnapshotWritten {
        equity_usd_cents: written.equity_usd_cents,
        taken_at: written.taken_at,
        slot: written.slot,
        writer: written.writer,
    });

    // The authority PDA signs with its stored bump.
    let order_ix = place_market_order_delegated_ix(
        &authority,
        &ctx.accounts.trader_account.key(),
        &ctx.accounts.perp_asset_map.key(),
        &ctx.accounts.market.key(),
        &tails.spline.key(),
        &[tails.gti.key()],
        &[tails.atb.key()],
        &o,
        bound_ticks,
        price_qpb,
        slot,
    )?;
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
        &order_ix,
        &cpi_accounts,
        &[authority_seeds],
    )?;

    // S-4 return-data authentication (§7): decode the matching-engine response
    // and verify its program id against the pinned matching engine. Any
    // failure is the §6 domain refusal `BadReturnData`: the order is treated
    // as NOT PLACED — a successful transaction carrying `Refusal` with the §7
    // auth step as its check_index (the first step past the §3.9 table) and
    // NO `OrderSettled`; every post-order read stays on the accounts (the
    // trader account, the Hawkeye views), never on unverified return data.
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
    // Receipt upgrade (the Task 5→10 handoff): the authenticated response's
    // executed lots ARE the fill evidence, so `filled` is no longer a guess
    // (§5). A zero-fill IOC lands `unknown`: the auth data shows no fill and
    // the closed §5 outcome set has no `unfilled` variant — never a guessed
    // `filled` either way.
    let filled = response_fill_evidence(&response) > 0;
    emit!(OrderSettled {
        policy_pda: ctx.accounts.policy.key(),
        agent_key: signer,
        market: traded_market,
        side: match o.side {
            OrderSide::Long => Side::Long,
            OrderSide::Short => Side::Short,
        },
        notional_usd_cents: o.notional_usd_cents,
        risk_class: match o.risk_class {
            OrderRiskClass::RiskIncreasing => RiskClass::RiskIncreasing,
            OrderRiskClass::ReduceOnly => RiskClass::ReduceOnly,
        },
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

// --- policy loading ----------------------------------------------------------

/// Decodes and PDA-verifies the policy record (§4). Constraint failures are
/// misuse aborts. Shared with `snapshot_equity` (§3.14), which re-runs the
/// same decode + PDA verification without any owner guard (permissionless).
pub(crate) fn load_policy(info: &UncheckedAccount) -> Result<Policy> {
    use anchor_lang::AccountDeserialize;
    require!(info.owner == &crate::ID, GuardianError::AccountMismatch);
    let policy = Policy::try_deserialize(&mut &info.try_borrow_data()?[..])?;
    let (derived, _) =
        Pubkey::find_program_address(&[b"policy", policy.owner_wallet.as_ref()], &crate::ID);
    require!(derived == info.key(), GuardianError::AccountMismatch);
    Ok(policy)
}

/// Verifies the authority PDA against the policy's owner (§4); returns the key.
/// Shared with the exit paths (§3.10/§3.11), whose CPIs the same PDA signs.
pub(crate) fn load_authority(policy: &Policy, info: &UncheckedAccount) -> Result<Pubkey> {
    let (derived, _) =
        Pubkey::find_program_address(&[b"authority", policy.owner_wallet.as_ref()], &crate::ID);
    require!(derived == info.key(), GuardianError::AccountMismatch);
    Ok(derived)
}

pub(crate) fn authority_bump(policy: &Policy) -> u8 {
    policy.bumps[1]
}

// --- remaining accounts ------------------------------------------------------

pub(crate) struct Tails<'a> {
    pub(crate) gti: AccountInfo<'a>,
    pub(crate) atb: AccountInfo<'a>,
    pub(crate) spline: AccountInfo<'a>,
}

/// Unwraps the fixed index-tail layout (one gti arena, one atb arena, spline).
/// Wrong shape is a constraint-failure abort. Shared with `reduce_only_close`
/// (§3.10), whose order-CPI account set carries the same three tails.
pub(crate) fn tail_accounts<'a>(remaining: Vec<AccountInfo<'a>>) -> Result<Tails<'a>> {
    let mut remaining = remaining;
    if remaining.len() != REMAINING_ACCOUNTS {
        return err!(GuardianError::AccountMismatch);
    }
    let spline = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let atb = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let gti = remaining
        .pop()
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    Ok(Tails { gti, atb, spline })
}

// --- Hawkeye views (§3.14, §3.9 check 8) --------------------------------------

/// CPIs Hawkeye `ViewMargin` and decodes the return. S-4: the return-data
/// program id must be the pinned Hawkeye id and the payload must decode
/// (`decode_return` — the view leg of the §7 authentication). No anchor
/// CpiContext across the pubkey major boundary — the instruction
/// moves field-by-field like the DelegateTrader bridge in `trader.rs`. Shared
/// with `snapshot_equity` (§3.14), which reads equity the same way.
pub(crate) fn hawkeye_view_margin<'a>(
    phoenix_program: AccountInfo<'a>,
    global_config: AccountInfo<'a>,
    gti: AccountInfo<'a>,
    atb: AccountInfo<'a>,
    perp_asset_map: AccountInfo<'a>,
    trader_account: AccountInfo<'a>,
) -> std::result::Result<ViewMarginReturn, GuardianError> {
    let ix = to_anchor_instruction(create_hawkeye_view_margin_ix(HawkeyeTraderViewAccounts {
        phoenix_program_id: *PHOENIX_PROGRAM_ID,
        global_config: to_rise(&global_config.key()),
        global_trader_index: vec![to_rise(&gti.key())],
        active_trader_buffer: vec![to_rise(&atb.key())],
        perp_asset_map: to_rise(&perp_asset_map.key()),
        trader: to_rise(&trader_account.key()),
    }));
    anchor_lang::solana_program::program::invoke(
        &ix,
        &[
            phoenix_program,
            global_config,
            gti,
            atb,
            perp_asset_map,
            trader_account,
        ],
    )
    .map_err(|_| GuardianError::AccountMismatch)?;
    decode_return(|kind| match kind {
        phoenix_rise::ix::hawkeye::HawkeyeReturnData::Margin(view) => Some(Ok(view)),
        _ => None,
    })
}

/// CPIs Hawkeye `ViewBbo` for the market's mark reference (§3.9 check 8).
pub(crate) fn hawkeye_view_bbo<'a>(
    phoenix_program: AccountInfo<'a>,
    global_config: AccountInfo<'a>,
    gti: AccountInfo<'a>,
    atb: AccountInfo<'a>,
    perp_asset_map: AccountInfo<'a>,
    orderbook: AccountInfo<'a>,
    spline: AccountInfo<'a>,
) -> std::result::Result<ViewBboReturn, GuardianError> {
    let ix = to_anchor_instruction(create_hawkeye_view_bbo_ix(HawkeyeBboViewAccounts {
        phoenix_program_id: *PHOENIX_PROGRAM_ID,
        global_config: to_rise(&global_config.key()),
        global_trader_index: vec![to_rise(&gti.key())],
        active_trader_buffer: vec![to_rise(&atb.key())],
        perp_asset_map: to_rise(&perp_asset_map.key()),
        orderbook: to_rise(&orderbook.key()),
        spline_collection: to_rise(&spline.key()),
    }));
    anchor_lang::solana_program::program::invoke(
        &ix,
        &[
            phoenix_program,
            global_config,
            gti,
            atb,
            perp_asset_map,
            orderbook,
            spline,
        ],
    )
    .map_err(|_| GuardianError::AccountMismatch)?;
    decode_return(|kind| match kind {
        phoenix_rise::ix::hawkeye::HawkeyeReturnData::Bbo(view) => Some(Ok(view)),
        _ => None,
    })
}

/// Reads the LAST CPI's return data and decodes it as the expected Hawkeye
/// view (S-4: program id must be the pinned Hawkeye id).
fn decode_return<T>(
    pick: impl Fn(
        phoenix_rise::ix::hawkeye::HawkeyeReturnData,
    ) -> Option<std::result::Result<T, GuardianError>>,
) -> std::result::Result<T, GuardianError> {
    let (pid, data) = match anchor_lang::solana_program::program::get_return_data() {
        Some(pair) => pair,
        None => return Err(GuardianError::BadReturnData),
    };
    if pid.as_ref() != HAWKEYE_PROGRAM_ID.as_ref() {
        return Err(GuardianError::BadReturnData);
    }
    match decode_hawkeye_return_data(&data) {
        Ok(kind) => pick(kind).unwrap_or(Err(GuardianError::BadReturnData)),
        Err(_) => Err(GuardianError::BadReturnData),
    }
}

// --- S-4 return-data authentication (§7, Task 10) ------------------------------

/// Authenticates a CPI response as the matching engine's (S-4, §7): the
/// return-data program id must equal the id pinned for the ORDER CPI —
/// Phoenix eternal, whose delegated-order entrypoint authors the response
/// (the Hawkeye view CPIs pin the Hawkeye id the same way in `decode_return`;
/// the task-10 ruling of record: vendor-measured post-CPI return data is
/// Phoenix-authored) — and the payload must decode as a
/// `MatchingEngineCPIResponse`. Decode failure OR a foreign program id is
/// `BadReturnData`; fail-closed either way. Pure — both CPI sites (`order`
/// §3.9, `trip_close` §3.13) share the exact rule.
pub(crate) fn authenticate_return_data(
    return_pid: &Pubkey,
    data: &[u8],
) -> std::result::Result<MatchingEngineCPIResponse, GuardianError> {
    if return_pid.as_ref() != PHOENIX_PROGRAM_ID.as_ref() {
        return Err(GuardianError::BadReturnData);
    }
    decode_matching_engine_cpi_response(data).map_err(|_| GuardianError::BadReturnData)
}

/// Reads the LAST CPI's return data and authenticates it (S-4, §7). Absent
/// return data is `BadReturnData` — fail-closed: nothing to authenticate,
/// nothing to trust. The direct order CPI's own flow always leaves the
/// response (vendor-measured), so absence is anomalous on this path.
pub(crate) fn match_engine_response(
) -> std::result::Result<MatchingEngineCPIResponse, GuardianError> {
    match anchor_lang::solana_program::program::get_return_data() {
        Some((return_pid, data)) => authenticate_return_data(&return_pid, &data),
        None => Err(GuardianError::BadReturnData),
    }
}

/// The proxy-path variant (§3.13): `Ok(None)` when the CPI left no return
/// data at all. The Flight builder proxy's post-fill settlement leg consumes
/// the inner response mid-flow (vendor-measured on the real binaries: the
/// fill path's last venue leg answers empty), which is an unconfirmable
/// bound — §7's honest `unknown` — not a forgery; a refusal there would mark
/// a LANDED close "not placed". A PRESENT response is fully authenticated:
/// `Err(BadReturnData)` on a foreign program id or undecodable bytes.
pub(crate) fn match_engine_response_lenient(
) -> std::result::Result<Option<MatchingEngineCPIResponse>, GuardianError> {
    match anchor_lang::solana_program::program::get_return_data() {
        Some((return_pid, data)) => authenticate_return_data(&return_pid, &data).map(Some),
        None => Ok(None),
    }
}

/// The authenticated response's executed-lot evidence: any base or quote lot
/// that moved in the fill. IOC delegated orders never rest (A1 — the vendor
/// flags hardcode IOC), so `*_posted` is always zero and carries no evidence.
pub(crate) fn response_fill_evidence(response: &MatchingEngineCPIResponse) -> u64 {
    response
        .num_base_lots_in
        .saturating_add(response.num_base_lots_out)
        .saturating_add(response.num_quote_lots_in)
        .saturating_add(response.num_quote_lots_out)
}

/// Quote-lot → cent conversion (contract §4 units): one quote lot is
/// $0.000001 (QUOTE_LOT_DECIMALS 6, phoenix-rise-math), so cents = lots/10_000.
/// A negative effective collateral reads as zero and fails closed downstream
/// (`ensure_caps`). Shared with `snapshot_equity` (§3.14).
pub(crate) fn margin_cents(margin: &ViewMarginReturn) -> u64 {
    if margin.effective_collateral_quote_lots <= 0 {
        return 0;
    }
    (margin.effective_collateral_quote_lots as u128 / 10_000) as u64
}

/// CPIs Hawkeye `ViewMarginForAsset` for this market's open position (the
/// current exposure leg of the POST-fill leverage check). Same S-4 auth.
pub(crate) fn hawkeye_view_margin_for_asset<'a>(
    phoenix_program: AccountInfo<'a>,
    global_config: AccountInfo<'a>,
    gti: AccountInfo<'a>,
    atb: AccountInfo<'a>,
    perp_asset_map: AccountInfo<'a>,
    trader_account: AccountInfo<'a>,
    asset_id: u32,
) -> std::result::Result<phoenix_rise::ix::hawkeye::ViewAssetReturn, GuardianError> {
    let ix = to_anchor_instruction(create_hawkeye_view_margin_for_asset_ix(
        HawkeyeTraderViewAccounts {
            phoenix_program_id: *PHOENIX_PROGRAM_ID,
            global_config: to_rise(&global_config.key()),
            global_trader_index: vec![to_rise(&gti.key())],
            active_trader_buffer: vec![to_rise(&atb.key())],
            perp_asset_map: to_rise(&perp_asset_map.key()),
            trader: to_rise(&trader_account.key()),
        },
        asset_id,
    ));
    anchor_lang::solana_program::program::invoke(
        &ix,
        &[
            phoenix_program,
            global_config,
            gti,
            atb,
            perp_asset_map,
            trader_account,
        ],
    )
    .map_err(|_| GuardianError::AccountMismatch)?;
    decode_return(|kind| match kind {
        phoenix_rise::ix::hawkeye::HawkeyeReturnData::Asset(view) => Some(Ok(view)),
        _ => None,
    })
}

/// Current notional of this market's open position at the mark price, in
/// USD cents: |base_lots| × quote lots per base LOT (micro-USD per lot).
/// Shared with `reduce_only_close` (§3.10), whose receipt carries the closed
/// position's notional.
pub(crate) fn position_notional_cents(
    position: &phoenix_rise::ix::hawkeye::ViewAssetReturn,
    price_qpb: u64,
) -> u64 {
    let lots = position.base_lots.unsigned_abs() as u128;
    let micro_usd = lots.checked_mul(price_qpb as u128).unwrap_or(u128::MAX);
    (micro_usd / 10_000).min(u64::MAX as u128) as u64
}

/// Reads the market's `asset_id` from the orderbook header (offset 32) — the
/// perp asset map entry selector the FR-06 tripwire shares (checks.rs).
pub(crate) fn orderbook_asset_id(
    orderbook: &AccountInfo,
) -> std::result::Result<u32, GuardianError> {
    let data = orderbook
        .try_borrow_data()
        .map_err(|_| GuardianError::AccountMismatch)?;
    if data.len() < ORDERBOOK_HEADER_MIN_LEN {
        return Err(GuardianError::AccountMismatch);
    }
    let mut bytes = [0u8; 4];
    bytes.copy_from_slice(&data[ORDERBOOK_ASSET_ID_OFFSET..ORDERBOOK_ASSET_ID_OFFSET + 4]);
    Ok(u32::from_le_bytes(bytes))
}

// --- price math ---------------------------------------------------------------

/// Reads the orderbook header's price fields (base-lot decimals, tick size).
/// Wrong owner or a short header is a constraint-failure abort.
fn orderbook_price_header(
    orderbook: &AccountInfo,
) -> std::result::Result<(i8, u64), GuardianError> {
    let data = orderbook
        .try_borrow_data()
        .map_err(|_| GuardianError::AccountMismatch)?;
    if data.len() < ORDERBOOK_HEADER_MIN_LEN
        || orderbook.owner.as_ref() != phoenix_id_bytes().as_ref()
    {
        return Err(GuardianError::AccountMismatch);
    }
    let base_lots_decimals = data[ORDERBOOK_BASE_LOTS_DECIMALS_OFFSET] as i8;
    let mut tick_bytes = [0u8; 8];
    tick_bytes.copy_from_slice(&data[ORDERBOOK_TICK_SIZE_OFFSET..ORDERBOOK_TICK_SIZE_OFFSET + 8]);
    Ok((base_lots_decimals, u64::from_le_bytes(tick_bytes)))
}

/// ticks → price-bp given the header fields (1 bp = $0.0001, so SOL at
/// $150.00 reads 1_500_000): ticks × tick_size = quote lots per base LOT,
/// × 10^base_lots_decimals = micro-USD per base unit, ÷ 100 = price-bp.
/// THE conversion for every mark/oracle price in this program — the §3.9
/// check-8 mark reference and the FR-06 tripwire (checks.rs) share it.
fn ticks_to_reference_bp(
    base_lots_decimals: i8,
    tick_size: u64,
    ticks: u64,
) -> std::result::Result<u64, GuardianError> {
    let price_qpb = match ticks.checked_mul(tick_size) {
        Some(qpb) if qpb > 0 => qpb,
        _ => return Err(GuardianError::AccountMismatch),
    };
    let scale = match 10u128.checked_pow(base_lots_decimals.clamp(0, 18) as u32) {
        Some(scale) => scale,
        None => return Err(GuardianError::AccountMismatch),
    };
    Ok(((price_qpb as u128 * scale / 100) as u64).max(1))
}

/// ticks → price-bp off an orderbook header; the FR-06 tripwire's shared
/// conversion (checks.rs `read_tripwire`/`ensure_tripwire`).
pub(crate) fn reference_bp_from_ticks(
    orderbook: &AccountInfo,
    ticks: u64,
) -> std::result::Result<u64, GuardianError> {
    let (base_lots_decimals, tick_size) = orderbook_price_header(orderbook)?;
    ticks_to_reference_bp(base_lots_decimals, tick_size, ticks)
}

/// Mark reference for check 8, from the Hawkeye mark price ticks and the
/// market config header. Returns `(reference_price_bp, quote_lots_per_base_lot)`;
/// price-bp units: 1 bp = $0.0001 (so SOL at $150.00 reads 1_500_000).
/// Shared with `reduce_only_close` (§3.10), whose venue packet is bounded off
/// the same mark.
pub(crate) fn mark_reference(
    orderbook: &AccountInfo,
    bbo: &ViewBboReturn,
) -> std::result::Result<(u64, u64), GuardianError> {
    let (base_lots_decimals, tick_size) = orderbook_price_header(orderbook)?;
    let price_qpb = match mark_price_ticks(bbo).checked_mul(tick_size) {
        Some(qpb) if qpb > 0 => qpb,
        _ => return Err(GuardianError::AccountMismatch),
    };
    Ok((
        ticks_to_reference_bp(base_lots_decimals, tick_size, mark_price_ticks(bbo))?,
        price_qpb,
    ))
}

/// Hawkeye `ViewBbo` mark ticks — the same field the §3.14 oracle reference
/// uses; shared so the §3.10 close's venue packet is bounded off the same
/// mark the §3.9 check-8 reference uses.
pub(crate) fn mark_price_ticks(bbo: &ViewBboReturn) -> u64 {
    bbo.mark_price_ticks
}

/// Converts the client's `limit_price_q64` (price-bp units) into orderbook
/// ticks: micro per base unit = bp × 100; per base lot = ÷10^decimals;
/// ticks = ÷tick_size. Rounding is side-aware: bids floor (never bid above
/// the stated limit), asks ceil (never sell below it) — a single global floor
/// would let a sell fill up to one tick below the client's limit.
fn limit_price_q64_to_ticks(
    limit_bp: u64,
    side: OrderSide,
    orderbook: &AccountInfo,
) -> std::result::Result<u64, GuardianError> {
    let data = orderbook
        .try_borrow_data()
        .map_err(|_| GuardianError::AccountMismatch)?;
    if data.len() < ORDERBOOK_HEADER_MIN_LEN {
        return Err(GuardianError::AccountMismatch);
    }
    let base_lots_decimals = data[ORDERBOOK_BASE_LOTS_DECIMALS_OFFSET] as i8;
    let mut tick_bytes = [0u8; 8];
    tick_bytes.copy_from_slice(&data[ORDERBOOK_TICK_SIZE_OFFSET..ORDERBOOK_TICK_SIZE_OFFSET + 8]);
    let tick_size = u64::from_le_bytes(tick_bytes).max(1);
    let scale = 10u128
        .checked_pow(base_lots_decimals.clamp(0, 18) as u32)
        .ok_or(GuardianError::AccountMismatch)?;
    let quote_lots = limit_bp as u128 * 100 / scale;
    let ticks = if matches!(side, OrderSide::Short) {
        quote_lots.div_ceil(tick_size as u128)
    } else {
        quote_lots / tick_size as u128
    };
    u64::try_from(ticks).map_err(|_| GuardianError::AccountMismatch)
}

// --- Phoenix order CPI --------------------------------------------------------

/// Builds the Phoenix `PlaceMarketOrderDelegated` instruction (phoenix-rise-ix
/// typed builder, same byte-level bridge as `trader.rs`).
#[allow(clippy::too_many_arguments)]
fn place_market_order_delegated_ix(
    authority: &Pubkey,
    trader_account: &Pubkey,
    perp_asset_map: &Pubkey,
    orderbook: &Pubkey,
    spline_collection: &Pubkey,
    global_trader_index: &[Pubkey],
    active_trader_buffer: &[Pubkey],
    o: &OrderArgs,
    bound_ticks: u64,
    price_qpb: u64,
    slot: u64,
) -> Result<AnchorInstruction> {
    // Notional cents → quote lots (micro-USD) → base lots at the mark price.
    let notional_quote_lots = (o.notional_usd_cents as u128)
        .checked_mul(10_000)
        .ok_or_else(|| error!(GuardianError::AccountMismatch))?;
    let num_base_lots = (notional_quote_lots / price_qpb.max(1) as u128) as u64;
    let market_order = MarketOrderParams::builder()
        .trader(to_rise(authority))
        .trader_account(to_rise(trader_account))
        .perp_asset_map(to_rise(perp_asset_map))
        .orderbook(to_rise(orderbook))
        .spline_collection(to_rise(spline_collection))
        .global_trader_index(global_trader_index.iter().map(|k| to_rise(k)).collect())
        .active_trader_buffer(active_trader_buffer.iter().map(|k| to_rise(k)).collect())
        .side(match o.side {
            OrderSide::Long => RiseSide::Bid,
            OrderSide::Short => RiseSide::Ask,
        })
        // S-3: the IOC packet is ALWAYS price-bounded (Market: mark ± rope
        // band; Limit: the client limit) — never an unbounded market order.
        .price_in_ticks(bound_ticks)
        .num_base_lots(num_base_lots)
        .min_base_lots_to_fill(0)
        .min_quote_lots_to_fill(0)
        .client_order_id(slot as u128)
        .order_flags(match o.risk_class {
            OrderRiskClass::ReduceOnly => OrderFlags::ReduceOnly,
            OrderRiskClass::RiskIncreasing => OrderFlags::None,
        })
        .cancel_existing(false)
        .build()
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    let params = MarketOrderDelegatedParams::builder()
        .market_order(market_order)
        // The authority PDA IS the primary position authority, so the
        // permission account is the same key (phoenix-rise-ix builder docs).
        .trader_wallet(to_rise(authority))
        .permission_account(to_rise(authority))
        .build()
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    create_place_market_order_delegated_ix(params)
        .map(to_anchor_instruction)
        .map_err(|_| error!(GuardianError::AccountMismatch))
}

// --- pubkey bridge ------------------------------------------------------------

/// Byte-level conversion: anchor prelude `Pubkey` (solana-pubkey 3.0) into the
/// 4.4 `Pubkey` the instruction metas carry. Never a transmute.
fn to_rise(pk: &Pubkey) -> RisePubkey {
    RisePubkey::new_from_array(pk.to_bytes())
}
