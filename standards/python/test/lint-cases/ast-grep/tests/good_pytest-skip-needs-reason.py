import pytest


@pytest.mark.skip(reason="the service is down until the next release")
def test_later() -> None:
    assert True
