use crate::error::GuardianError;
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction as AnchorInstruction;

use phoenix_rise::ix::constants::{
    PHOENIX_GLOBAL_CONFIGURATION, PHOENIX_LOG_AUTHORITY, PHOENIX_PROGRAM_ID,
};
use phoenix_rise::ix::delegate_trader::{create_delegate_trader_ix, DelegateTraderParams};

/// solana-pubkey 4.4 — the `Pubkey` type phoenix-rise-ix and anchor's
/// `Instruction`/`AccountMeta` (via solana-instruction 4) use. Differs from
/// anchor's prelude `Pubkey` (solana-pubkey 3.0); the two are converted at the
/// byte level only.
use solana_pubkey::Pubkey as RisePubkey;

/// Phoenix trader-account header, fixed layout (phoenix-rise-accounts
/// `TraderHeader`, `repr(C)`, first 224 bytes of the account):
/// discriminant u64 | sequence (u64, u64) | key [8;32] | authority [u8;32] |
/// trader_state 16 | padding 8 | max_positions u32 | preference_bits u32 |
/// position_authority [u8; 32] | ...
const TRADER_AUTHORITY_OFFSET: usize = 56;
const TRADER_POSITION_AUTHORITY_OFFSET: usize = 120;
const TRADER_HEADER_MIN_LEN: usize = TRADER_POSITION_AUTHORITY_OFFSET + 32;

/// Borrowed view of the two seat fields this program checks.
pub struct TraderSeats {
    /// The wallet authority the trader account was registered with.
    pub authority: [u8; 32],
    /// The current position authority (zeroed or the wallet when undelegated).
    pub position_authority: [u8; 32],
}

/// Reads the trader account's seat fields straight out of the account data.
///
/// Uses the documented fixed header layout instead of the zero-copy
/// `phoenix-rise-accounts` borrow so the anchor-side account (solana-account-info
/// 3.x) never crosses the major boundary as a type; only bytes do.
pub fn trader_seats(trader_account: &UncheckedAccount) -> Result<TraderSeats> {
    let data = trader_account
        .try_borrow_data()
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    if data.len() < TRADER_HEADER_MIN_LEN
        || trader_account.owner.as_ref() != PHOENIX_PROGRAM_ID.as_ref()
    {
        return err!(GuardianError::AccountMismatch);
    }
    let copy = |at: usize| {
        let mut out = [0u8; 32];
        out.copy_from_slice(&data[at..at + 32]);
        out
    };
    Ok(TraderSeats {
        authority: copy(TRADER_AUTHORITY_OFFSET),
        position_authority: copy(TRADER_POSITION_AUTHORITY_OFFSET),
    })
}

/// Builds the Phoenix `DelegateTrader` instruction (typed phoenix-rise-ix
/// builder). Resetting delegation is the same instruction with the wallet as
/// the new position authority.
///
/// The trader wallet is the required signer inside the CPI; the owner signed
/// the outer transaction, and the converted meta propagates `is_signer`.
pub fn delegate_trader_ix(
    owner_wallet: &Pubkey,
    trader_account: &Pubkey,
    new_position_authority: &Pubkey,
) -> Result<AnchorInstruction> {
    let params = DelegateTraderParams::builder()
        .trader_wallet(to_rise_pubkey(owner_wallet))
        .trader_account(to_rise_pubkey(trader_account))
        .new_position_authority(to_rise_pubkey(new_position_authority))
        .build()
        // Unreachable when every field is set; kept as an abort, not a panic.
        .map_err(|_| error!(GuardianError::AccountMismatch))?;
    let ix =
        create_delegate_trader_ix(params).map_err(|_| error!(GuardianError::AccountMismatch))?;
    Ok(to_anchor_instruction(ix))
}

/// Byte-level conversion: anchor prelude `Pubkey` (solana-pubkey 3.0) into the
/// 4.4 `Pubkey` the instruction metas carry. Never a transmute.
pub fn to_rise_pubkey(pk: &Pubkey) -> RisePubkey {
    RisePubkey::new_from_array(pk.to_bytes())
}

/// Copies a phoenix-rise-ix instruction into anchor's instruction type. The
/// account-meta pubkey field is the same solana-pubkey 4.4 type on both sides,
/// so metas move field-by-field without any pointer surgery.
pub(crate) fn to_anchor_instruction(ix: phoenix_rise::ix::types::Instruction) -> AnchorInstruction {
    AnchorInstruction {
        program_id: ix.program_id,
        accounts: ix
            .accounts
            .into_iter()
            .map(|m| anchor_lang::prelude::AccountMeta {
                pubkey: m.pubkey,
                is_signer: m.is_signer,
                is_writable: m.is_writable,
            })
            .collect(),
        data: ix.data,
    }
}

/// Pinned mainnet Phoenix addresses (S-5), as raw bytes for anchor constraints.
pub fn phoenix_id_bytes() -> [u8; 32] {
    PHOENIX_PROGRAM_ID.to_bytes()
}

pub fn log_authority_bytes() -> [u8; 32] {
    PHOENIX_LOG_AUTHORITY.to_bytes()
}

pub fn global_configuration_bytes() -> [u8; 32] {
    PHOENIX_GLOBAL_CONFIGURATION.to_bytes()
}
