#!/usr/bin/env python3
"""Proves the Python baseline in standards/python works on a real fixture project.

Plain script, standard library only. Run it from anywhere:

    python3 standards/python/test/test_python_standards.py

It builds a throwaway uv project in a temp directory (nothing is installed into
the repository), installs the pinned tools there with `uv sync`, and checks that
every config parses and does its job. It needs `uv` on PATH and network access
to PyPI (set UV_CACHE_DIR to reuse a cache). Set STD_PY_KEEP=1 to keep the temp
directory for inspection.
"""

# ruff: noqa: PT009, PT027, S101, S603  # reason: unittest style and plain asserts on purpose; fixed tool commands in temp dirs
from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from types import ModuleType
from unittest import mock

HERE = Path(__file__).resolve().parent
STD = HERE.parent
MUTMUT_DIFF = STD / "mutmut-diff.py"

# The pins and the dev-group come from versions.toml, the one place they are written.
VERSIONS = tomllib.loads((STD / "versions.toml").read_text(encoding="utf-8"))
PINS = VERSIONS["tools"]
TOOLS_IN_DEV_GROUP = VERSIONS["dev-group"]["tools"]

TYPED = '''\
"""A small, fully typed module."""

from __future__ import annotations


def add(x: int, y: int) -> int:
    return x + y


def clamp(value: int, low: int, *, high: int) -> int:
    return max(low, min(value, high))
'''

UNTYPED = """\
def add(x, y):
    return x + y
"""

BAD_LINT = """\
import os


def f(x: int) -> int:
    try:
        return int(eval("1"))
    except:
        return x
"""

BAD_FORMAT = "def f( x:int )->int :\n    return   x\n"

TEST_CALC = """\
from fixture_pkg.calc import add, clamp
from fixture_pkg.service.use import quadruple


def test_add() -> None:
    assert add(1, 2) == 3


def test_layers() -> None:
    assert quadruple(2) == 8


def test_clamp() -> None:
    assert clamp(5, 0, high=3) == 3
    assert clamp(-1, 0, high=3) == 0
    assert clamp(2, 0, high=3) == 2
"""


def run(
    cmd: list[str],
    cwd: Path,
    env: dict[str, str] | None = None,
    check: bool = False,
) -> subprocess.CompletedProcess[str]:
    full_env = {**os.environ, **(env or {})}
    full_env.pop("VIRTUAL_ENV", None)
    return subprocess.run(cmd, cwd=cwd, env=full_env, capture_output=True, text=True, check=check)


def fragment_text() -> str:
    """The standard tables (synced, identical everywhere)."""
    return (STD / "pyproject.fragment.toml").read_text(encoding="utf-8")


def repo_text() -> str:
    """The repo-owned tables (a seed, copied once)."""
    return (STD / "pyproject.repo.toml").read_text(encoding="utf-8")


def combined_text() -> str:
    """What a repo's pyproject.toml holds once both files are in."""
    return fragment_text() + "\n" + repo_text()


_HEADER = re.compile(r"^\[(?P<name>[^\[\]]+)\]\s*(?:#.*)?$", re.M)


def table_names(text: str) -> list[str]:
    """The `[table]` headers of a TOML text, in order (array tables are not used here)."""
    return [m["name"].strip() for m in _HEADER.finditer(text)]


def deep_merge(a: dict[str, object], b: dict[str, object]) -> dict[str, object]:
    out = dict(a)
    for key, val in b.items():
        cur = out.get(key)
        out[key] = deep_merge(cur, val) if isinstance(cur, dict) and isinstance(val, dict) else val
    return out


