import pytest
from hypothesis import given
from hypothesis import strategies as st

from template_python import clamp


def test_a_value_outside_the_range_moves_to_the_nearest_end() -> None:
    assert clamp(-3, low=0, high=10) == 0
    assert clamp(42, low=0, high=10) == 10


def test_an_inverted_range_is_rejected() -> None:
    with pytest.raises(ValueError, match="low must not exceed high"):
        clamp(1, low=10, high=0)


@given(low=st.integers(), below=st.integers(min_value=0), above=st.integers(min_value=0))
def test_a_value_inside_the_range_is_unchanged(*, low: int, below: int, above: int) -> None:
    assert clamp(low + below, low=low, high=low + below + above) == low + below
