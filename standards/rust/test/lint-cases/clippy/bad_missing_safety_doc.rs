// crate: lib
#![expect(unsafe_code, reason = "the sample proves the safety doc rule")]

/// Read a byte.
pub unsafe fn read(p: *const u8) -> u8 {
    // SAFETY: the caller upholds the contract.
    unsafe { *p }
}
