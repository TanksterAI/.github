fn parse(raw: &str) -> Result<u8, String> {
    raw.parse::<u8>().map_err(|err| format!("bad number: {err}"))
}

fn main() {
    assert_eq!(parse("1"), Ok(1));
}
