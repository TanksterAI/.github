from hypothesis import given, settings
from hypothesis import strategies as st

settings.register_profile("quick", max_examples=5)


@given(st.integers())
def test_prop(n: int) -> None:
    assert n == n
