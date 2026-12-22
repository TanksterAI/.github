mod real {
    use rand::random;
    use rand::rng as entropy;
}

mod fake {
    fn random() -> u8 {
        4
    }
    fn entropy() -> u8 {
        4
    }

    #[test]
    fn calls_its_own() {
        assert_eq!(random(), entropy());
    }
}
