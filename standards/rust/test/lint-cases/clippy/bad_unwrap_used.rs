fn first(values: &[u8]) -> u8 {
    values.first().copied().unwrap()
}

fn main() {
    let _ = first(&[1]);
}
