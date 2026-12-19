//! Property-based test example (proptest 1.12.0). Copy to a crate's tests/
//! directory, replace `clamp` with the code under test, keep the shape:
//!
//! - state the property in words in the test name,
//! - generate inputs from ranges, not from the whole type, when the property
//!   only holds on a range,
//! - commit the `proptest-regressions/` files proptest writes on a failure so
//!   the failing input becomes a permanent test.
//!
//! Dev-dependency: proptest, pinned exactly (`=VERSION`, like every other
//! dependency in the org) at the version in versions.toml.

use fixture::clamp;
use proptest::prelude::*;

proptest! {
    #[test]
    fn prop_clamp_result_is_within_bounds(value in any::<i64>(), a in any::<i64>(), b in any::<i64>()) {
        let (low, high) = if a <= b { (a, b) } else { (b, a) };
        let out = clamp(value, low, high);
        prop_assert!(out >= low && out <= high);
    }

    #[test]
    fn prop_clamp_is_identity_inside_bounds(low in -1000_i64..0, high in 1_i64..1000, percent in 0_i64..=100) {
        let value = low + (high - low) * percent / 100;
        prop_assert_eq!(clamp(value, low, high), value);
    }

    #[test]
    fn prop_clamp_is_idempotent(value in any::<i64>(), low in -1000_i64..0, high in 1_i64..1000) {
        let once = clamp(value, low, high);
        prop_assert_eq!(clamp(once, low, high), once);
    }
}
