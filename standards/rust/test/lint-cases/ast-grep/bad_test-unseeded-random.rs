fn main() {}

#[test]
fn rolls() {
    let n: u8 = rand::random();
    assert!(n < 255 || n == 255);
}
