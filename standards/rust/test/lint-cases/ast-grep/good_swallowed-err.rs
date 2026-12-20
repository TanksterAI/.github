fn main() {
    let result: Result<u8, String> = Ok(1);
    match result {
        Ok(_) => {}
        Err(e) => recover(&e),
    }
    if let Err(e) = Ok::<u8, String>(1) {
        recover(&e);
    }
}

fn recover(_reason: &str) {
    // A handler that does real work is not a swallow.
    std::process::exit(1);
}
