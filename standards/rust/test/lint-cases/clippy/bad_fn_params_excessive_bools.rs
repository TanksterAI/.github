fn render(text: &str, bold: bool) -> String {
    if bold { text.to_uppercase() } else { text.to_string() }
}

fn main() {
    let _ = render("a", true);
}
