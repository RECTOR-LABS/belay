//! The silent venue leg — the strict-None arm's fixture binary
//! (tests/guardian/10-cpi-auth.test.ts deploys it AT the fixed owner's
//! authority PDA; the invoker's sub-invoke then SUCCEEDS while nothing sets
//! return data anywhere — the exact shape the Task 10 diags measured on the
//! Flight proxy's post-fill settlement leg). Guardian's direct-path reader
//! (`match_engine_response`) must fail closed on the absent response:
//! `BadReturnData`.
//!
//! No dependencies; `no_std` with a halting panic handler.
#![no_std]

use core::panic::PanicInfo;

#[no_mangle]
pub extern "C" fn entrypoint(_input: *mut u8) -> u64 {
    0
}

#[panic_handler]
fn halt(_info: &PanicInfo) -> ! {
    loop {}
}
