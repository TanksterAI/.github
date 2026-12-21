//! The crate root. Lint, format, test and mutation settings are already in place.

/// Moves `value` into the range from `low` to `high`, or returns `None` for an inverted range.
pub fn clamp(value: i64, low: i64, high: i64) -> Option<i64> {
    (low <= high).then(|| value.max(low).min(high))
}

#[cfg(test)]
mod tests {
    use super::clamp;

    #[test]
    fn a_value_moves_into_the_range() {
        assert_eq!(clamp(-3, 0, 10), Some(0));
        assert_eq!(clamp(5, 0, 10), Some(5));
        assert_eq!(clamp(42, 0, 10), Some(10));
    }

    #[test]
    fn an_inverted_range_has_no_answer() {
        assert_eq!(clamp(1, 10, 0), None);
    }
}
