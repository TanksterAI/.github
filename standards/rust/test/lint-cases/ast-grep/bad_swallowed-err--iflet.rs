fn main() {
    let result: Result<u8, String> = Ok(1);
    if let Err(_) = result {}
}
