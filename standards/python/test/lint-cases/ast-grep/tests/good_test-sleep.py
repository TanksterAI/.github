import asyncio


async def test_yields(fake_clock: object) -> None:
    await asyncio.sleep(0)
    assert fake_clock is not None


def test_the_injected_clock(fake_clock: object) -> None:
    fake_clock.sleep(5)
    assert fake_clock is not None
