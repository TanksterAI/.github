from collections.abc import Iterable


def a(items: Iterable[int]) -> int:
    if items:
        return 1
    return 0
