fn first(values: &[u8]) -> u8 {
    values.first().copied().expect("not empty")
}

fn main() {
    let _ = first(&[1]);
}
