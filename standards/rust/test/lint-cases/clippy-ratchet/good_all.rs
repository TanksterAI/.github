fn small(a: u8) -> u8 {
    a.wrapping_add(1)
}

fn main() {
    assert_eq!(small(1), 2);
}
