use anchor_lang::prelude::*;

/// PROGRAM-SPEC §6 typed error enum. On-chain order is THIS Rust/IDL
/// declaration order — append-only, never reordered to match SPEC-BE §6's
/// table (A11: Anchor abort codes are index-addressed); the §6 mapping lives
/// in the TS layer, whose `resolveErrorName` keys on the error NAME.
///
/// Landing split [NORMATIVE]: everything this program emits as an abort is
/// misuse or constraint failure — a domain refusal is a successful transaction
/// carrying a `Refusal` event (§7). The two Task-3 instructions are
/// Owner-guarded misuse territory, so aborts are their correct landing.
///
/// Additions to SPEC-BE §6's list [NORMATIVE call, marked per the program spec]:
/// - `InvalidLimitArgs`: rope / argument validation (§6 additions table).
/// - `AccountMismatch`: S-5 constraint failures (§6 additions table).
#[error_code]
pub enum GuardianError {
    /// `create_policy_and_delegate` over an existing third-party delegation
    /// (SPEC-BE §6 inverse guard).
    AlreadyDelegated,
    /// Trader account `position_authority ≠ authority_pda` (S-5); here:
    /// `revoke_delegation` with nothing to revoke.
    NotDelegated,
    /// Any non-owner attempt at an Owner-only instruction (S-6), including a
    /// trader account whose wallet `authority` is not the signer.
    OwnerOnly,
    /// [Addition] Rope or argument validation (§3.1 / §3.2).
    InvalidLimitArgs,
    /// [Addition] An S-5 constraint failure raised before handler code (pinned
    /// Phoenix program id) or by a mis-shaped trader account payload.
    AccountMismatch,
    /// SPEC-BE §6: S-1 failure — signer neither Owner nor allowlisted; here:
    /// `revoke_agent` with a key that was never allowed (§3.4 caller error).
    UnauthorizedAgent,
    /// SPEC-BE §6: permissionless gate false or impossible transition; here:
    /// `rearm` while already armed and `kill` while already killed (§3.6/§3.7).
    ConditionNotMet,
    /// SPEC-BE §6: S-4 failure — a Hawkeye/Phoenix CPI return that fails the
    /// stub authentication (wrong program id or undecodable payload). On the
    /// order path this is a domain refusal (successful tx), not an abort; the
    /// variant carries the typed name only.
    BadReturnData,
    /// SPEC-BE §6: order-path domain outcomes (§3.9 rows 2/7/8). On the order
    /// path these never abort — the handler converts them into a successful
    /// refusal transaction (§7); the variants carry the typed check results.
    MarketNotAllowed,
    ExposureCapExceeded,
    LeverageCapExceeded,
    SlippageBandExceeded,
    /// SPEC-BE §6: FR-06 tripwire breach (§3.9 row 2/5), same refusal landing.
    VenueTripwire,
    /// SPEC-BE §6: the newest pre-midnight snapshot is older than 60 minutes,
    /// or none exists (S-9g/h/i/j; D-1 fail-closed) — risk-increasing orders
    /// only. On the order path this is a domain refusal (successful tx), not
    /// an abort; the variant carries the typed check result.
    StaleBaseline,
    /// SPEC-BE §6: `D = B − E_now ≥ daily_loss_limit_usd_cents` (risk-increasing
    /// only; S-3, ADR-5), measured against the promoted pre-midnight baseline.
    /// On the order path this is a domain refusal (successful tx); it never
    /// closes a position (FR-04 — `trip_close` is the separate gated path).
    DailyLossLimit,
    /// SPEC-BE §6 additions: the oracle price account carries no usable price
    /// or slot for the FR-06 tripwire read (§3.9 check 5 / §3.12). Fail closed
    /// (§6): an unreadable oracle can neither clear the tripwire nor trip the
    /// policy, so this aborts as misuse — appended to the [NORMATIVE]
    /// additions list, never reordered.
    OraclePriceUnavailable,
}
