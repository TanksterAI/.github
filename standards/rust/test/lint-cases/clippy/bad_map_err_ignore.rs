fn parse(raw: &str) -> Result<u8, String> {
    raw.parse::<u8>().map_err(|_| "bad number".to_string())
}

fn main() {
    let _ = parse("1");
}
