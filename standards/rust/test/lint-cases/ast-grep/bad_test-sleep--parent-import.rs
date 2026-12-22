use std::thread::sleep;

mod tests {
    use super::*;

    #[test]
    fn waits() {
        sleep(Duration::from_secs(1));
    }
}
