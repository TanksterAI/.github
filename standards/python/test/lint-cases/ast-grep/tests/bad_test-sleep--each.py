import asyncio
import time
from time import sleep
from asyncio import gather, sleep as pause
from anyio import sleep as rest
from trio import (
    sleep as wait,
)
import anyio
import trio


async def test_wait() -> None:
    await anyio.sleep(1)
    await trio.sleep(1)
    await asyncio.sleep(0.1)
    time.sleep(0.1)
    await asyncio.sleep(float(0) + 1)
    assert gather
