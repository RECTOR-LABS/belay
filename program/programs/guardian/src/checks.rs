//! Rope-bound checks for the `order` path (§3.9 table rows; S-1, S-3).
//!
//! Every function here returns a typed `Err(GuardianError)` value — it never
//! aborts by itself. The `order` handler owns the §7 landing split: the domain
//! outcome set (`UnauthorizedAgent`, `MarketNotAllowed`, `ExposureCapExceeded`,
//! `LeverageCapExceeded`, `SlippageBandExceeded`, `VenueTripwire`, …) is
//! converted into a SUCCESSFUL refusal transaction (`Refusal` event +
//! `Ok(OrderOutcome::Refused)`), while misuse (`NotDelegated`,
//! `AccountMismatch`) propagates as an abort.
//!
//! The signatures below are the Task 6–8 consumption surface (plan-pinned).

use crate::error::GuardianError;
use crate::instructions::trader::trader_seats;
use crate::state::*;
use anchor_lang::prelude::*;

/// Result of the S-1 caller check.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CallerKind {
    Owner,
    Agent,
}

/// §3.9 check 1 (S-1): the signer is the owner wallet or an allowlisted agent.
/// The owner signing `order` is CallerKind::Owner and stays bound by the rope
/// on this path — the owner is never bound only when trading directly on
/// Phoenix outside this instruction (ADR-2).
pub fn ensure_caller(policy: &Policy, signer: &Pubkey) -> Result<CallerKind> {
    if &policy.owner_wallet == signer {
        return Ok(CallerKind::Owner);
    }
    let allowlisted = policy.agents_allowlist[..policy.agents_allowlist_len as usize]
        .iter()
        .any(|agent| agent == signer);
    require!(allowlisted, GuardianError::UnauthorizedAgent);
    Ok(CallerKind::Agent)
}

/// §3.9 check 7, first leg: the market is on the rope's allowlist.
pub fn ensure_market(policy: &Policy, market: &Pubkey) -> Result<()> {
    require!(
        policy.markets().iter().any(|allowed| allowed == market),
        GuardianError::MarketNotAllowed
    );
    Ok(())
}

/// §3.9 check 7, second leg: per-market and total notional headroom against
/// the live margin view (bp of equity). The pinned brief signature carries
/// `market`; per-market aggregation over open positions is the Task 9
/// exposure read, so the market parameter is dropped here — recorded in the
/// task report.
///
/// Current position exposure is not yet summed (Task 9's flight builder owns
/// the per-market exposure read); the caps here bound the order notional
/// itself, fail-closed on a zero/negative equity read.
pub fn ensure_caps(policy: &Policy, margin_view_cents: u64, notional_cents: u64) -> Result<()> {
    require!(margin_view_cents > 0, GuardianError::ExposureCapExceeded);
    let per_market_cap =
        (margin_view_cents as u128 * policy.max_notional_per_market_bp as u128 / 10_000) as u64;
    let total_cap =
        (margin_view_cents as u128 * policy.max_notional_total_bp as u128 / 10_000) as u64;
    require!(
        notional_cents <= per_market_cap,
        GuardianError::ExposureCapExceeded
    );
    require!(
        notional_cents <= total_cap,
        GuardianError::ExposureCapExceeded
    );
    Ok(())
}

/// §3.9 check 7, third leg: POST-fill leverage `L_after ≤ max_leverage`
/// (SPEC-BE §6: never the pre-fill leverage). `post_fill_notional_cents`
/// already includes current exposure plus this order.
pub fn ensure_leverage(
    policy: &Policy,
    post_fill_notional_cents: u64,
    equity_cents: u64,
) -> Result<()> {
    require!(equity_cents > 0, GuardianError::LeverageCapExceeded);
    let leverage_bp = post_fill_notional_cents as u128 * 10_000 / equity_cents as u128;
    require!(
        leverage_bp <= policy.max_leverage as u128 * 10_000,
        GuardianError::LeverageCapExceeded
    );
    Ok(())
}

