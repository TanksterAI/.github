import typing
from typing import Any, cast

a = cast(Any, 1)
b = typing.cast(typing.Any, 2)
c = cast("Any", 3)
d = typing.cast(Any, 4)
e = cast(typing.Any, 5)
f = cast('typing.Any', 6)
g = cast(
    Any,
    7,
)
