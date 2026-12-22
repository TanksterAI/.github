// crate: lib
#![expect(unsafe_code, reason = "the sample proves a documented unsafe fn passes")]

/// Read a byte.
///
/// # Safety
///
/// `p` must point to a live, initialised `u8`.
pub unsafe fn read(p: *const u8) -> u8 {
    // SAFETY: the caller upholds the contract above.
    unsafe { *p }
}
