import random


def test_roll() -> None:
    rng = random.Random(7)
    assert 1 <= rng.randint(1, 6) <= 6
