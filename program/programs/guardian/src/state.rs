use crate::error::GuardianError;
use anchor_lang::prelude::*;
use anchor_lang::AccountDeserialize;

pub const MAX_MARKETS: usize = 8;
pub const MAX_AGENTS: usize = 8;

/// Fixed capacity for the fixed-size allowlists (PROGRAM-SPEC §4 [NORMATIVE call]).
pub const ROPE_TRIPWIRE_STALE_SLOTS: u64 = 30;
pub const ROPE_TRIPWIRE_DIVERGENCE_BP: u32 = 100;

/// Program default written at arm time for the notional caps the `RopeArgs`
/// surface does not yet carry.
const DEFAULT_NOTIONAL_BP: u32 = 10_000;

/// SPEC-BE §4 closed trip-state enum.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum TripState {
    Armed,
    ReduceOnly,
    Killed,
}

/// Seat the trader account's `position_authority` currently holds (SPEC-BE §4).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum DelegateState {
    WalletAuthority,
    PolicyPda,
}

/// Seconds per UTC day — the S-11 promotion rule's boundary unit (§3.14).
const SECS_PER_DAY: i64 = 86_400;

/// UTC midnight of `unix_timestamp`'s day: the most recent 00:00 UTC boundary.
/// A snapshot at/after this boundary is post-midnight; one strictly before it
/// is pre-midnight. `rem_euclid` keeps this correct for pre-1970 stamps too.
pub(crate) fn utc_day_start(unix_timestamp: i64) -> i64 {
    unix_timestamp - unix_timestamp.rem_euclid(SECS_PER_DAY)
}

/// Snapshot of the equity baseline (S-11, ADR-5). Units per contract §4.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub struct Snapshot {
    pub equity_usd_cents: u64,
    pub taken_at: i64,
    pub slot: u64,
}

/// §5 closed writer set, in §5 order.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum SnapshotWriter {
    OrderPath,
    Keeper,
    Owner,
}

/// §4 `latest_snapshot` — carries the §5 writer that produced it; the promoted
/// `baseline` is the three-field shape.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub struct LatestSnapshot {
    pub equity_usd_cents: u64,
    pub taken_at: i64,
    pub slot: u64,
    pub writer: SnapshotWriter,
}

/// Rope argument carried by `create_policy_and_delegate` (§3.1) and by
/// `set_limits` (§3.2). USD integer cents; leverage is the post-fill cap;
/// slippage bounds `order`, `reduce_only_close`, `trip_close`.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct RopeArgs {
    pub max_leverage: u16,
    pub max_slippage_bp: u16,
    pub daily_loss_limit_usd_cents: u64,
    pub markets_allowlist: Vec<Pubkey>,
}

/// Event payload mirror of the rope, carried by `PolicyTransition` (§5).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct PolicySnapshot {
    pub max_leverage: u16,
    pub max_slippage_bp: u16,
    pub daily_loss_limit_usd_cents: u64,
    pub markets_allowlist: Vec<Pubkey>,
}

impl PolicySnapshot {
    pub fn from_rope(rope: &RopeArgs) -> Self {
        Self {
            max_leverage: rope.max_leverage,
            max_slippage_bp: rope.max_slippage_bp,
            daily_loss_limit_usd_cents: rope.daily_loss_limit_usd_cents,
            markets_allowlist: rope.markets_allowlist.clone(),
        }
    }
}

/// On-chain mirror of the SPEC-BE §4 `policy` entity (PROGRAM-SPEC §4).
#[account]
pub struct Policy {
    /// The wallet `authority` of the trader account; the only key that transitions
    /// policy state (S-6).
    pub owner_wallet: Pubkey,
    /// Seat the trader account's `position_authority` holds.
    pub delegate_state: DelegateState,
    /// Post-fill leverage cap.
    pub max_leverage: u16,
    /// Per-market notional cap, bp of equity.
    pub max_notional_per_market_bp: u32,
    /// Total notional cap, bp of equity.
    pub max_notional_total_bp: u32,
    /// USD cents, frozen at arm time; the rope displays USD.
    pub daily_loss_limit_usd_cents: u64,
    /// Bounds `order`, `reduce_only_close`, `trip_close`.
    pub max_slippage_bp: u16,
    /// O-3 default: auto-close starts off and only `set_auto_close` flips it.
    pub auto_close_enabled: bool,
    /// SPEC-BE §4 closed enum, starts `armed`.
    pub trip_state: TripState,
    /// `MAX_MARKETS`-bounded allowlist with its live length.
    pub markets_allowlist: [Pubkey; MAX_MARKETS],
    pub markets_allowlist_len: u8,
    /// `MAX_AGENTS`-bounded allowlist with its live length.
    pub agents_allowlist: [Pubkey; MAX_AGENTS],
    pub agents_allowlist_len: u8,
    /// Latest pre-midnight snapshot (S-11, ADR-5); unset until one exists.
    pub baseline: Option<Snapshot>,
    /// Newest snapshot; becomes the baseline at the UTC-midnight crossing.
    pub latest_snapshot: Option<LatestSnapshot>,
    /// Last transition slot.
    pub updated_slot: u64,
    /// Arm-time slot (SPEC-BE §4 `created_slot`).
    pub created_slot: u64,
    /// Program constants frozen at arm time (PROGRAM-SPEC §3.1).
    pub tripwire_stale_slots: u64,
    pub tripwire_divergence_bp: u32,
    /// Policy + authority bumps (§4).
    pub bumps: [u8; 2],
}

