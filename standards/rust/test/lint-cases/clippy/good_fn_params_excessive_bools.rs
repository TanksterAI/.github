enum Weight {
    Normal,
    Bold,
}

fn render(text: &str, weight: &Weight) -> String {
    match weight {
        Weight::Bold => text.to_uppercase(),
        Weight::Normal => text.to_string(),
    }
}

fn main() {
    assert_eq!(render("a", &Weight::Bold), "A");
    assert_eq!(render("a", &Weight::Normal), "a");
}
