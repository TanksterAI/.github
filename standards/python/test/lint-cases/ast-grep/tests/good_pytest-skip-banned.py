import unittest
from dataclasses import (
    dataclass,  # unlike what comes from pytest import skip and friends
)
from unittest import mock, noskip, skipping  # type: ignore[attr-defined]  # reason: names made up here

import my_unittest as helpers  # type: ignore[import-not-found]  # reason: made up here
import pytest


class Lines:
    skip = 1

    def __init__(self) -> None:
        self.at = 0

    def skip_to(self, at: int) -> int:
        self.at = at
        return at


@pytest.mark.parametrize("at", [1, 2])
def test_ok(at: int) -> None:
    lines = Lines()
    reader = mock.Mock()
    reader.skip(4)
    reader.xfail()
    reader.skip.assert_called_once_with(4)
    assert lines.skip_to(at) == at
    assert Lines.skip == 1


@pytest.mark.slow
class TestSkip(unittest.TestCase):
    def test_skips_blank_lines(self) -> None:
        assert Lines().skip_to(3) == 3


@dataclass
class Mark:
    skip: int = 1
    skipTests: int = 2
    noskipTest: int = 3


@dataclass
class Page:
    mark: Mark


def test_names_that_only_look_like_a_skip() -> None:
    page = Page(Mark())
    mark = mock.Mock()
    mark.skipped(3)
    assert page.mark.skip + page.mark.skipTests == page.mark.noskipTest
    assert (helpers, noskip, skipping) != (mark, mark, mark)
