fn f(r: Result<u8, ()>, o: Option<u8>) -> Option<u8> {
    if r.is_err() {
        report();
    }
    match o {
        Some(_) => work(),
        _ => {}
    }
    let kept = r.ok();
    kept.or(o)
}
