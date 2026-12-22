fn first(values: &[u8]) -> Option<u8> {
    values.first().copied()
}

fn main() {
    assert_eq!(first(&[1]), Some(1));
}

#[cfg(test)]
mod tests {
    #[test]
    fn tests_may_unwrap() {
        let parsed: u8 = "7".parse().unwrap();
        assert_eq!(parsed, 7);
    }
}
