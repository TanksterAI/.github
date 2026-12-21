import random
import uuid
from math import (
    floor,  # unlike what comes from random import choice
)
from random import Random
from uuid import myuuid4, uuid5, uuid47  # type: ignore[attr-defined]  # reason: made up here

import my.random as dice  # type: ignore[import-not-found]  # reason: made up here


class Game:
    random = Random(7)
    uuid = uuid


def test_roll() -> None:
    rng = random.Random(7)
    assert 1 <= rng.randint(1, 6) <= 6
    assert Random(7).random() < 1


def test_the_seeded_module() -> None:
    random.seed(7)
    assert uuid.UUID(int=7).int == 7
    assert random.Random(7).randint(1, 6) == floor(random.Random(7).randint(1, 6))


def test_a_seeded_generator_held_elsewhere() -> None:
    game = Game()
    assert game.random.choice([1]) == 1
    assert game.uuid.uuid4
    assert uuid5(uuid.NAMESPACE_DNS, "x") == uuid5(uuid.NAMESPACE_DNS, "x")
    assert dice
    assert myuuid4 != uuid47
    assert uuid.uuid47  # type: ignore[attr-defined]  # reason: made up here
