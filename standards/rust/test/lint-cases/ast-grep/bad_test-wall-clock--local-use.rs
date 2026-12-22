#[test]
fn reads_the_clock() {
    use std::time::SystemTime as Clock;
    let now = Clock::now();
    assert!(now > EPOCH);
}
