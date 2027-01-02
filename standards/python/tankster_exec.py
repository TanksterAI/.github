# ruff: noqa: E501, EXE001, FURB167, RUF100, TRY004  # reason: managed file, linted in the standards
# fmt: off
"""The one place a repository starts another program.

Managed by the Tankster standards (standards/python/tankster_exec.py): do not edit it in a
repository. Ruff refuses `subprocess`, the `os` process calls and asyncio's everywhere else, tests
aside. What this module holds, so that no caller has to:

- the program is one of `Tool`, found on PATH at an absolute path; adding one is a change to the
  standards;
- the arguments are a sequence of strings handed over as they are, so no shell reads them;
- stdin is closed, so a program cannot read the caller's (an MCP server's stdin is its
  protocol stream);
- output is captured, so it cannot land on the caller's stdout;
- a timeout is required, and on POSIX it stops the programs the tool started too;
- yt-dlp reads no configuration file, and its final argument must be an http(s) address after
  `--`. Only that one is checked: anything before the `--` that is not an option is an address too.

What it does not do:

- It does not judge the other arguments: a value that starts with `-` is still read as an option
  (for yt-dlp that can run a command), so pass file names as absolute paths and check what a user
  supplies.
- Output is held whole in memory and decoded as text: have a program write large or binary
  output to a file.
- The program runs in a process group of its own, so a signal sent to the caller's group
  (SIGTERM, SIGHUP, SIGQUIT) does not reach it: if that ends the caller, the program runs on
  with nothing left to time it out.
- The program inherits the environment and working directory.
- Arguments appear in the errors raised, and the end of a failed program's stderr is logged, so
  keep secrets out of both.
"""

from __future__ import annotations

import contextlib
import enum
import logging
import math
import os
import shutil
import signal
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
# How long to wait for the output of a program that has just been killed.
_REAP_SECONDS = 10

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
    # By identity: an object can claim to equal a member. Naming each one also keeps dead-code
    # tools quiet in a repository that runs only some.
    if not any(tool is t for t in (Tool.FFMPEG, Tool.FFPROBE, Tool.YT_DLP)):
        raise TypeError(f"not a permitted tool: {tool!r}")
    path = shutil.which(tool.value)
    # A relative entry on PATH would run whatever sits in the current directory.
    if path is None or not os.path.isabs(path):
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
    options: list[str] = []
    if tool is Tool.YT_DLP:
        # An earlier "--" would end the options there and make all that follows an input.
        one = list(args[-2:-1]) == ["--"] and "--" not in args[:-2]
        if not one or not args[-1].lower().startswith(("http://", "https://")):
            raise ValueError("yt-dlp arguments must end with '--' and one http(s) address")
        options = ["--ignore-config"]
    command = [find(tool), *options, *args]
    done = _wait(command, timeout)
    if check and done.returncode != 0:
        tail = done.stderr[-_STDERR_TAIL:]
        logger.warning("%s exited %d: %s", tool.value, done.returncode, tail)
        raise CalledProcessError(done.returncode, command, done.stdout, done.stderr)
    return done


def _wait(command: list[str], timeout: float) -> CompletedProcess[str]:
    """Run `command` in a process group of its own.

    None of that group is left running if the wait is cut short.
    """
    with subprocess.Popen(  # noqa: S603  # reason: a program from Tool, an argument list, no shell
        command,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        errors="replace",
        start_new_session=True,
    ) as process:
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except BaseException:
            _kill(process)
            raise
    return CompletedProcess(command, process.returncode, stdout, stderr)


def _kill(process: subprocess.Popen[str]) -> None:
    """Kill the program and, where there are process groups, everything it started."""
    if hasattr(os, "killpg"):
        # The group is gone when everything in it has already exited.
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
    else:
        process.kill()
    # Something that left the group can still hold the pipes open.
    with contextlib.suppress(subprocess.TimeoutExpired):
        process.communicate(timeout=_REAP_SECONDS)
