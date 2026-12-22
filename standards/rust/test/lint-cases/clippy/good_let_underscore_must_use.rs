fn save() -> Result<(), String> {
    Err("disk full".to_string())
}

fn main() -> Result<(), String> {
    save()?;
    Ok(())
}
