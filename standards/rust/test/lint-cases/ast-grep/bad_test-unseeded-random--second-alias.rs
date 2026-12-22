use rand::random as draw;
use rand::rng as source;

#[test]
fn draws() {
    let drawn = source().random_range(0..2);
    assert!(drawn < 2);
}
