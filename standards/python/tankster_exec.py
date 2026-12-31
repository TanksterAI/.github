# ruff: noqa: E501, EXE001, FURB167, RUF100, TRY004  # reason: managed file, linted in the standards
# fmt: off
"""The one place a repository starts another program.

Managed by the Tankster standards (standards/python/tankster_exec.py): do not edit it in a
repository. Ruff refuses `subprocess`, the `os` process calls and asyncio's everywhere else, tests
aside. What this module holds, so that no caller has to:

- the program is one of `Tool`, found on PATH; adding one is a change to the standards;
- the arguments are a sequence of strings handed over as they are, so no shell reads them;
- stdin is closed, so a program cannot read the caller's (an MCP server's stdin is its
  protocol stream);
- output is captured, so it cannot land on the caller's stdout;
- a timeout is required.

It does not judge the arguments: a value that starts with `-` is still read as an option, so
pass file names as absolute paths and check what a user supplies.
"""

from __future__ import annotations

import enum
import logging
import math
import shutil
import subprocess  # noqa: TID251  # reason: this module is the one permitted way to start a program
from collections.abc import Sequence

__all__ = [
    "CalledProcessError",
    "CompletedProcess",
    "TimeoutExpired",
    "Tool",
    "ToolMissingError",
    "find",
    "run",
]

logger = logging.getLogger(__name__)

_STDERR_TAIL = 2000

# Given out again so that callers can catch and type them without importing subprocess.
CalledProcessError = subprocess.CalledProcessError
CompletedProcess = subprocess.CompletedProcess
TimeoutExpired = subprocess.TimeoutExpired


class Tool(enum.Enum):
    """Every program a repository may start."""

    FFMPEG = "ffmpeg"
    FFPROBE = "ffprobe"
    YT_DLP = "yt-dlp"


class ToolMissingError(RuntimeError):
    """The program is not on PATH."""


def find(tool: Tool) -> str:
    """The full path of `tool`, or ToolMissingError."""
    if not isinstance(tool, Tool):
        raise TypeError(f"not a permitted tool: {tool!r}")
    path = shutil.which(tool.value)
    if path is None:
        raise ToolMissingError(f"{tool.value} is not installed")
    return path


def run(
    tool: Tool, args: Sequence[str], *, timeout: float, check: bool = True
) -> CompletedProcess[str]:
    """Run `tool` with `args` and wait.

    Raises TimeoutExpired, and with `check` CalledProcessError.
    """
    if isinstance(args, str):
        raise TypeError("args must be a sequence of arguments, not one string")
    if not 0 < timeout < math.inf:
        raise ValueError(f"timeout must be a positive number of seconds, not {timeout!r}")
    command = [find(tool), *args]
    done = subprocess.run(  # noqa: S603  # reason: a program from Tool, an argument list, no shell
        command,
        check=False,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    if check and done.returncode != 0:
        logger.warning("%s exited %d: %s", tool.value, done.returncode, done.stderr[-_STDERR_TAIL:])
        raise CalledProcessError(done.returncode, command, done.stdout, done.stderr)
    return done
