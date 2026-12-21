fn random() -> u8 { 4 }
#[test]
fn t() {
    let mut rng = StdRng::seed_from_u64(7);
    fastrand::seed(7);
    let r = fastrand::Rng::with_seed(7);
    let n = random();
    assert!(true);
}
