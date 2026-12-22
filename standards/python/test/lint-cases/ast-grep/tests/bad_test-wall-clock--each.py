import datetime as dt
import time
from datetime import date, datetime
from time import monotonic
from time import perf_counter_ns
from time import time as now


def test_clock() -> None:
    assert time.perf_counter()
    assert time.time_ns()
    assert time.monotonic_ns()
    assert datetime.utcnow()
    assert date.today()
    assert datetime.today()
    assert datetime.now()
    assert dt.datetime.now(dt.UTC)
