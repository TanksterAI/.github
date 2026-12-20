#![expect(unsafe_code, reason = "the fixture proves one operation per block")]

fn read_two(p: *const u8, q: *const u8) -> u8 {
    // SAFETY: both pointers are to live u8 values.
    unsafe { *p + *q }
}

fn main() {
    let value = 1_u8;
    let _ = read_two(&raw const value, &raw const value);
}
