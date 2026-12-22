fn f(r: Result<u8, ()>) {
    if let Err(..) = r {}
}
