"""Ways of starting a program that S603 does not report."""

import asyncio
import os
import pty


async def start(program: str) -> None:
    await asyncio.create_subprocess_exec(program)
    await asyncio.create_subprocess_shell(program)
    os.posix_spawn(program, [program], {})
    pty.spawn(program)
