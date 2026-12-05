use anchor_lang::prelude::*;

declare_id!("3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu");

pub mod checks;
pub mod error;
pub mod events;
pub mod instructions;
pub mod state;

// #[program]'s generated `accounts` mod re-exports the client-account modules
// via `crate::` paths; keep them (crate-visibly) at the root. The Context
// structs reach the program module through `use super::*`.
use instructions::add_agent::__client_accounts_add_agent;
use instructions::cancel_all::__client_accounts_cancel_all;
use instructions::create_policy_and_delegate::__client_accounts_create_policy_and_delegate;
use instructions::kill::__client_accounts_kill;
use instructions::order::__client_accounts_order;
use instructions::rearm::__client_accounts_rearm;
use instructions::reduce_only_close::__client_accounts_reduce_only_close;
use instructions::revoke_agent::__client_accounts_revoke_agent;
use instructions::revoke_delegation::__client_accounts_revoke_delegation;
use instructions::set_auto_close::__client_accounts_set_auto_close;
use instructions::set_limits::__client_accounts_set_limits;
use instructions::snapshot_equity::__client_accounts_snapshot_equity;
use instructions::trip::__client_accounts_trip;
use instructions::trip_close::__client_accounts_trip_close;
use instructions::{
    AddAgent, CancelAll, CreatePolicyAndDelegate, Kill, Order, Rearm, ReduceOnlyClose, RevokeAgent,
    RevokeDelegation, SetAutoClose, SetLimits, SnapshotEquity, Trip, TripClose,
};
use state::RopeArgs;

#[program]
pub mod guardian {
    use super::*;

    /// G-1: create the owner's policy and delegate the trader seat atomically (§3.1).
    pub fn create_policy_and_delegate(
        ctx: Context<CreatePolicyAndDelegate>,
        rope: RopeArgs,
    ) -> Result<()> {
        instructions::create_policy_and_delegate::create_policy_and_delegate(ctx, rope)
    }

    /// G-4: one-transaction unset of the delegation, back to the wallet (§3.8).
    pub fn revoke_delegation(ctx: Context<RevokeDelegation>) -> Result<()> {
        instructions::revoke_delegation::revoke_delegation(ctx)
    }

    /// Owner-only rope overwrite; never lifts `trip_state` (§3.2).
    pub fn set_limits(ctx: Context<SetLimits>, rope: RopeArgs) -> Result<()> {
        instructions::set_limits::set_limits(ctx, rope)
    }

    /// Owner-only agent allowlist append (§3.3).
    pub fn add_agent(ctx: Context<AddAgent>, agent_key: Pubkey) -> Result<()> {
        instructions::add_agent::add_agent(ctx, agent_key)
    }

    /// Owner-only agent removal (§3.4).
    pub fn revoke_agent(ctx: Context<RevokeAgent>, agent_key: Pubkey) -> Result<()> {
        instructions::revoke_agent::revoke_agent(ctx, agent_key)
    }

    /// Owner-only auto-close toggle gating `trip_close` (§3.5).
    pub fn set_auto_close(ctx: Context<SetAutoClose>, enabled: bool) -> Result<()> {
        instructions::set_auto_close::set_auto_close(ctx, enabled)
    }

    /// Owner-only rearm, `killed|reduce_only → armed` (§3.6).
    pub fn rearm(ctx: Context<Rearm>) -> Result<()> {
        instructions::rearm::rearm(ctx)
    }

    /// Owner-only kill — the S-2 amendment: never permissionless (§3.7).
    pub fn kill(ctx: Context<Kill>) -> Result<()> {
        instructions::kill::kill(ctx)
    }

    /// §3.9 `order`: caller auth (S-1) + rope bounds (S-3) + delegated Phoenix
    /// order CPI. Domain refusals land as successful transactions (§7).
    pub fn order<'info>(
        ctx: Context<'info, Order<'info>>,
        o: state::OrderArgs,
    ) -> Result<events::OrderOutcome> {
        instructions::order::order(ctx, o)
    }

    /// §3.12 `trip`: permissionless condition-gated tripwire (S-2, FR-06) —
    /// reads the §3.9 check-5 condition on-chain in this transaction and flips
    /// `trip_state → reduce_only` only; never kills.
    pub fn trip(ctx: Context<Trip>) -> Result<()> {
        instructions::trip::trip(ctx)
    }

    /// §3.10 `reduce_only_close`: permissionless reduce-only market close
    /// (S-2) — ANY signer closes the delegated position, slippage-bounded by
    /// the policy band; never gated on trip state, caps, leverage, baseline or
    /// daily loss (§7: closing risk is always permitted).
    pub fn reduce_only_close<'info>(
        ctx: Context<'info, ReduceOnlyClose<'info>>,
        market: Pubkey,
        max_slippage_bp_override: Option<u16>,
    ) -> Result<events::OrderOutcome> {
        instructions::reduce_only_close::reduce_only_close(ctx, market, max_slippage_bp_override)
    }

    /// §3.13 `trip_close`: permissionless, condition-gated auto-close
    /// (FR-09, S-2, ADR-6) — ANY signer closes while `auto_close_enabled` AND
    /// `D ≥ daily_loss_limit_usd_cents` hold on-chain in THIS transaction
    /// (else `ConditionNotMet`, a misuse abort); reduce-only, band-bounded,
    /// ONE attempt per transaction, landing through Flight's builder proxy
    /// (G-2 evidence class, G-3 fee accrual).
    pub fn trip_close<'info>(
        ctx: Context<'info, TripClose<'info>>,
        market: Pubkey,
    ) -> Result<events::OrderOutcome> {
        instructions::trip_close::trip_close(ctx, market)
    }

    /// §3.11 `cancel_all`: permissionless cancel of all resting and
    /// conditional orders in one market (S-2) — ANY signer pulls pending risk;
    /// never gated on trip state or conditions.
    pub fn cancel_all<'info>(
        ctx: Context<'info, CancelAll<'info>>,
    ) -> Result<events::OrderOutcome> {
        instructions::cancel_all::cancel_all(ctx)
    }

    /// §3.14 `snapshot_equity`: permissionless equity write (S-11, D-1/D-2).
    /// Any signer writes `latest_snapshot` (writer `keeper`/`owner`); the
    /// promoted `baseline` feeds the `order` path's baseline and daily-loss
    /// checks (§3.9 rows 4/6).
    pub fn snapshot_equity<'info>(ctx: Context<'info, SnapshotEquity<'info>>) -> Result<()> {
        instructions::snapshot_equity::snapshot_equity(ctx)
    }
}
