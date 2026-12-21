from typing import Any, cast


class AnyWidget:
    """A name that only starts like Any."""


a = cast("int", 1)
b = cast(int, 2)
c = cast("dict[str, Any]", {})
d: list[Any] = [cast("AnyWidget", "x")]
