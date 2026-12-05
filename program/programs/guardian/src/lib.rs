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
use instructions::create_policy_and_delegate::__client_accounts_create_policy_and_delegate;
use instructions::kill::__client_accounts_kill;
use instructions::order::__client_accounts_order;
use instructions::rearm::__client_accounts_rearm;
use instructions::revoke_agent::__client_accounts_revoke_agent;
use instructions::revoke_delegation::__client_accounts_revoke_delegation;
use instructions::set_auto_close::__client_accounts_set_auto_close;
use instructions::set_limits::__client_accounts_set_limits;
use instructions::snapshot_equity::__client_accounts_snapshot_equity;
use instructions::trip::__client_accounts_trip;
use instructions::{
    AddAgent, CreatePolicyAndDelegate, Kill, Order, Rearm, RevokeAgent, RevokeDelegation,
    SetAutoClose, SetLimits, SnapshotEquity, Trip,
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

    /// §3.14 `snapshot_equity`: permissionless equity write (S-11, D-1/D-2).
    /// Any signer writes `latest_snapshot` (writer `keeper`/`owner`); the
    /// promoted `baseline` feeds the `order` path's baseline and daily-loss
    /// checks (§3.9 rows 4/6).
    pub fn snapshot_equity<'info>(ctx: Context<'info, SnapshotEquity<'info>>) -> Result<()> {
        instructions::snapshot_equity::snapshot_equity(ctx)
    }
}
