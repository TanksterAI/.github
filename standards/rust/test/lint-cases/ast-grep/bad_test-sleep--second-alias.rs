use std::thread::sleep as nap;
use std::thread::sleep as doze;

#[test]
fn waits() {
    doze(Duration::from_secs(1));
}
