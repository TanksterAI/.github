mod real {
    use std::time::SystemTime as Clock;
}

mod fake {
    struct Clock;

    impl Clock {
        fn now() {}
    }

    #[test]
    fn reads_its_own_clock() {
        Clock::now();
        assert!(true);
    }
}