impl Policy {
    /// Manual space: 8-byte Anchor discriminator + borsh fields. Borsh writes
    /// enum variants as 1 byte, `Option` as a 1-byte tag (+24 for a full
    /// `Snapshot`, +25 with the writer), fixed arrays without a length prefix.
    pub const SPACE: usize = 8
        + 32
        + 1
        + 2
        + 4
        + 4
        + 8
        + 2
        + 1
        + 1
        + (32 * MAX_MARKETS)
        + 1
        + (32 * MAX_AGENTS)
        + 1
        + (1 + 24)
        + (1 + 24 + 1)
        + 8
        + 8
        + 8
        + 4
        + 2;

    pub fn markets(&self) -> &[Pubkey] {
        &self.markets_allowlist[..self.markets_allowlist_len as usize]
    }

    pub fn snapshot(&self) -> PolicySnapshot {
        PolicySnapshot {
            max_leverage: self.max_leverage,
            max_slippage_bp: self.max_slippage_bp,
            daily_loss_limit_usd_cents: self.daily_loss_limit_usd_cents,
            markets_allowlist: self.markets().to_vec(),
        }
    }

    /// §3.14 snapshot write + the S-11 promotion rule: `latest_snapshot` is
    /// replaced with the fresh read, and when the previous latest snapshot
    /// precedes the UTC midnight the new one follows, it is promoted to
    /// `baseline` (the newest pre-midnight snapshot). A post-midnight snapshot
    /// never becomes the baseline: with only post-midnight snapshots present,
    /// the baseline stays unset or keeps the last pre-midnight value (D-1:
    /// `StaleBaseline` for risk-increasing orders). Returns the written
    /// `latest_snapshot` for the `SnapshotWritten` event.
    pub fn record_snapshot(
        &mut self,
        equity_usd_cents: u64,
        taken_at: i64,
        slot: u64,
        writer: SnapshotWriter,
    ) -> LatestSnapshot {
        let day_start = utc_day_start(taken_at);
        if let Some(prev) = self.latest_snapshot {
            if prev.taken_at < day_start {
                self.baseline = Some(Snapshot {
                    equity_usd_cents: prev.equity_usd_cents,
                    taken_at: prev.taken_at,
                    slot: prev.slot,
                });
            }
        }
        let latest = LatestSnapshot {
            equity_usd_cents,
            taken_at,
            slot,
            writer,
        };
        self.latest_snapshot = Some(latest);
        latest
    }
}

/// Loads and Owner-guards the policy PDA for a §3.2–§3.7 transition: the S-6
/// owner guard runs FIRST (§3.2–§3.7 access control), then the PDA derivation
/// verifies the account is the genuine `["policy", owner_wallet]` record (§4).
/// Returns the decoded policy; the caller mutates and serializes it back.
pub fn guard_owner_policy(owner_key: Pubkey, policy_info: &UncheckedAccount) -> Result<Policy> {
    require!(
        policy_info.owner == &crate::ID,
        GuardianError::AccountMismatch
    );
    let policy = Policy::try_deserialize(&mut &policy_info.try_borrow_data()?[..])?;
    require!(policy.owner_wallet == owner_key, GuardianError::OwnerOnly);
    let (derived, _) =
        Pubkey::find_program_address(&[b"policy", policy.owner_wallet.as_ref()], &crate::ID);
    require!(derived == policy_info.key(), GuardianError::AccountMismatch);
    Ok(policy)
}

/// Rope validation per §3.2 (fired by `create_policy_and_delegate` §3.1).
pub fn validate_rope(rope: &RopeArgs) -> Result<()> {
    require!(
        rope.max_leverage >= 1 && rope.max_leverage <= 20,
        GuardianError::InvalidLimitArgs
    );
    require!(rope.max_slippage_bp <= 500, GuardianError::InvalidLimitArgs);
    require!(
        rope.daily_loss_limit_usd_cents > 0,
        GuardianError::InvalidLimitArgs
    );
    require!(
        !rope.markets_allowlist.is_empty() && rope.markets_allowlist.len() <= MAX_MARKETS,
        GuardianError::InvalidLimitArgs
    );
    Ok(())
}

