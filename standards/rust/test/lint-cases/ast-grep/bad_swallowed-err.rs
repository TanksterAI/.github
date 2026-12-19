fn main() {
    let result: Result<u8, String> = Ok(1);
    match result {
        Ok(_) => {}
        Err(_) => {}
    }
}
