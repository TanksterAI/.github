from time import sleep
from asyncio import gather, sleep as pause
import anyio
import trio


async def test_wait() -> None:
    await anyio.sleep(1)
    await trio.sleep(1)
    assert gather
