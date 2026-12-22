fn read(p: *const u8) -> u8 {
    // SAFETY: the caller passes a pointer to a live u8.
    unsafe { *p }
}

fn main() {
    let value = 1_u8;
    let _ = read(&raw const value);
}
