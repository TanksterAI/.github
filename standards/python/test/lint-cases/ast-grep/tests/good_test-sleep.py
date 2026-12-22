import asyncio
from asyncio import nosleep, sleeping  # type: ignore[attr-defined]  # reason: made up here


class Clock:
    now = 0

    @property
    def asyncio(self) -> "Clock":
        return self

    def sleep(self, seconds: int) -> None:
        self.now += seconds


async def test_yields(fake_clock: object) -> None:
    await asyncio.sleep(0)
    assert fake_clock is not None


def test_the_injected_clock() -> None:
    clock = Clock()
    clock.sleep(5)
    clock.asyncio.sleep(1)
    assert clock.now == 6
    assert nosleep != sleeping
