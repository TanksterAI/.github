from typing_extensions import deprecated


@deprecated("use the new function")
def old() -> int:
    return 1


def use() -> int:
    return old()
