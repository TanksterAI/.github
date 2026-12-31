# ruff: noqa: F401, B018, TID251  # reason: a re-export module
# The word noqa in a sentence is not a marker, and neither is type: ignore.
# This checks that every pragma: no cover has a reason, and it is no nosecond clock.
# type: ignored fields are listed below, and so are the noqasar ones.
# nosecond of delay is allowed.
# noqasar is no word at all.
import os  # NoQA: F401  # reason: imported for its side effect

# ruff: disable[E501]  # reason: a table of long lines
import re  # noqa: F401 B018  # reason: Ruff reads codes with or without commas

# ruff: enable[E501]
# ruff: ignore[F401]  # reason: a re-export
import subprocess  # nosec B404, B603  # reason: argv is fixed

x = 1  # pyright: ignore[reportGeneralTypeIssues]  # reason: stub is wrong
y = 2  # ty: ignore[invalid-assignment]  # reason: stub is wrong
z = 3  # nosec: B404 B603  # reason: argv is fixed
w: int = "a"  # type: ignore[assignment]  # noqa: F401  # reason: both follow from the stub
# pylint: disable-next=invalid-name  # reason: the name of the C function
v = 4  # PRAGMA: NO COVER  # reason: needs a real device
u = 5  # pragma no cover  # reason: needs a real device
# ruff: file-ignore[F401]  # reason: a re-export module
# flake8: noqa: F401  # reason: a re-export module
