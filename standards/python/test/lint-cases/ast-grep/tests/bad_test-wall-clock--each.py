import time
from datetime import date, datetime
from time import monotonic


def test_clock() -> None:
    assert time.perf_counter()
    assert time.time_ns()
    assert datetime.utcnow()
    assert date.today()
