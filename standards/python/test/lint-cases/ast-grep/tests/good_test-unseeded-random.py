import random
import uuid
from random import Random


def test_roll() -> None:
    rng = random.Random(7)
    assert 1 <= rng.randint(1, 6) <= 6
    assert Random(7).random() < 1


def test_the_seeded_module() -> None:
    random.seed(7)
    assert uuid.UUID(int=7).int == 7
