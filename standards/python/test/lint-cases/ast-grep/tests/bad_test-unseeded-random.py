import random


def test_roll() -> None:
    assert 1 <= random.randint(1, 6) <= 6
