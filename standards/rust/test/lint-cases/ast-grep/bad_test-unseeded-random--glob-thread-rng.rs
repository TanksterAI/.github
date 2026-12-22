use rand::prelude::*;

#[test]
fn draws() {
    let drawn = thread_rng().gen::<u8>();
    assert!(drawn < 2);
}
