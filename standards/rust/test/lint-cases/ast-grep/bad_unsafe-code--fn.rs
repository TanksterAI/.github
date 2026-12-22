unsafe fn read(p: *const u8) -> u8 {
    // SAFETY: the caller upholds the contract.
    unsafe { *p }
}

fn main() {}
