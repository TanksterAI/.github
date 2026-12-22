import asyncio


async def work() -> int:
    return 1


async def main() -> None:
    asyncio.ensure_future(work())
