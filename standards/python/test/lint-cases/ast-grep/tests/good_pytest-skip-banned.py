import unittest
from unittest import mock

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
