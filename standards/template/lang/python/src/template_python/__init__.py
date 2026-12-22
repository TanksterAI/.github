"""The package. Lint, type, test and mutation settings are already in place."""


def clamp(value: int, *, low: int, high: int) -> int:
    """Move `value` into the range from `low` to `high`. An inverted range is a caller bug."""
    if low > high:
        raise ValueError("low must not exceed high")
    return min(max(value, low), high)
