#[test]
#[cfg_attr(unix, cfg_attr(miri, ignore))]
fn t() {
    assert!(true);
}
