fn main() {}

#[test]
fn waits() {
    std::thread::sleep(std::time::Duration::from_millis(5));
    assert_eq!(1, 1);
}
