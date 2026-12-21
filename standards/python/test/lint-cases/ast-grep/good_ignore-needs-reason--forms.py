import os  # NoQA: F401  # reason: imported for its side effect
# ruff: noqa: F401  # reason: a re-export module
# ruff: disable[F401]  # reason: a re-export block
import re
# ruff: enable[F401]
# ruff: ignore[F401]  # reason: a re-export
x = 1  # pyright: ignore[reportGeneralTypeIssues]  # reason: stub is wrong
y = 2  # ty: ignore[invalid-assignment]  # reason: stub is wrong
# mypy: disable-error-code=attr-defined  # reason: generated module
