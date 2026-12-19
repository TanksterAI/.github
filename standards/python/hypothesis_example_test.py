"""Property-based test example (Hypothesis 6.177.1) for the Tankster AI baseline.

Copy this file to `tests/test_properties.py` and replace `normalise` with a
function from your own package. The pattern to keep is:

* profiles registered once, chosen by the HYPOTHESIS_PROFILE environment
  variable (move the three register_profile calls to `tests/conftest.py` when
  the repo has more than one property-test file);
* `mutation` is small and derandomised, so mutmut gets the same answer on every
  run instead of a flaky one (it re-runs the tests once per mutant);
* properties state what is always true, not one example.
"""

from __future__ import annotations

import os

from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

settings.register_profile("dev", max_examples=50)
settings.register_profile("ci", max_examples=500, deadline=None)
settings.register_profile(
    "mutation",
    max_examples=20,
    derandomize=True,
    deadline=None,
    suppress_health_check=[HealthCheck.too_slow],
)
# An unknown name raises hypothesis.errors.InvalidArgument: a typo in CI fails loudly.
settings.load_profile(os.environ.get("HYPOTHESIS_PROFILE", "dev"))


def normalise(text: str) -> str:
    """Example function under test: collapse runs of whitespace to single spaces."""
    return " ".join(text.split())


@given(st.text())
def test_normalise_is_idempotent(text: str) -> None:
    once = normalise(text)
    assert normalise(once) == once


@given(st.text())
def test_normalise_never_has_leading_trailing_or_double_spaces(text: str) -> None:
    out = normalise(text)
    assert out == out.strip()
    assert "  " not in out


WORDS = st.text(alphabet=st.characters(blacklist_categories=("Z", "C")), min_size=1)


@given(st.lists(WORDS, min_size=1))
def test_normalise_keeps_every_word_in_order(words: list[str]) -> None:
    # Words have no whitespace in them, so joining and normalising must give them back.
    assert normalise(" ".join(words)).split(" ") == words
