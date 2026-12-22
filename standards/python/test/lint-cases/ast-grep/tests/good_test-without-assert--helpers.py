import warnings
from unittest import mock

import pytest


def assert_same(left: object, right: object) -> None:
    assert left == right


class Shape:
    sides = 4

    def _assert_square(self) -> None:
        assert self.sides == 4


def test_mock() -> None:
    call = mock.Mock()
    call.assert_not_called()


def test_helper() -> None:
    assert_same(1, 1)


def test_private_helper() -> None:
    shape = Shape()
    shape._assert_square()


def test_raises() -> None:
    with pytest.raises(ValueError, match="invalid"):
        int("x")


def test_warns() -> None:
    with pytest.warns(UserWarning, match="x"):
        warnings.warn("x", UserWarning, stacklevel=2)


def test_deprecated() -> None:
    with pytest.deprecated_call():
        warnings.warn("x", DeprecationWarning, stacklevel=2)


def test_group() -> None:
    with pytest.RaisesGroup(ValueError):
        raise ExceptionGroup("x", [ValueError()])


def test_fail_on_a_bad_name() -> None:
    if not __name__:
        pytest.fail("no name")


class TestThing:
    value = 1

    def test_in_a_class(self) -> None:
        assert self.value == 1
