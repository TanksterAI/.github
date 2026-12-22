fn main() {
    let v = 1_u8;
    let p = &raw const v;
    // SAFETY: p points at v, which is live.
    let _ = unsafe { *p };
}
