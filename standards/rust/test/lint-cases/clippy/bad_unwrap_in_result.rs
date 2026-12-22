fn parse(raw: &str) -> Result<u8, std::num::ParseIntError> {
    let value = raw.parse::<u8>().unwrap();
    Ok(value)
}

fn main() {
    let _ = parse("1");
}
