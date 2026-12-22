mod real {
    use std::thread::sleep;
    use std::thread::sleep as nap;
}

mod fake {
    fn sleep() {}
    fn nap() {}

    #[test]
    fn calls_its_own() {
        sleep();
        nap();
        assert!(true);
    }
}
