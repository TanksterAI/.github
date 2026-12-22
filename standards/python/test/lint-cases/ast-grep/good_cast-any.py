from typing import Any, cast


class AnyWidget:
    """A name that only starts like Any."""


def forecast(kind: object, days: int) -> tuple[object, int]:
    return kind, days


def widen(value: object) -> list[Any]:
    a = cast("int", value)
    b = cast(int | None, value)
    c = cast("dict[str, Any]", value)
    d = cast("AnyWidget", value)
    return [a, b, c, d, forecast(Any, 1)]