def load_mutmut_diff() -> ModuleType:
    spec = importlib.util.spec_from_file_location("mutmut_diff", MUTMUT_DIFF)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Fixture:
    """A uv project in a temp dir: the fragment + pinned tools + a typed package."""

    root: Path
    tmp: Path

    @classmethod
    def build(cls) -> Fixture:
        self = cls()
        self.tmp = Path(tempfile.mkdtemp(prefix="std-py-"))
        self.root = self.tmp / "proj"
        (self.root / "src" / "fixture_pkg").mkdir(parents=True)
        (self.root / "tests").mkdir()
        deps = "\n".join(f'    "{n}=={PINS[n]}",' for n in TOOLS_IN_DEV_GROUP)
        head = (
            "[project]\n"
            'name = "fixture-pkg"\nversion = "0.0.0"\nrequires-python = ">=3.11"\n\n'
            f"[dependency-groups]\ndev = [\n{deps}\n]\n\n"
            "[tool.uv]\npackage = false\n\n"
        )
        frag = combined_text().replace("your_package", "fixture_pkg")
        (self.root / "pyproject.toml").write_text(head + frag, encoding="utf-8")
        (self.root / "src/fixture_pkg/__init__.py").write_text("", encoding="utf-8")
        (self.root / "src/fixture_pkg/calc.py").write_text(TYPED, encoding="utf-8")
        for layer in ("api", "service", "domain"):
            (self.root / "src/fixture_pkg" / layer).mkdir()
            (self.root / "src/fixture_pkg" / layer / "__init__.py").write_text("", encoding="utf-8")
        (self.root / "src/fixture_pkg/domain/rules.py").write_text(
            "def double(value: int) -> int:\n    return value * 2\n", encoding="utf-8"
        )
        (self.root / "src/fixture_pkg/service/use.py").write_text(
            "from fixture_pkg.domain.rules import double\n\n\n"
            "def quadruple(value: int) -> int:\n    return double(double(value))\n",
            encoding="utf-8",
        )
        (self.root / ".ignore").write_text(".venv\nmutants\n", encoding="utf-8")
        (self.root / "tests/test_calc.py").write_text(TEST_CALC, encoding="utf-8")
        shutil.copy(STD / "hypothesis_example_test.py", self.root / "tests/test_properties.py")
        return self

    def uv(self, *args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        return run(["uv", "run", "--frozen", *args], self.root, env)

    def venv_bin(self, name: str) -> str:
        return str(self.root / ".venv" / "bin" / name)

    def close(self) -> None:
        if os.environ.get("STD_PY_KEEP"):
            print(f"kept {self.tmp}", file=sys.stderr)
        else:
            shutil.rmtree(self.tmp, ignore_errors=True)


FIX: Fixture


def setUpModule() -> None:
    global FIX
    if shutil.which("uv") is None:
        raise unittest.SkipTest("uv is not on PATH")
    FIX = Fixture.build()
    lock = run(["uv", "lock"], FIX.root)
    assert lock.returncode == 0, lock.stdout + lock.stderr
    sync = run(["uv", "sync", "--frozen"], FIX.root)
    assert sync.returncode == 0, sync.stdout + sync.stderr


def tearDownModule() -> None:
    FIX.close()


class FilesExist(unittest.TestCase):
    def test_every_deliverable_is_present(self) -> None:
        for name in (
            "pyproject.fragment.toml",
            "pyproject.repo.toml",
            "ruff.toml",
            "ruff-ratchet.toml",
            "versions.toml",
            "commands.toml",
            "hypothesis_example_test.py",
            "mutmut-diff.py",
            "commands.md",
            "README.md",
        ):
            self.assertTrue((STD / name).is_file(), name)

    FRAGMENT_TABLES = (
        "tool.ruff.lint",
        "tool.ruff.lint.per-file-ignores",
        "tool.ruff.lint.pylint",
        "tool.ruff.lint.mccabe",
        "tool.ruff.lint.flake8-bandit",
        "tool.ruff.lint.flake8-tidy-imports",
        "tool.ruff.format",
        "tool.coverage.report",
    )
    REPO_TABLES = (
        "tool.ruff",
        "tool.ruff.lint.isort",
        "tool.mypy",
        "tool.importlinter",
        "tool.vulture",
        "tool.pytest",
        "tool.coverage.run",
        "tool.mutmut",
    )

    def test_both_files_and_their_union_parse(self) -> None:
        frag = tomllib.loads(fragment_text())
        repo = tomllib.loads(repo_text())
        both = tomllib.loads(combined_text())  # no duplicate table or key
        for table in ("ruff", "mypy", "pytest", "coverage", "mutmut"):
            self.assertIn(table, both["tool"], table)
        self.assertNotIn("mypy", frag["tool"])
        self.assertNotIn("mutmut", frag["tool"])
        self.assertNotIn("report", repo["tool"]["coverage"])
        tomllib.loads((STD / "ruff.toml").read_text(encoding="utf-8"))

    def test_each_table_is_in_exactly_one_file(self) -> None:
        frag, repo = table_names(fragment_text()), table_names(repo_text())
        self.assertEqual(sorted(frag), sorted(self.FRAGMENT_TABLES))
        self.assertEqual(sorted(repo), sorted(self.REPO_TABLES))
        self.assertEqual(set(frag) & set(repo), set())
        self.assertEqual(len(frag), len(set(frag)))
        self.assertEqual(len(repo), len(set(repo)))

    def test_repo_seed_starts_every_key_under_a_header(self) -> None:
        """Bare keys before the first table header would attach to whatever precedes the seed."""
        for text in (fragment_text(), repo_text()):
            first = next(
                ln for ln in text.splitlines() if ln.strip() and not ln.lstrip().startswith("#")
            )
            self.assertRegex(first, r"^\[[^\[]")
        for text in (fragment_text(), repo_text()):
            self.assertNotRegex(text, r"(?i)repo-specific|identical to ruff\.toml")

    def test_managed_block_is_in_the_seed_only(self) -> None:
        self.assertNotIn("mutmut-diff", fragment_text().replace("mutmut-diff.py", ""))
        self.assertNotIn("only_mutate", fragment_text())
        repo = repo_text()
        self.assertEqual(repo.count("# >>> mutmut-diff"), 1)
        self.assertEqual(repo.count("# <<< mutmut-diff"), 1)
        self.assertLess(repo.index("[tool.mutmut]"), repo.index("# >>> mutmut-diff"))
        # nothing but the block's own lines sits between the markers
        body = repo[repo.index("# >>> mutmut-diff") : repo.index("# <<< mutmut-diff")]
        self.assertEqual(table_names(body), [])

    def test_ruff_toml_matches_the_ruff_tables(self) -> None:
        """ruff.toml is the two files' [tool.ruff] tables merged, without the prefix."""
        frag = tomllib.loads(fragment_text())["tool"]["ruff"]
        repo = tomllib.loads(repo_text())["tool"]["ruff"]
        standalone = tomllib.loads((STD / "ruff.toml").read_text(encoding="utf-8"))
        self.assertEqual(deep_merge(repo, frag), standalone)

    def test_no_file_expects_the_old_single_fragment(self) -> None:
        for name in ("README.md", "commands.md", "mutmut-diff.py", "ruff.toml"):
            text = (STD / name).read_text(encoding="utf-8")
            self.assertNotIn("table from standards/python/pyproject.fragment", text, name)
            self.assertNotRegex(text, r"(?i)repo-specific", name)

    def test_no_ticket_ids_or_secrets(self) -> None:
        pattern = re.compile(r"\b[A-Z]{2,6}-\d{1,5}\b|ghp_|github_pat_|AKIA[0-9A-Z]{8}")
        for path in STD.rglob("*"):
            if (
                path.is_file()
                and "__pycache__" not in path.parts
                and "lint-cases" not in path.parts  # samples that break the rules on purpose
                and path != Path(__file__).resolve()
            ):
                text = path.read_text(encoding="utf-8", errors="ignore")
                for m in pattern.finditer(text):
                    self.fail(f"{path}: {m.group(0)}")


class Pinned(unittest.TestCase):
    def test_installed_tools_are_the_pinned_versions(self) -> None:
        out = FIX.uv(
            "python",
            "-c",
            "import importlib.metadata as m;"
            "print(*(f'{n}=={m.version(n)}' for n in "
            f"{TOOLS_IN_DEV_GROUP!r}))",
        )
        self.assertEqual(out.returncode, 0, out.stderr)
        got = set(out.stdout.split())
        want = {f"{n}=={PINS[n]}" for n in TOOLS_IN_DEV_GROUP}
        self.assertEqual(got, want)


class RuffTests(unittest.TestCase):
    def ruff(self, *args: str, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        return run([FIX.venv_bin("ruff"), *args], cwd or FIX.root)

    def test_fragment_config_accepted_and_clean_fixture_passes(self) -> None:
        self.assertEqual(self.ruff("check", ".").returncode, 0)
        self.assertEqual(self.ruff("format", "--check", ".").returncode, 0)

    def test_standalone_ruff_toml_accepted(self) -> None:
        d = FIX.tmp / "ruff-only"
        (d / "src").mkdir(parents=True)
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        (d / "src/ok.py").write_text(TYPED, encoding="utf-8")
        r = self.ruff("check", "--config", "ruff.toml", ".", cwd=d)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_lint_fails_a_bad_file_with_the_expected_rules(self) -> None:
        d = FIX.tmp / "badlint"
        d.mkdir()
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        (d / "bad.py").write_text(BAD_LINT, encoding="utf-8")
        r = self.ruff("check", "--config", "ruff.toml", "--output-format=json", ".", cwd=d)
        self.assertNotEqual(r.returncode, 0)
        # preview mode prints rule names in text output, so read the codes from JSON
        codes = {item["code"] for item in json.loads(r.stdout)}
        self.assertTrue({"F401", "E722", "S307"} <= codes, codes)

    def test_format_check_fails_unformatted_code(self) -> None:
        d = FIX.tmp / "badfmt"
        d.mkdir()
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        (d / "bad.py").write_text(BAD_FORMAT, encoding="utf-8")
        r = self.ruff("format", "--config", "ruff.toml", "--check", ".", cwd=d)
        self.assertEqual(r.returncode, 1)

    def test_asserts_are_allowed_in_tests_only(self) -> None:
        d = FIX.tmp / "asserts"
        (d / "tests").mkdir(parents=True)
        (d / "src").mkdir()
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        body = "def f(x: int) -> None:\n    assert x\n"
        (d / "tests/test_x.py").write_text(body, encoding="utf-8")
        (d / "src/x.py").write_text(body, encoding="utf-8")
        r = self.ruff("check", "--config", "ruff.toml", "--output-format=concise", ".", cwd=d)
        self.assertIn("src/x.py", r.stdout)
        self.assertNotIn("tests/test_x.py", r.stdout)

    def test_target_is_python_311(self) -> None:
        r = self.ruff("check", "--show-settings", "src/fixture_pkg/calc.py")
        self.assertRegex(r.stdout, r"target_version\s*=\s*3\.11|Py311")


class MypyTests(unittest.TestCase):
    def mypy(self, cwd: Path, *args: str) -> subprocess.CompletedProcess[str]:
        return run([FIX.venv_bin("mypy"), *args], cwd)

    def test_typed_fixture_passes_strict(self) -> None:
        r = self.mypy(FIX.root)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_strict_is_on(self) -> None:
        self.assertIs(tomllib.loads(repo_text())["tool"]["mypy"]["strict"], True)

    def test_untyped_fixture_fails(self) -> None:
        d = FIX.tmp / "untyped"
        (d / "src").mkdir(parents=True)
        shutil.copy(FIX.root / "pyproject.toml", d / "pyproject.toml")
        (d / "src/bad.py").write_text(UNTYPED, encoding="utf-8")
        r = self.mypy(d, "src")
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("no-untyped-def", r.stdout)

    def test_bare_ignore_comment_is_an_error(self) -> None:
        d = FIX.tmp / "ignore"
        (d / "src").mkdir(parents=True)
        shutil.copy(FIX.root / "pyproject.toml", d / "pyproject.toml")
        (d / "src/i.py").write_text("x: int = 'a'  # type: ignore\n", encoding="utf-8")
        r = self.mypy(d, "src")
        self.assertEqual(r.returncode, 1)
        self.assertIn("ignore-without-code", r.stdout)

    def _flagged(self, name: str, code: str, source: str) -> None:
        d = FIX.tmp / name
        (d / "src").mkdir(parents=True)
        shutil.copy(FIX.root / "pyproject.toml", d / "pyproject.toml")
        (d / "src/m.py").write_text(source, encoding="utf-8")
        r = self.mypy(d, "src")
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn(code, r.stdout)

    def test_possibly_undefined_is_an_error(self) -> None:
        self._flagged(
            "undef",
            "possibly-undefined",
            "def f(flag: bool) -> int:\n    if flag:\n        x = 1\n    return x\n",
        )

    def test_truthy_bool_is_an_error(self) -> None:
        self._flagged(
            "truthy",
            "truthy-bool",
            "class A:\n    pass\n\n\ndef f(a: A) -> int:\n    return 1 if a else 0\n",
        )

    def test_tools_only_pyproject_works_without_a_project_table(self) -> None:
        """Repos with only requirements.txt add just the tool tables."""
        d = FIX.tmp / "toolsonly"
        (d / "src").mkdir(parents=True)
        (d / "tests").mkdir()
        (d / "pyproject.toml").write_text(combined_text(), encoding="utf-8")
        (d / "src/ok.py").write_text(TYPED, encoding="utf-8")
        (d / "tests/test_ok.py").write_text("def test_ok() -> None:\n    pass\n", encoding="utf-8")
        r = self.mypy(d)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(run([FIX.venv_bin("ruff"), "check", "."], d).returncode, 0)


class PytestHypothesisTests(unittest.TestCase):
    def test_suite_passes_including_the_hypothesis_example(self) -> None:
        r = FIX.uv("pytest", "-q")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("passed", r.stdout)

    def test_example_actually_runs_properties(self) -> None:
        r = FIX.uv("pytest", "-v", "tests/test_properties.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertGreaterEqual(r.stdout.count("PASSED"), 3)

    def test_mutation_profile_is_registered_and_small(self) -> None:
        r = FIX.uv(
            "pytest",
            "-q",
            "-p",
            "no:cacheprovider",
            "tests/test_properties.py",
            "--hypothesis-show-statistics",
            env={"HYPOTHESIS_PROFILE": "mutation"},
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_unknown_profile_fails_loudly(self) -> None:
        r = FIX.uv("pytest", "-q", "tests/test_properties.py", env={"HYPOTHESIS_PROFILE": "nope"})
        self.assertNotEqual(r.returncode, 0)

    def test_a_failing_property_is_caught(self) -> None:
        d = FIX.root / "tests" / "test_broken_property.py"
        d.write_text(
            "from hypothesis import given, strategies as st\n\n\n"
            "@given(st.integers())\ndef test_broken(n: int) -> None:\n    assert n < 5\n",
            encoding="utf-8",
        )
        try:
            r = FIX.uv("pytest", "-q", str(d))
            self.assertEqual(r.returncode, 1)
            self.assertIn("Failing test case", r.stdout)
        finally:
            d.unlink()

    def test_unregistered_marker_is_an_error(self) -> None:
        p = FIX.root / "tests" / "test_marker.py"
        p.write_text(
            "import pytest\n\n\n@pytest.mark.nonexistent\ndef test_x() -> None:\n    pass\n",
            encoding="utf-8",
        )
        try:
            r = FIX.uv("pytest", "-q", str(p))
            self.assertNotEqual(r.returncode, 0)
        finally:
            p.unlink()


class CoverageTests(unittest.TestCase):
    def test_coverage_passes_with_branch_and_floor_from_config(self) -> None:
        r = FIX.uv("pytest", "--cov", "--cov-report=term-missing")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("Branch", r.stdout)  # branch coverage column present

    def test_floor_from_config_fails_when_coverage_is_too_low(self) -> None:
        extra = FIX.root / "src" / "fixture_pkg" / "uncovered.py"
        body = "\n".join(f"def f{i}() -> int:\n    return {i}\n" for i in range(40))
        extra.write_text(body, encoding="utf-8")
        try:
            r = FIX.uv("pytest", "--cov")  # no --cov-fail-under: the floor comes from pyproject
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("Required test coverage", r.stdout + r.stderr)
        finally:
            extra.unlink()

    def test_floor_is_in_config(self) -> None:
        floor = tomllib.loads(fragment_text())["tool"]["coverage"]["report"]["fail_under"]
        self.assertGreaterEqual(floor, 1)


def git(cwd: Path, *args: str) -> str:
    r = run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args], cwd)
    assert r.returncode == 0, r.stderr
    return r.stdout


class MutmutDiffUnit(unittest.TestCase):
    def setUp(self) -> None:
        self.m = load_mutmut_diff()

    def test_glob_escape_neutralises_metacharacters(self) -> None:
        import fnmatch

        for name in ("src/a[1].py", "src/a*.py", "src/a?.py", "src/plain.py"):
            pat = self.m.glob_escape(name)
            self.assertTrue(fnmatch.fnmatch(name, pat), (name, pat))
        self.assertFalse(fnmatch.fnmatch("src/ab.py", self.m.glob_escape("src/a*.py")))

    def test_select_keeps_only_python_under_source_paths(self) -> None:
        changed = [
            "src/pkg/a.py",
            "src/pkg/data.json",
            "tests/test_a.py",
            "README.md",
            "src/pkg/__init__.py",
            "other/x.py",
            "src/pkg/sub/c.py",
        ]
        got = self.m.select_files(changed, source_paths=["src"], do_not_mutate=[])
        self.assertEqual(got, ["src/pkg/a.py", "src/pkg/sub/c.py"])

    def test_select_honours_do_not_mutate_and_dot_slash(self) -> None:
        got = self.m.select_files(
            ["./src/a.py", "src/gen/b.py"], source_paths=["./src"], do_not_mutate=["src/gen/*"]
        )
        self.assertEqual(got, ["src/a.py"])

    def _config(self, tmp: str) -> Path:
        cfg = Path(tmp) / "pyproject.toml"
        cfg.write_text("[tool.x]\na = 1\n\n" + _mutmut_table(), encoding="utf-8")
        return cfg

    def test_run_puts_back_only_the_block_and_keeps_concurrent_edits(self) -> None:
        """A user edit made while mutmut runs must survive the restore."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            before = cfg.read_text(encoding="utf-8")

            def fake_run(cmd: list[str], **_: object) -> subprocess.CompletedProcess[str]:
                if cmd[-1] == "run":
                    text = cfg.read_text(encoding="utf-8")
                    self.assertIn("src/a.py", text)  # the block is filled while mutmut runs
                    cfg.write_text(text.replace("a = 1", "a = 2"), encoding="utf-8")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            with mock.patch.object(self.m.subprocess, "run", fake_run):
                code = self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(code, 0)
            self.assertEqual(cfg.read_text(encoding="utf-8"), before.replace("a = 1", "a = 2"))

    def test_run_restores_the_block_when_the_write_fails_midway(self) -> None:
        """The first write is inside the try: a failure after it still restores the block."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            before = cfg.read_text(encoding="utf-8")
            real = self.m.write_block
            calls: list[int] = []

            def flaky(path: Path, body: str) -> None:
                calls.append(1)
                real(path, body)
                if len(calls) == 1:
                    raise OSError("disk went away")

            with (
                mock.patch.object(self.m, "write_block", flaky),
                self.assertRaises(OSError),
            ):
                self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)

    def test_run_puts_back_the_block_as_it_was_not_an_empty_one(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            self.m.write_block(cfg, 'only_mutate = ["src/kept.py"]\n')
            before = cfg.read_text(encoding="utf-8")
            done = subprocess.CompletedProcess([], 0, stdout="", stderr="")
            with mock.patch.object(self.m.subprocess, "run", return_value=done):
                self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)

    def test_render_block_is_valid_toml(self) -> None:
        text = self.m.render_only_mutate(["src/a.py", 'src/we"ird.py', "src/a[1].py"])
        data = tomllib.loads(text)
        self.assertEqual(data["only_mutate"][0], "src/a.py")
        self.assertEqual(len(data["only_mutate"]), 3)


class MutmutDiffCli(unittest.TestCase):
    """The script against a real git history."""

    def make_repo(self, sub: str = "") -> Path:
        """A git repo with the project at its root, or in `sub` (the path returned)."""
        root = Path(tempfile.mkdtemp(prefix="mdiff-", dir=FIX.tmp))
        self.git_root = root
        d = root / sub if sub else root
        d.mkdir(exist_ok=True)
        (d / "src/pkg").mkdir(parents=True)
        (d / "tests").mkdir()
        (d / "src/pkg/__init__.py").write_text("")
        for n in ("a", "b"):
            (d / f"src/pkg/{n}.py").write_text(
                "def add(x: int, y: int) -> int:\n    return x + y\n\n\n"
                "def is_pos(x: int) -> bool:\n    return x > 0\n"
            )
        (d / "tests/test_a.py").write_text(
            "from pkg.a import add, is_pos\nfrom pkg.b import add as add_b\n\n\n"
            "def test_add() -> None:\n    assert add(1, 2) == 3\n    assert add_b(1, 2) == 3\n\n\n"
            "def test_pos() -> None:\n    assert is_pos(1)\n"
        )
        (d / "pyproject.toml").write_text(
            '[tool.pytest]\ntestpaths = ["tests"]\npythonpath = ["src"]\n\n' + _mutmut_table()
        )
        (d / ".gitignore").write_text("mutants/\n.venv/\n__pycache__/\n")
        git(root, "init", "-q", "-b", "main")
        git(root, "add", "-A")
        git(root, "commit", "-q", "-m", "base")
        git(root, "checkout", "-q", "-b", "feature")
        return d

    def script(self, d: Path, *args: str) -> subprocess.CompletedProcess[str]:
        return run([sys.executable, str(MUTMUT_DIFF), *args], d)

    def test_prints_only_changed_source_files_in_valid_toml(self) -> None:
        d = self.make_repo()
        (d / "src/pkg/a.py").write_text((d / "src/pkg/a.py").read_text() + "\n# touched\n")
        (d / "tests/test_a.py").write_text((d / "tests/test_a.py").read_text() + "\n# touched\n")
        git(d, "commit", "-q", "-am", "change")
        r = self.script(d, "--base", "main")
        self.assertEqual(r.returncode, 0, r.stderr)
        data = tomllib.loads(r.stdout)
        self.assertEqual(data["only_mutate"], ["src/pkg/a.py"])

    def test_nothing_to_mutate_exits_3_and_writes_nothing(self) -> None:
        d = self.make_repo()
        (d / "tests/test_a.py").write_text((d / "tests/test_a.py").read_text() + "\n# touched\n")
        git(d, "commit", "-q", "-am", "tests only")
        before = (d / "pyproject.toml").read_text()
        r = self.script(d, "--base", "main", "--write")
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertEqual((d / "pyproject.toml").read_text(), before)
        self.assertEqual(
            r.stdout.strip(), ""
        )  # never an empty only_mutate: that would mutate everything

    def test_write_edits_only_the_managed_block(self) -> None:
        d = self.make_repo()
        (d / "src/pkg/b.py").write_text((d / "src/pkg/b.py").read_text() + "\n# touched\n")
        git(d, "commit", "-q", "-am", "change")
        before = (d / "pyproject.toml").read_text()
        r = self.script(d, "--base", "main", "--write")
        self.assertEqual(r.returncode, 0, r.stderr)
        after = (d / "pyproject.toml").read_text()
        self.assertNotEqual(before, after)
        self.assertEqual(tomllib.loads(after)["tool"]["mutmut"]["only_mutate"], ["src/pkg/b.py"])
        # everything outside the block is byte-identical
        block = re.compile(r"(?s)# >>> mutmut-diff.*?# <<< mutmut-diff")
        self.assertEqual(block.sub("", before), block.sub("", after))
        # --restore puts the empty list back
        r2 = self.script(d, "--restore")
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertEqual((d / "pyproject.toml").read_text(), before)

    def test_missing_markers_is_an_error_not_a_silent_full_run(self) -> None:
        d = self.make_repo()
        (d / "pyproject.toml").write_text('[tool.mutmut]\nsource_paths = ["src"]\n')
        git(d, "commit", "-q", "-am", "no markers")
        (d / "src/pkg/a.py").write_text((d / "src/pkg/a.py").read_text() + "\n# t\n")
        git(d, "commit", "-q", "-am", "change")
        r = self.script(d, "--base", "main", "--write")
        self.assertEqual(r.returncode, 2)
        self.assertIn("mutmut-diff", r.stderr)

    def test_files_flag_and_worktree_flag(self) -> None:
        d = self.make_repo()
        (d / "src/pkg/a.py").write_text((d / "src/pkg/a.py").read_text() + "\n# wt\n")
        self.assertEqual(self.script(d, "--base", "main").returncode, 3)  # uncommitted ignored
        r = self.script(d, "--base", "main", "--worktree")
        self.assertEqual(tomllib.loads(r.stdout)["only_mutate"], ["src/pkg/a.py"])
        r = self.script(d, "--files", "src/pkg/b.py", "tests/x.py")
        self.assertEqual(tomllib.loads(r.stdout)["only_mutate"], ["src/pkg/b.py"])

    def test_quoted_names_are_kept_and_not_reported_as_nothing(self) -> None:
        """Git quotes non-ASCII and quote characters unless -z is used."""
        d = self.make_repo()
        names = ["src/caf\u00e9.py", 'src/a"b.py']
        for n in names:
            (d / n).write_text("def f(x: int) -> int:\n    return x\n", encoding="utf-8")
        git(d, "add", "-A")
        git(d, "commit", "-q", "-m", "odd names")
        r = self.script(d, "--base", "main")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(sorted(tomllib.loads(r.stdout)["only_mutate"]), sorted(names))

    def test_non_ascii_names_survive_the_worktree_diff_and_any_locale(self) -> None:
        """Both git calls use -z; names are decoded as UTF-8 whatever the locale says."""
        d = self.make_repo()
        committed, loose = "src/caf\u00e9.py", "src/na\u00efve \u65e5\u672c.py"
        (d / committed).write_text("def f(x: int) -> int:\n    return x\n", encoding="utf-8")
        git(d, "add", "-A")
        git(d, "commit", "-q", "-m", "committed")
        (d / loose).write_text("def g(x: int) -> int:\n    return x\n", encoding="utf-8")
        git(d, "add", "-N", loose)  # known to git, not committed: only the worktree diff has it
        env = {"LC_ALL": "C", "PYTHONUTF8": "0", "PYTHONCOERCECLOCALE": "0"}
        r = run([sys.executable, str(MUTMUT_DIFF), "--base", "main", "--worktree"], d, env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(sorted(tomllib.loads(r.stdout)["only_mutate"]), sorted([committed, loose]))

    def test_run_from_a_subdirectory_matches_cwd_relative_source_paths(self) -> None:
        """The project lives in proj/; a file of the same shape outside it must not leak in."""
        d = self.make_repo("proj")
        root = self.git_root
        (d / "src/pkg/a.py").write_text((d / "src/pkg/a.py").read_text() + "\n# touched\n")
        (root / "src/pkg").mkdir(parents=True)
        (root / "src/pkg/outside.py").write_text("x = 1\n")
        git(root, "add", "-A")
        git(root, "commit", "-q", "-m", "change")
        r = self.script(d, "--base", "main")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(tomllib.loads(r.stdout)["only_mutate"], ["src/pkg/a.py"])
        (d / "src/pkg/b.py").write_text((d / "src/pkg/b.py").read_text() + "\n# wt\n")
        r = self.script(d, "--base", "main", "--worktree")
        self.assertEqual(
            sorted(tomllib.loads(r.stdout)["only_mutate"]), ["src/pkg/a.py", "src/pkg/b.py"]
        )

    def test_base_that_looks_like_an_option_is_refused(self) -> None:
        d = self.make_repo()
        target = d / "x...HEAD"
        r = self.script(d, "--base", f"--output={target.parent}/x")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertEqual(list(d.glob("x*")), [])

    def test_deleted_files_are_not_mutated(self) -> None:
        d = self.make_repo()
        git(d, "rm", "-q", "src/pkg/b.py")
        git(d, "commit", "-q", "-m", "delete")
        self.assertEqual(self.script(d, "--base", "main").returncode, 3)

    def test_real_mutmut_only_mutates_the_changed_file(self) -> None:
        d = self.make_repo()
        (d / "src/pkg/a.py").write_text((d / "src/pkg/a.py").read_text() + "\n# touched\n")
        git(d, "commit", "-q", "-am", "change")
        r = self.script(d, "--base", "main", "--write")
        self.assertEqual(r.returncode, 0, r.stderr)
        # mutmut and pytest come from the fixture's venv
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        m = run([FIX.venv_bin("mutmut"), "run"], d, env)
        self.assertEqual(m.returncode, 0, m.stdout + m.stderr)
        mutated_a = (d / "mutants/src/pkg/a.py").read_text()
        plain_b = (d / "mutants/src/pkg/b.py").read_text()
        self.assertIn("mutmut", mutated_a)
        self.assertNotIn("mutmut", plain_b)
        res = run([FIX.venv_bin("mutmut"), "results"], d, env)
        self.assertIn("pkg.a.", res.stdout)  # the survivor of is_pos (x > 0 -> x >= 0)
        self.assertNotIn("pkg.b.", res.stdout)

    def test_run_flag_restores_config_and_reports_survivors(self) -> None:
        d = self.make_repo()
        (d / "src/pkg/a.py").write_text((d / "src/pkg/a.py").read_text() + "\n# touched\n")
        git(d, "commit", "-q", "-am", "change")
        before = (d / "pyproject.toml").read_text()
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        r = run([FIX.venv_bin("python"), str(MUTMUT_DIFF), "--base", "main", "--run"], d, env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)  # report-only by default
        self.assertEqual((d / "pyproject.toml").read_text(), before)
        self.assertRegex(r.stdout + r.stderr, r"survivors?: [1-9]")
        gate = run(
            [
                FIX.venv_bin("python"),
                str(MUTMUT_DIFF),
                "--base",
                "main",
                "--run",
                "--max-survivors",
                "0",
            ],
            d,
            env,
        )
        self.assertEqual(gate.returncode, 1, gate.stdout + gate.stderr)
        self.assertEqual((d / "pyproject.toml").read_text(), before)


def _mutmut_table() -> str:
    """The seed's [tool.mutmut] table, verbatim, so the CLI tests use the real markers."""
    text = repo_text()
    start = text.index("[tool.mutmut]")
    rest = text[start:]
    m = re.search(r"\n\[(?!tool\.mutmut)", rest)
    return rest[: m.start() + 1] if m else rest


class CommandsContract(unittest.TestCase):
    NAMES = (
        "lint",
        "format-check",
        "typecheck",
        "test",
        "coverage",
        "mutation",
        "imports",
        "deadcode",
        "ast",
        "ratchet",
    )
    # Commands the fixture can run end to end in both runner forms.
    RUNNABLE = ("lint", "format-check", "typecheck", "test", "coverage", "imports", "deadcode")

    def commands(self) -> dict[str, str]:
        return tomllib.loads((STD / "commands.toml").read_text(encoding="utf-8"))["commands"]

    def shell(
        self, name: str, runner: str, extra_env: dict[str, str] | None = None
    ) -> subprocess.CompletedProcess[str]:
        run_word = "uv run --frozen" if runner == "uv" else "python -m"
        bin_word = "uv run --frozen" if runner == "uv" else ""
        cmd = self.commands()[name].replace("{run}", run_word).replace("{bin}", bin_word)
        env = dict(extra_env or {})
        if runner == "pip":
            env["PATH"] = f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"
        return run(["bash", "-c", cmd], FIX.root, env)

    def test_every_command_is_defined(self) -> None:
        self.assertEqual(sorted(self.commands()), sorted(self.NAMES))

    def test_the_runnable_commands_pass_on_the_fixture(self) -> None:
        for name in self.RUNNABLE:
            for runner in ("uv", "pip"):
                with self.subTest(command=name, runner=runner):
                    r = self.shell(name, runner)
                    self.assertEqual(r.returncode, 0, f"{name}\n{r.stdout}{r.stderr}")

    def test_ast_command_passes_on_the_fixture_with_the_shipped_rules(self) -> None:
        sg = STD.parent / "lint" / "ast-grep" / "python" / "sgconfig.yml"
        for runner in ("uv", "pip"):
            with self.subTest(runner=runner):
                r = self.shell("ast", runner, {"AST_GREP_CONFIG": str(sg)})
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_ratchet_command_passes_at_the_baseline_and_fails_above_it(self) -> None:
        scripts = FIX.root / "scripts"
        scripts.mkdir(exist_ok=True)
        shutil.copy(STD.parent / "lint" / "ratchet.py", FIX.root / "scripts" / "ratchet.py")
        shutil.copy(STD / "ruff.toml", FIX.root / "ruff.toml")
        shutil.copy(STD / "ruff-ratchet.toml", FIX.root / "ruff-ratchet.toml")
        base = FIX.root / "ratchet-baseline.json"
        complex_src = FIX.root / "src" / "fixture_pkg" / "branchy.py"
        body = (
            "def f(x: int) -> int:\n"
            + "".join(f"    if x == {i}:\n        return {i}\n" for i in range(12))
            + "    return 0\n"
        )
        complex_src.write_text(body, encoding="utf-8")
        try:
            base.write_text("{}\n", encoding="utf-8")
            r = self.shell("ratchet", "uv")
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("C901", r.stderr)
            base.write_text('{"C901": 1, "PLR0911": 1}\n', encoding="utf-8")
            r = self.shell("ratchet", "uv")
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        finally:
            complex_src.unlink()
            shutil.rmtree(scripts)
            base.unlink(missing_ok=True)
            (FIX.root / "ruff.toml").unlink()
            (FIX.root / "ruff-ratchet.toml").unlink()

    def test_mutation_command_points_at_the_script(self) -> None:
        self.assertIn("mutmut-diff.py", self.commands()["mutation"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
