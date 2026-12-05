//! The forged-venue responder — the SECOND half of Task 10's wrong-pid
//! fixture (tests/guardian/10-cpi-auth.test.ts). The invoker crate (deployed
//! AT the pinned Phoenix program id) sub-invokes THIS program; this program's
//! only job is `sol_set_return_data` with a 64-byte payload in the exact
//! `MatchingEngineCPIResponse` layout — with executed lots set, so the
//! payload would decode AND evidence a fill. Because the invoker never sets
//! return data of its own, the deepest-set data propagates up (Solana
//! return-data semantics, vendor-measured through Flight in the Task 10
//! diags) with THIS program's pid as the return-data owner: a foreign pid
//! carrying a payload the decoder would accept — the exact arm the S-4 pid
//! pin exists for. `BadReturnData` must fire on the pid before the payload
//! is ever trusted.
//!
//! No dependencies: raw SBF entrypoint ABI + the `sol_set_return_data`
//! syscall; `no_std` with a halting panic handler keeps the binary minimal.
#![no_std]

use core::panic::PanicInfo;

unsafe extern "C" {
    fn sol_set_return_data(data: *const u8, len: u64);
}

/// 64 bytes in the `MatchingEngineCPIResponse` layout (order_id [0..16]
/// zeroed — no order id, then num_quote_lots_in [16..24] = 0,
/// num_base_lots_in [24..32] = 1, the rest zero). The decoder accepts the
/// layout, and the executed lot would count as fill evidence — under a
/// deleted pid pin the receipt would read `Filled` from foreign bytes.
static RESPONSE: [u8; 64] = {
    let mut r = [0u8; 64];
    r[24] = 1; // num_base_lots_in = 1 (little-endian LSB)
    r
};

#[no_mangle]
pub extern "C" fn entrypoint(_input: *mut u8) -> u64 {
    unsafe { sol_set_return_data(RESPONSE.as_ptr(), RESPONSE.len() as u64) };
    0
}

#[panic_handler]
fn halt(_info: &PanicInfo) -> ! {
    loop {}
}
