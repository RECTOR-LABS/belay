//! The forged-venue invoker — the SECOND half of Task 10's wrong-pid fixture
//! (tests/guardian/10-cpi-auth.test.ts deploys it AT the pinned Phoenix
//! program id). Its only job: sub-invoke the responder program and return
//! WITHOUT setting any return data of its own. The deepest-set data then
//! propagates up to the Guardian frame carrying the RESPONDER's pid as the
//! return-data owner — a foreign program id with a payload the decoder would
//! accept. That is the arm the S-4 pid pin exists for (the decode-failure
//! arm alone cannot prove the pin).
//!
//! The sub-invoke target is the FIXED fixture owner's authority PDA
//! (below) — an address Guardian's own CPI carries in its account list, and
//! a CPI may only reference accounts its caller received (the runtime
//! rejects unknown accounts with `MissingAccount`). The test deploys the
//! `responder` binary AT that address before the forged transaction; the
//! account's ADDRESS (the PDA Guardian verifies) is unchanged.
//!
//! Two test arms, one binary:
//! - responder deployed at the authority PDA: the sub-invoke succeeds and
//!   the foreign-pid, decodable payload reaches Guardian (wrong-pid arm —
//!   must refuse).
//! - responder NOT deployed (the authority PDA stays the plain empty system
//!   account): the sub-invoke fails harmlessly (the error is ignored),
//!   nothing sets return data anywhere, and the Guardian frame is left
//!   without a response — the strict fail-closed arm on the direct paths
//!   (`match_engine_response`: None ⇒ `BadReturnData`).
//!
//! The C CPI syscall with zero data and zero signers is all the sub-invoke
//! needs; `no_std`, halting panic handler.
#![no_std]

use core::panic::PanicInfo;

/// The responder fixture's program id: the fixed fixture owner's
/// `["authority", owner]` Guardian PDA (owner seed
/// `bel4y-task10-wrong-pid-owner`; address `Gf7poQmhxqU7Pd5nBnhnCKZufage5cySXuxPRPnT5JFW`).
static RESPONDER_PID: [u8; 32] = [
    232, 163, 23, 57, 122, 129, 168, 63, 249, 108, 104, 180, 74, 250, 147, 18, 210, 173, 167, 241,
    243, 61, 125, 245, 120, 143, 178, 253, 144, 1, 109, 141,
];

#[repr(C)]
struct SolInstruction {
    program_id_addr: *const u8,
    accounts_addr: *const u8,
    accounts_len: u64,
    data_addr: *const u8,
    data_len: u64,
}

unsafe extern "C" {
    fn sol_invoke_signed_c(
        instruction: *const SolInstruction,
        account_metas: *const u8,
        account_metas_len: u64,
        signers: *const u8,
        signers_len: u64,
    ) -> u64;
}

#[no_mangle]
pub extern "C" fn entrypoint(_input: *mut u8) -> u64 {
    let ix = SolInstruction {
        program_id_addr: RESPONDER_PID.as_ptr(),
        accounts_addr: core::ptr::null(),
        accounts_len: 0,
        data_addr: core::ptr::null(),
        data_len: 0,
    };
    // The result is deliberately ignored: success means the responder's
    // 64-byte payload is now the deepest-set return data (foreign pid); a
    // failure (responder absent — the authority PDA is not executable) means
    // nothing sets data at all — the strict-None arm. Guardian must fail
    // closed on both.
    unsafe {
        sol_invoke_signed_c(&ix, core::ptr::null(), 0, core::ptr::null(), 0);
    }
    0
}

#[panic_handler]
fn halt(_info: &PanicInfo) -> ! {
    loop {}
}
