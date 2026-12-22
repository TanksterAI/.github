fn f(r: Result<u8, ()>) {
    match r {
        Ok(_) => work(),
        Err(_) => { /* ignored */ }
    }
}
