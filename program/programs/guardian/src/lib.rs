use anchor_lang::prelude::*;

declare_id!("3MndzZrHcJAawk9VQoCpVEFMwBnCzoi2JNHcwtyerapu");

pub mod error;
pub mod events;
pub mod instructions;
pub mod state;

// #[program]'s generated `accounts` mod re-exports the client-account modules
// via `crate::` paths; keep them (crate-visibly) at the root. The Context
// structs reach the program module through `use super::*`.
use instructions::create_policy_and_delegate::__client_accounts_create_policy_and_delegate;
use instructions::revoke_delegation::__client_accounts_revoke_delegation;
use instructions::{CreatePolicyAndDelegate, RevokeDelegation};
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
}
