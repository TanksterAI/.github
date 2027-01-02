#!/usr/bin/env python3
"""Tests for lint/ratchet.py: standard library only."""

# ruff: noqa: PT009, S603  # reason: unittest style and fixed commands run in temp directories
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "ratchet.py"

# The shared file is byte-identical in every language PR. Changing ratchet.py means
# changing this hash in all of them in the same change.
SHARED_SHA256 = "e30c3a59fa13870c42511b074671e83ee6fee0b20ec416d74787be09634ff70b"


def run(args: list[str], stdin: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-I", str(SCRIPT), *args],
        input=stdin,
        capture_output=True,
        text=True,
        check=False,
    )


def ruff_report(codes: list[str]) -> str:
    return json.dumps([{"code": c, "filename": "a.py"} for c in codes])


class Ratchet(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp(prefix="ratchet-"))
        # runs after a failing test too
        self.addCleanup(shutil.rmtree, self.dir)
        self.base = self.dir / "baseline.json"
        self.base.write_text(json.dumps({"C901": 2, "PLR0912": 1}))

    def args(self, *extra: str) -> list[str]:
        return ["--format", "ruff", "--baseline", str(self.base), *extra]

    def test_equal_counts_pass(self) -> None:
        r = run(self.args(), ruff_report(["C901", "C901", "PLR0912"]))
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_a_rise_fails_and_names_the_rule(self) -> None:
        r = run(self.args(), ruff_report(["C901", "C901", "C901", "PLR0912"]))
        self.assertEqual(r.returncode, 1)
        self.assertIn("C901: 2 -> 3", r.stderr)

    def test_a_new_rule_fails(self) -> None:
        r = run(self.args(), ruff_report(["C901", "C901", "PLR0912", "PLR1702"]))
        self.assertEqual(r.returncode, 1)
        self.assertIn("PLR1702: 0 -> 1", r.stderr)

    def test_a_fall_passes_and_update_locks_it_in(self) -> None:
        r = run(self.args(), ruff_report(["C901"]))
        self.assertEqual(r.returncode, 0)
        self.assertIn("fell", r.stdout)
        run(self.args("--update"), ruff_report(["C901"]))
        self.assertEqual(json.loads(self.base.read_text()), {"C901": 1})
        # the lowered baseline now fails the old count
        r = run(self.args(), ruff_report(["C901", "C901"]))
        self.assertEqual(r.returncode, 1)

    def test_update_never_raises_a_count(self) -> None:
        r = run(self.args("--update"), ruff_report(["C901"] * 5 + ["PLR0912"]))
        self.assertEqual(r.returncode, 1)
        self.assertEqual(json.loads(self.base.read_text()), {"C901": 2, "PLR0912": 1})

    def test_missing_baseline_needs_init(self) -> None:
        self.base.unlink()
        self.assertEqual(run(self.args(), ruff_report([])).returncode, 2)
        self.assertEqual(run(self.args("--update"), ruff_report(["C901"])).returncode, 2)
        self.assertFalse(self.base.exists())
        r = run(self.args("--update", "--init"), ruff_report(["C901", "C901"]))
        self.assertEqual(r.returncode, 0)
        self.assertEqual(json.loads(self.base.read_text()), {"C901": 2})

    def test_an_unreadable_baseline_is_a_usage_error_not_a_rise(self) -> None:
        self.base.unlink()
        self.base.mkdir()  # an OSError on reading, which permissions would not give root
        r = run(self.args(), ruff_report([]))
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("cannot read input", r.stderr)

    def test_bad_input_is_a_usage_error_not_a_pass(self) -> None:
        self.assertEqual(run(self.args(), "not json").returncode, 2)
        self.base.write_text('{"C901": -1}')
        self.assertEqual(run(self.args(), ruff_report([])).returncode, 2)

    def test_counts_that_are_not_counts_are_an_input_error(self) -> None:
        for bad in ("-1", "true", "1.5", '"1"', "null"):
            with self.subTest(bad):
                self.base.write_text('{"R": 1}')
                args = ["--format", "counts", "--baseline", str(self.base), "--update"]
                self.assertEqual(run(args, f'{{"R": {bad}}}').returncode, 2)
                self.assertEqual(json.loads(self.base.read_text()), {"R": 1})

    def test_a_boolean_in_the_baseline_is_refused(self) -> None:
        self.base.write_text('{"C901": true}')
        self.assertEqual(run(self.args(), ruff_report([])).returncode, 2)

    def test_clippy_lines_are_counted_once_per_location(self) -> None:
        span = {"is_primary": True, "file_name": "src/lib.rs", "line_start": 3, "column_start": 1}
        line = json.dumps(
            {
                "reason": "compiler-message",
                "message": {"code": {"code": "clippy::too_many_lines"}, "spans": [span]},
            }
        )
        self.base.write_text("{}")
        noise = 'not json\n{"reason":"build-finished","success":true}'
        r = run(["--format", "clippy", "--baseline", str(self.base)], f"{line}\n{line}\n{noise}\n")
        self.assertEqual(r.returncode, 1)
        self.assertIn("clippy::too_many_lines: 0 -> 1", r.stderr)

    def test_clippy_level_filter_keeps_only_that_level(self) -> None:
        span = {"is_primary": True, "file_name": "src/lib.rs", "line_start": 1, "column_start": 1}

        def msg(code: str, level: str, line: int) -> str:
            sp = [{**span, "line_start": line}]
            body = {"code": {"code": code}, "spans": sp, "level": level}
            return json.dumps({"reason": "compiler-message", "message": body})

        text = "\n".join(
            [
                msg("clippy::unwrap_used", "error", 1),
                msg("clippy::too_many_lines", "warning", 2),
                '{"reason":"build-finished","success":true}',
            ]
        )
        self.base.write_text(json.dumps({"clippy::too_many_lines": 1}))
        args = ["--format", "clippy", "--baseline", str(self.base)]
        self.assertEqual(run([*args, "--level", "warning"], text).returncode, 0)
        self.assertEqual(run(args, text).returncode, 1)  # without the filter the error counts too
        self.assertEqual(
            run(
                ["--format", "ruff", "--baseline", str(self.base), "--level", "warning"], "[]"
            ).returncode,
            2,
        )

    def test_golangci_report_is_counted_by_linter(self) -> None:
        report = json.dumps({"Issues": [{"FromLinter": "gocognit"}, {"FromLinter": "gocognit"}]})
        self.base.write_text(json.dumps({"gocognit": 2}))
        self.assertEqual(
            run(["--format", "golangci", "--baseline", str(self.base)], report).returncode, 0
        )
        self.base.write_text(json.dumps({"gocognit": 1}))
        self.assertEqual(
            run(["--format", "golangci", "--baseline", str(self.base)], report).returncode, 1
        )


    def test_the_shared_file_is_the_pinned_copy(self) -> None:
        import hashlib

        digest = hashlib.sha256(SCRIPT.read_bytes()).hexdigest()
        self.assertEqual(digest, SHARED_SHA256)

    def test_empty_input_fails_closed_and_writes_nothing(self) -> None:
        # a missing binary or a crashed tool leaves standard input empty: never a pass
        before = self.base.read_text()
        self.assertEqual(run(self.args(), "").returncode, 2)
        self.assertEqual(run(self.args("--update"), "").returncode, 2)
        self.assertEqual(run(self.args("--update"), "   \n").returncode, 2)
        self.assertEqual(self.base.read_text(), before)

    def test_crash_shaped_output_is_rejected_for_every_format(self) -> None:
        self.assertEqual(run(self.args(), "{}").returncode, 2)  # ruff wants an array
        self.assertEqual(
            run(["--format", "clippy", "--baseline", str(self.base)], '{"reason":"compiler-message"}').returncode,
            2,  # cargo never finished: no build-finished line
        )
        self.assertEqual(
            run(["--format", "golangci", "--baseline", str(self.base)], "{}").returncode, 2
        )
        self.assertEqual(
            run(["--format", "counts", "--baseline", str(self.base)], "[]").returncode, 2
        )

    def assert_input_error(self, fmt: str, stdin: str) -> None:
        before = self.base.read_text()
        args = ["--format", fmt, "--baseline", str(self.base)]
        for extra in ([], ["--update"]):
            self.assertEqual(run([*args, *extra], stdin).returncode, 2, stdin)
        self.assertEqual(self.base.read_text(), before)
        self.base.unlink()
        self.assertEqual(run([*args, "--update", "--init"], stdin).returncode, 2, stdin)
        self.assertFalse(self.base.exists())
        self.base.write_text(before)

    def test_a_file_ruff_could_not_lint_is_an_input_error(self) -> None:
        for item in (
            {"code": None},
            {},
            {"code": ""},
            {"code": "invalid-syntax"},
            {"code": "E902"},
        ):
            self.assert_input_error("ruff", json.dumps([{"filename": "a.py", **item}]))

    def test_a_failed_cargo_build_is_an_input_error(self) -> None:
        self.assert_input_error("clippy", '{"reason":"build-finished","success":false}')
        self.assert_input_error("clippy", '{"reason":"build-finished"}')

    def test_code_golangci_could_not_check_is_an_input_error(self) -> None:
        for report in (
            {"Issues": [{"FromLinter": "typecheck"}]},
            {"Issues": [{}]},
            {"Issues": [], "Report": {"Error": "failed to load packages"}},
        ):
            self.assert_input_error("golangci", json.dumps(report))

    def test_update_writes_nothing_when_any_count_rose(self) -> None:
        # a half-applied update that lowers one rule and refuses another is never written
        before = self.base.read_text()
        r = run(self.args("--update"), ruff_report(["PLR0912"] * 5))
        self.assertEqual(r.returncode, 1)
        self.assertEqual(self.base.read_text(), before)
        self.assertIn("nothing written", r.stderr)

    def test_update_lowers_every_fall_when_nothing_rose(self) -> None:
        r = run(self.args("--update"), ruff_report(["PLR0912"]))
        self.assertEqual(r.returncode, 0)
        self.assertEqual(json.loads(self.base.read_text()), {"PLR0912": 1})


if __name__ == "__main__":
    unittest.main(verbosity=2)
