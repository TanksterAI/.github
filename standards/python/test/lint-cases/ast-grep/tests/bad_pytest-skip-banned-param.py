import pytest


@pytest.mark.parametrize("x", [pytest.param(1, marks=pytest.mark.skip)])
def test_e(x: int) -> None:
    assert x == 1
