//! The forged-venue forger — Task 10's S-4 test fixture binary (tests/guardian/
//! 10-cpi-auth.test.ts deploys it AT the pinned Phoenix program id, so the
//! Guardian order CPI "succeeds" and its return data carries the forger's
//! hostile bytes under the pinned program id — the exact scenario §7's
//! return-data authentication exists for: a compromised or hostile venue
//! binary answering under the right program id).
//!
//! Behavior: succeed unconditionally and set 64 undecodable return-data bytes.
//! The Guardian program must refuse the order as `BadReturnData` — refusal
//! class, successful transaction, no `OrderSettled` (§7).
//!
//! No dependencies: the raw SBF entrypoint ABI (`fn(input: *mut u8) -> u64`,
//! 0 = success) plus the `sol_set_return_data` syscall; `no_std` with a
//! halting panic handler keeps the binary minimal and linkable.
#![no_std]

use core::panic::PanicInfo;

unsafe extern "C" {
    fn sol_set_return_data(data: *const u8, len: u64);
}

/// Hostile payload: 40 bytes of 0xA5 — wrong length for the 64-byte
/// `MatchingEngineCPIResponse` the decoder expects (decode-failure branch of
/// S-4), and garbage in every byte.
static HOSTILE: [u8; 40] = [0xA5; 40];

#[no_mangle]
pub extern "C" fn entrypoint(_input: *mut u8) -> u64 {
    unsafe { sol_set_return_data(HOSTILE.as_ptr(), HOSTILE.len() as u64) };
    0
}

#[panic_handler]
fn halt(_info: &PanicInfo) -> ! {
    loop {}
}
