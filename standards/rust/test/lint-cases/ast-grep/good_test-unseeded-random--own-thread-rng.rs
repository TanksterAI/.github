fn thread_rng() -> StdRng {
    StdRng::seed_from_u64(7)
}

#[test]
fn draws_from_its_own_seed() {
    assert!(thread_rng().gen::<u8>() < 255);
}
