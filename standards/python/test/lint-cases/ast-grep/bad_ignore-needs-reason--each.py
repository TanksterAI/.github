import a  # NoQA: F401
# ruff: noqa
# ruff: noqa: F401
# ruff: disable[F401]
# ruff: ignore[F401]
# ruff: file-ignore[F401]
# flake8: noqa
x = 1  # pyright: ignore
y = 2  # ty: ignore
z = 3  # type: ignore
import b  # noqa: F401  # because it is needed
import c  # noqa: F401  # reason:
import d  # noqa: F401  # type: ignore[import-not-found]
import e  # imported for its side effect  # noqa: F401
import f  # nosec B404, B603
import g  # nosec: B404
import h  # pylint: disable-next=unused-import
# pylint: skip-file
import i  # the vendored copy, pylint: disable=unused-import
if x:  # PRAGMA: NO COVER
    pass
if y:  # pragma no cover
    pass
#: ast-grep-ignore: some-rule
import j  # noqa  # type: ignore[import-not-found]  # reason: only the second is named
#: 1 ast-grep-ignore: some-rule
# _ ast-grep-ignore: some-rule, other-rule
