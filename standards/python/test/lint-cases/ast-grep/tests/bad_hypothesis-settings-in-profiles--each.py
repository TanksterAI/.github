import hypothesis
from hypothesis import given, settings
from hypothesis import strategies as st


@settings(max_examples=5)
@given(st.integers())
def test_one(n: int) -> None:
    assert n == n


@hypothesis.settings(max_examples=5)
@given(st.integers())
def test_two(n: int) -> None:
    assert n == n
