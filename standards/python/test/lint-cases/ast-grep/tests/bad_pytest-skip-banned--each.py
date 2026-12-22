import pytest as pt
import unittest as ut
from pytest import skip as later
from pytest import xfail
from pytest import importorskip
from pytest import mark as m
from unittest import skipIf
from unittest import skipUnless
from unittest import expectedFailure
from unittest.case import SkipTest
import unittest

import pytest
from pytest import mark


@mark.skipif(True, reason="x")
@unittest.skipIf(True, "x")
@unittest.skipUnless(True, "x")
@unittest.expectedFailure
@unittest.skip("x")
def test_a() -> None:
    raise unittest.SkipTest("x")


@pytest.mark.xfail
@pytest.mark.skipif(True, reason="x")
@mark.skip
def test_b(self) -> None:
    pytest.importorskip("x")
    pytest.xfail("x")
    raise pytest.skip.Exception("x")


def test_c(self) -> None:
    self.skipTest("x")
