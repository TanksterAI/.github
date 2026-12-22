use std::io::Write;

fn greet(out: &mut impl Write) -> std::io::Result<()> {
    writeln!(out, "hello")
}

fn main() -> std::io::Result<()> {
    greet(&mut std::io::stdout())
}
