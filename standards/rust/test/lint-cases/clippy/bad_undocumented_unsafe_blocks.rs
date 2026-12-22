#![expect(unsafe_code, reason = "the fixture proves the safety comment rule")]

fn read(p: *const u8) -> u8 {
    unsafe { *p }
}

fn main() {
    let value = 1_u8;
    let _ = read(&raw const value);
}
