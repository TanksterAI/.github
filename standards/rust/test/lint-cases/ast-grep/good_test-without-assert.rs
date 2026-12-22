fn main() {}

#[test]
fn asserts() {
    assert_eq!(1 + 1, 2);
}

#[test]
#[should_panic]
fn panics_on_purpose() {
    let v: Vec<u8> = Vec::new();
    let _ = v[0];
}