/// Writes `rope` plus the §3.1 program defaults onto a freshly initialized policy.
pub fn apply_rope(
    policy: &mut Policy,
    rope: &RopeArgs,
    bump_policy: u8,
    bump_authority: u8,
    slot: u64,
) {
    policy.max_leverage = rope.max_leverage;
    policy.daily_loss_limit_usd_cents = rope.daily_loss_limit_usd_cents;
    policy.max_notional_per_market_bp = DEFAULT_NOTIONAL_BP;
    policy.max_notional_total_bp = DEFAULT_NOTIONAL_BP;
    policy.max_slippage_bp = rope.max_slippage_bp;
    policy.markets_allowlist = [Pubkey::default(); MAX_MARKETS];
    for (i, market) in rope.markets_allowlist.iter().enumerate() {
        policy.markets_allowlist[i] = *market;
    }
    policy.markets_allowlist_len = rope.markets_allowlist.len() as u8;
    policy.agents_allowlist = [Pubkey::default(); MAX_AGENTS];
    policy.agents_allowlist_len = 0;
    policy.trip_state = TripState::Armed;
    policy.auto_close_enabled = false;
    policy.baseline = None;
    policy.latest_snapshot = None;
    policy.tripwire_stale_slots = ROPE_TRIPWIRE_STALE_SLOTS;
    policy.tripwire_divergence_bp = ROPE_TRIPWIRE_DIVERGENCE_BP;
    policy.bumps = [bump_policy, bump_authority];
    policy.updated_slot = slot;
    policy.created_slot = slot;
}

/// Direction of an `order` (§3.9), mirrored by the `Side` event field.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum OrderSide {
    Long,
    Short,
}

/// §3.9 closed risk classes; reduce-only orders skip the baseline, daily-loss
/// and tripwire refusal paths (SPEC-BE §5.0) but never checks 1–3, 7, 8.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum OrderRiskClass {
    RiskIncreasing,
    ReduceOnly,
}

/// §3.9 closed order kinds; `PostOnly` bypasses the price band (SPEC-BE §5.0).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum OrderKind {
    Market,
    Limit,
    PostOnly,
}

/// §3.9 `order` argument surface. `notional_usd_cents` is USD integer cents;
/// `limit_price_q64` is the expected limit price in price-bp units (1 bp =
/// $0.0001, so SOL at $150.00 is `1_500_000`) — `None` for unpriced market
/// orders, whose expected price is the Hawkeye/mark reference itself.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct OrderArgs {
    pub market: Pubkey,
    pub side: OrderSide,
    pub notional_usd_cents: u64,
    pub risk_class: OrderRiskClass,
    pub kind: OrderKind,
    pub limit_price_q64: Option<u64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression: a fully populated policy — both snapshot slots `Some` with a
    /// full shape — must serialize exactly into `SPACE` (plus discriminator).
    /// A `None`-heavy policy masks an under-counted const.
    #[test]
    fn filled_policy_serializes_into_space() {
        let mut policy = Policy {
            owner_wallet: Pubkey::new_from_array([7; 32]),
            delegate_state: DelegateState::PolicyPda,
            max_leverage: 5,
            max_notional_per_market_bp: 10_000,
            max_notional_total_bp: 10_000,
            daily_loss_limit_usd_cents: 50_000,
            max_slippage_bp: 500,
            auto_close_enabled: true,
            trip_state: TripState::ReduceOnly,
            markets_allowlist: [Pubkey::new_from_array([1; 32]); MAX_MARKETS],
            markets_allowlist_len: MAX_MARKETS as u8,
            agents_allowlist: [Pubkey::new_from_array([2; 32]); MAX_AGENTS],
            agents_allowlist_len: MAX_AGENTS as u8,
            baseline: Some(Snapshot {
                equity_usd_cents: 1,
                taken_at: 2,
                slot: 3,
            }),
            latest_snapshot: Some(LatestSnapshot {
                equity_usd_cents: 4,
                taken_at: 5,
                slot: 6,
                writer: SnapshotWriter::Owner,
            }),
            updated_slot: 7,
            created_slot: 8,
            tripwire_stale_slots: 30,
            tripwire_divergence_bp: 100,
            bumps: [254, 255],
        };
        policy.markets_allowlist[MAX_MARKETS - 1] = Pubkey::new_from_array([9; 32]);
        let mut buf = Vec::new();
        policy.serialize(&mut buf).unwrap();
        assert_eq!(buf.len() + 8, Policy::SPACE);
    }
}
