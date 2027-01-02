#!/usr/bin/env python3
"""The process runner the standards ship (tankster_exec.py). Standard library only.

    python3 standards/python/test/test_tankster_exec.py
"""

# ruff: noqa: PT009, PT027  # reason: unittest style
from __future__ import annotations

import importlib.util
import math
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parent.parent / "tankster_exec.py"
spec = importlib.util.spec_from_file_location("tankster_exec", SOURCE)
assert spec is not None
assert spec.loader is not None
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class Runner(unittest.TestCase):
    def setUp(self) -> None:
        self.bin = Path(tempfile.mkdtemp(prefix="exec-"))
        self.addCleanup(shutil.rmtree, self.bin, ignore_errors=True)
        self.path = os.environ.get("PATH", "")
        os.environ["PATH"] = str(self.bin)
        self.addCleanup(os.environ.__setitem__, "PATH", self.path)

    def fake(self, body: str, name: str = "ffmpeg") -> None:
        """A program on PATH that runs `body` in this interpreter."""
        script = self.bin / name
        script.write_text(f"#!{sys.executable}\nimport sys, time\n{body}\n", encoding="utf-8")
        script.chmod(0o755)

    def test_arguments_arrive_as_written_with_no_shell(self) -> None:
        self.fake("print(sys.argv[1:])")
        done = runner.run(runner.Tool.FFMPEG, ["a b", "$HOME", ";ls", "*"], timeout=30)
        self.assertEqual(done.stdout.strip(), "['a b', '$HOME', ';ls', '*']")

    def test_stdin_is_closed(self) -> None:
        self.fake("print(repr(sys.stdin.read()))")
        read, write = os.pipe()
        os.write(write, b"protocol")
        os.close(write)
        saved = os.dup(0)
        os.dup2(read, 0)
        try:
            done = runner.run(runner.Tool.FFMPEG, [], timeout=30)
        finally:
            os.dup2(saved, 0)
            os.close(saved)
            os.close(read)
        self.assertEqual(done.stdout.strip(), "''")

    def test_a_program_past_its_timeout_is_stopped(self) -> None:
        self.fake("time.sleep(60)")
        with self.assertRaises(runner.TimeoutExpired):
            runner.run(runner.Tool.FFMPEG, [], timeout=0.5)

    def test_a_timeout_is_required_and_finite(self) -> None:
        self.fake("pass")
        with self.assertRaises(TypeError):
            runner.run(runner.Tool.FFMPEG, [])
        with self.assertRaises(TypeError):
            runner.run(runner.Tool.FFMPEG, [], timeout=None)
        for bad in (0, -1, math.inf, math.nan):
            with self.subTest(timeout=bad), self.assertRaises(ValueError):
                runner.run(runner.Tool.FFMPEG, [], timeout=bad)

    def test_only_a_listed_tool_and_only_a_list_of_arguments(self) -> None:
        self.fake("pass")
        with self.assertRaises(TypeError):
            runner.run("ffmpeg", [], timeout=5)
        with self.assertRaises(TypeError):
            runner.run(runner.Tool.FFMPEG, "-version", timeout=5)

    def test_an_object_that_claims_to_equal_a_tool_is_refused(self) -> None:
        class Claims:
            value = "sh"
            __hash__ = object.__hash__

            def __eq__(self, other: object) -> bool:
                return True

        with self.assertRaises(TypeError):
            runner.find(Claims())

    def test_a_missing_tool_is_named(self) -> None:
        with self.assertRaisesRegex(runner.ToolMissingError, "ffprobe is not installed"):
            runner.run(runner.Tool.FFPROBE, [], timeout=5)

    def test_a_failure_raises_unless_the_caller_reads_the_code(self) -> None:
        self.fake("sys.stderr.write('boom'); sys.exit(3)")
        with self.assertLogs("tankster_exec", "WARNING") as logged, self.assertRaises(
            subprocess.CalledProcessError
        ) as failed:
            runner.run(runner.Tool.FFMPEG, [], timeout=30)
        self.assertEqual((failed.exception.returncode, failed.exception.stderr), (3, "boom"))
        self.assertIn("boom", logged.output[0])
        done = runner.run(runner.Tool.FFMPEG, [], timeout=30, check=False)
        self.assertEqual(done.returncode, 3)

    def test_a_timeout_stops_what_the_program_started(self) -> None:
        marker = self.bin / "late"
        child = f"import time; time.sleep(2); open({str(marker)!r}, 'w')"
        self.fake(
            f"import subprocess; subprocess.Popen([sys.executable, '-c', {child!r}]); time.sleep(60)"
        )
        with self.assertRaises(runner.TimeoutExpired):
            runner.run(runner.Tool.FFMPEG, [], timeout=1)
        time.sleep(2.5)
        self.assertFalse(marker.exists())

    @unittest.skipUnless(hasattr(signal, "SIGALRM"), "needs POSIX signals")
    def test_an_interrupt_stops_what_the_program_started(self) -> None:
        marker = self.bin / "late"
        child = f"import time; time.sleep(3); open({str(marker)!r}, 'w')"
        self.fake(
            f"import subprocess; subprocess.Popen([sys.executable, '-c', {child!r}]); time.sleep(60)"
        )

        def interrupt(*_: object) -> None:
            raise KeyboardInterrupt

        self.addCleanup(signal.signal, signal.SIGALRM, signal.signal(signal.SIGALRM, interrupt))
        self.addCleanup(signal.alarm, 0)
        signal.alarm(1)
        with self.assertRaises(KeyboardInterrupt):
            runner.run(runner.Tool.FFMPEG, [], timeout=30)
        time.sleep(3.5)
        self.assertFalse(marker.exists())

    def test_a_program_found_by_a_relative_path_is_refused(self) -> None:
        self.fake("pass")
        os.environ["PATH"] = "."
        cwd = Path.cwd()
        os.chdir(self.bin)
        self.addCleanup(os.chdir, cwd)
        with self.assertRaises(runner.ToolMissingError):
            runner.run(runner.Tool.FFMPEG, [], timeout=5)

    def test_yt_dlp_reads_no_configuration_and_takes_the_address_after_a_separator(self) -> None:
        self.fake("print(sys.argv[1:])", "yt-dlp")
        url = "HTTPS://example.com/v"
        done = runner.run(runner.Tool.YT_DLP, ["--no-playlist", "--", url], timeout=30)
        self.assertEqual(done.stdout.strip(), str(["--ignore-config", "--no-playlist", "--", url]))
        earlier = ["--", "file:///tmp/input", "--", url]
        for bad in ([], [url], ["--", "--exec=x"], ["--exec=x", url], ["--", "file:///etc"], earlier):
            with self.subTest(args=bad), self.assertRaises(ValueError):
                runner.run(runner.Tool.YT_DLP, bad, timeout=30)


if __name__ == "__main__":
    unittest.main()
