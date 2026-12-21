import random
import uuid
import random as rnd
import os, random as dice
from random import randint
from random import Random, choice
from uuid import uuid4


def test_ids() -> None:
    assert uuid.uuid4()
    assert uuid.uuid1()
    pick = random.random
    random.seed()
    assert random.Random()
    assert Random()
    assert random.SystemRandom()
    assert pick()
    random.seeded()
