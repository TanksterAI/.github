fn main() {}

#[test]
fn reads_the_clock() {
    let now = std::time::SystemTime::now();
    assert!(now.elapsed().is_ok());
}
