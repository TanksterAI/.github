use std::thread::sleep as nap;

fn sleep() {}

#[test]
fn calls_its_own_sleep() {
    sleep();
    assert!(true);
}
