def work(value: int) -> int:
    # The parser rejects negative zero, so the sign is dropped first.
    return abs(value) + 1
