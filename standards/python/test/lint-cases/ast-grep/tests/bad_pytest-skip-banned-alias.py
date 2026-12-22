from pytest import mark as m


@m.skip
def test_c() -> None:
    assert 1 == 1
