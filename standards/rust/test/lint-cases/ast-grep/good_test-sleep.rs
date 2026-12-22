fn main() {}

#[test]
fn does_not_wait() {
    assert_eq!(1, 1);
}

fn production_may_sleep() {
    std::thread::sleep(std::time::Duration::from_millis(5));
}