/// §3.9 check 8 (S-3): `|expected − reference| ≤ max_slippage_bp × reference /
/// 10_000`, or the order is post-only. `reference_price_bp` is the expected
/// price's deviation from the Hawkeye/mark reference in bp (0 for an unpriced
/// market order, whose expected price IS the reference); `max_slippage_bp` is
/// the policy's rope bound.
///
/// Brief-signature note: the pinned two-argument signature carries no rope
/// bound, so the policy's `max_slippage_bp` is passed explicitly here — the
/// only change to the pinned surface, recorded in the task report.
pub fn ensure_price_band(
    order: &OrderArgs,
    reference_price_bp: u64,
    max_slippage_bp: u16,
) -> Result<()> {
    if matches!(order.kind, OrderKind::PostOnly) {
        return Ok(());
    }
    require!(
        reference_price_bp <= max_slippage_bp as u64,
        GuardianError::SlippageBandExceeded
    );
    Ok(())
}

/// §3.9 check 3 (S-5): the trader account's `position_authority` is the
/// policy's authority PDA. A delegation failure is a misuse abort (§6
/// landing split), so this propagates `NotDelegated` instead of a refusal.
pub fn ensure_delegation(trader_account: &UncheckedAccount, authority_pda: &Pubkey) -> Result<()> {
    let seats = trader_seats(trader_account)?;
    require!(
        seats.position_authority == authority_pda.to_bytes(),
        GuardianError::NotDelegated
    );
    Ok(())
}

/// S-11 freshness window (§3.9 row 4; SPEC-BE §6 D-1 default): the promoted
/// pre-midnight snapshot must be at most 60 minutes old. Exactly 3600s still
/// passes — the spec refuses when it is *older than* 60 minutes. Scoped by
/// the 2026-12-05 controller ruling to the OVERNIGHT GUARD only (below).
const BASELINE_MAX_AGE_SECS: i64 = 3_600;

/// §3.9 check 4 (S-11): the baseline is a valid day anchor — the newest
/// PRE-midnight snapshot. Fail-closed (D-1): no snapshot at all, or a
/// post-midnight snapshot sitting in the baseline slot, reads
/// `StaleBaseline`. Risk-increasing orders only — reduce-only paths skip
/// this check entirely (SPEC-BE §5.0) and stay available while stale.
///
/// Freshness is the OVERNIGHT GUARD (controller ruling 2026-12-05, per
/// SPEC-BE §5.4's known-answer rows over the Global-Constraints one-liner):
/// the 60-minute leg applies only inside the first hour of the UTC day,
/// while the promoted pre-midnight snapshot must still be recent. After that
/// hour the promoted baseline serves the whole day — intra-day snapshots are
/// post-midnight and never promote (`record_snapshot`), so re-applying
/// freshness here would refuse every risk-increasing order until the next
/// midnight crossing. Baseline validity still precedes any daily-loss
/// comparison (§5.5 step 4): without a valid baseline `D` is undefined.
pub fn ensure_baseline(policy: &Policy, clock: &Clock) -> Result<()> {
    let baseline = policy
        .baseline
        .as_ref()
        .ok_or(GuardianError::StaleBaseline)?;
    let now = clock.unix_timestamp;
    let day_start = utc_day_start(now);
    // A post-midnight snapshot is NEVER the baseline (Global Constraints);
    // the §3.14 promotion rule keeps this slot pre-midnight — enforce it here
    // against any future writer, too.
    require!(baseline.taken_at < day_start, GuardianError::StaleBaseline);
    if now - day_start <= BASELINE_MAX_AGE_SECS {
        require!(
            now.saturating_sub(baseline.taken_at) <= BASELINE_MAX_AGE_SECS,
            GuardianError::StaleBaseline
        );
    }
    Ok(())
}

/// §3.9 check 6 (S-3, ADR-5): `D = B − E_now < daily_loss_limit_usd_cents`,
/// else `DailyLossLimit`. `D` measures against the policy's promoted baseline
/// — never the newest post-midnight snapshot (never lazily rolled, Global
/// Constraints). Risk-increasing only; a refusal here never closes anything
/// (FR-04 — `trip_close` is Task 9's separate condition-gated instruction, so
/// `auto_close_enabled` plays no part on this path).
///
/// The `None` arm is unreachable on the wired path (check 4 runs first for
/// every risk-increasing order) — fail closed regardless.
pub fn ensure_daily_loss(policy: &Policy, equity_now_cents: u64) -> Result<()> {
    let baseline = policy
        .baseline
        .as_ref()
        .ok_or(GuardianError::DailyLossLimit)?;
    let loss = baseline.equity_usd_cents.saturating_sub(equity_now_cents);
    require!(
        loss < policy.daily_loss_limit_usd_cents,
        GuardianError::DailyLossLimit
    );
    Ok(())
}
