from dataclasses import dataclass


@dataclass(frozen=True)
class Sides:
    a: int
    b: int
    c: int
    d: int
    e: int
    f: int


def box(sides: Sides) -> int:
    return sides.a + sides.b + sides.c + sides.d + sides.e + sides.f
