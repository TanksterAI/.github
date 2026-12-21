import datetime as dt
from time import gmtime, struct_time


def test_clock() -> None:
    now = 1_700_000_000
    assert isinstance(gmtime(now), struct_time)
    assert dt.datetime.fromtimestamp(now, dt.UTC).year > dt.date(2000, 1, 1).year
