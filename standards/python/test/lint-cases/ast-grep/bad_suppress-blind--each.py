import builtins
import contextlib
from contextlib import suppress

with contextlib.suppress(Exception):
    int("x")
with suppress(BaseException):
    int("x")
with suppress(ValueError, Exception):
    int("x")
with suppress(builtins.Exception):
    int("x")
with suppress(*(ValueError, Exception)):
    int("x")
