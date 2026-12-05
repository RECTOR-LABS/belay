use crate::checks;
use crate::error::GuardianError;
use crate::events::{ConditionSnapshot, TripBy, TripKind, Tripped};
use crate::instructions::order::load_policy;
use crate::state::*;
use anchor_lang::prelude::*;

/// §3.12 `trip` — the permissionless, condition-gated tripwire (S-2: the
/// kill is never in the permissionless surface). The condition — the §3.9
/// check-5 tripwire breach (oracle stale or diverged) — is read on-chain in
/// THIS transaction off the oracle price account and the market's mark
/// reference; a false condition is a misuse abort (`ConditionNotMet`, S-9c).
/// On success `trip_state → reduce_only` ONLY: the kill state is unreachable
/// through this instruction, and de-risking (reduce-only orders, cancel) stays
/// available afterwards.
#[derive(Accounts)]
pub struct Trip<'info> {
    /// Permissionless (S-2): any signer may trip when the condition holds.
    pub caller: Signer<'info>,

    /// CHECK: decoded and PDA-verified in the handler (`load_policy`).
    #[account(mut)]
    pub policy: UncheckedAccount<'info>,

    /// CHECK: the market's oracle price feed — the delegated price oracle's
    /// entry in Phoenix's perp asset map (the fixture stand-in for the §4
    /// Pyth feed). Phoenix-owned, fixed-size map; structure-checked in the
    /// handler (`tripwire_oracle_entry`), read-only here.
    pub oracle_price_account: UncheckedAccount<'info>,

    /// CHECK: the market's orderbook/config — the mark reference (asset id,
    /// tick size, base-lot decimals). Phoenix-owned; header-checked in the
    /// handler, read-only here.
    pub market_stats: UncheckedAccount<'info>,
}

/// §3.12: reads the tripwire condition on-chain; on a breach flips
/// `trip_state → reduce_only` and lands `Tripped{kind: "reduce_only"}` with
/// the live condition snapshot (real oracle slot/age/divergence — never the
/// zero-fill the owner-path kill uses). Never kills (§3.7 note).
pub fn trip(ctx: Context<Trip>) -> Result<()> {
    let slot = Clock::get()?.slot;
    let mut policy = load_policy(&ctx.accounts.policy)?;

    // The condition first (§3.12 checks): the tripwire state measured NOW, in
    // this transaction. Structure/unavailable aborts propagate (§6 landing
    // split) — a broken oracle account can never trip the policy.
    let reading = checks::read_tripwire(
        &ctx.accounts.oracle_price_account,
        &ctx.accounts.market_stats,
    )?;
    require!(reading.is_breach(), GuardianError::ConditionNotMet);
    // Then the state: a killed policy cannot re-trip (§3.12 "trip_state !=
    // killed").
    require!(
        policy.trip_state != TripState::Killed,
        GuardianError::ConditionNotMet
    );

    // The ONLY state write: reduce_only. The kill stays Owner-only.
    policy.trip_state = TripState::ReduceOnly;
    policy.updated_slot = slot;
    policy.try_serialize(&mut &mut ctx.accounts.policy.try_borrow_mut_data()?[..])?;

    emit!(Tripped {
        kind: TripKind::ReduceOnly,
        condition_snapshot: ConditionSnapshot {
            oracle_slot: reading.oracle_slot,
            oracle_age_slots: reading.oracle_age_slots,
            divergence_bp: reading.divergence_bp,
            by: TripBy::ByCondition,
            slot,
        },
    });
    Ok(())
}
