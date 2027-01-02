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

import atexit
import contextlib
import importlib.util
import io
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import tomllib
import unittest
from collections.abc import Callable, Iterator
from pathlib import Path
from types import ModuleType
from typing import ClassVar
from unittest import mock

HERE = Path(__file__).resolve().parent
STD = HERE.parent
MUTMUT_DIFF = STD / "mutmut-diff.py"
# Every Python file the sync puts into a repository, and the header that exempts it there.
SYNCED_SCRIPTS = (
    MUTMUT_DIFF,
    STD.parent / "lint" / "ratchet.py",
    STD.parent / "rust" / "unsafe-allowlist.py",
)
EXEMPTION = """\
# ruff: noqa: E501, EXE001, FURB167, RUF100, TRY004  # reason: managed file, linted in the standards
# fmt: off
"""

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
        shutil.copy(STD / "hypothesis_conftest.py", self.root / "tests/conftest.py")
        (self.root / "scripts").mkdir()
        # the helper a repo copies in, so the repo's own lint and ratchet cover it
        shutil.copy(MUTMUT_DIFF, self.root / "scripts/mutmut-diff.py")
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


NO_UV = (
    "uv is not on PATH. The fixture tests need uv 0.14.0 (see commands.md); the pure unit "
    "tests run without it. This test fails rather than skipping, so a missing uv cannot "
    "pass as a green run."
)

# None until the first fixture test asks for it, and stays None when uv is not on PATH: the
# pure tests still run, and the fixture tests fail with NO_UV (NeedsUv). Built lazily, not in
# setUpModule: unittest runs a module's setUpModule/tearDownModule again for any suite built
# from this module, which would rebuild or delete the fixture under the tests that run next.
FIX: Fixture | None = None


def ensure_fixture() -> Fixture | None:
    global FIX
    if FIX is None and shutil.which("uv") is not None:
        FIX = Fixture.build()
        atexit.register(FIX.close)
        lock = run(["uv", "lock"], FIX.root)
        assert lock.returncode == 0, lock.stdout + lock.stderr
        sync = run(["uv", "sync", "--frozen"], FIX.root)
        assert sync.returncode == 0, sync.stdout + sync.stderr
    return FIX


def need_uv(test: unittest.TestCase) -> None:
    """Fail the calling test loudly when the fixture cannot be had (uv missing)."""
    if ensure_fixture() is None:
        test.fail(NO_UV)


class NeedsUv(unittest.TestCase):
    """Every test in a subclass runs against the uv fixture: it fails without uv."""

    def setUp(self) -> None:
        need_uv(self)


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
            "hypothesis_conftest.py",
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
    )
    REPO_TABLES = (
        "tool.ruff",
        "tool.ruff.lint.isort",
        "tool.mypy",
        "tool.importlinter",
        "tool.vulture",
        "tool.pytest",
        "tool.coverage.run",
        "tool.coverage.report",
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
        self.assertNotIn("coverage", frag["tool"])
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

    def test_profiles_are_registered_in_conftest_not_the_example(self) -> None:
        example = (STD / "hypothesis_example_test.py").read_text(encoding="utf-8")
        conftest = (STD / "hypothesis_conftest.py").read_text(encoding="utf-8")
        self.assertNotIn("register_profile", example)
        self.assertIn("register_profile", conftest)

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


class Pinned(NeedsUv):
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


class RuffTests(NeedsUv):
    def ruff(self, *args: str, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        return run([FIX.venv_bin("ruff"), *args], cwd or FIX.root)

    def test_fragment_config_accepted_and_clean_fixture_passes(self) -> None:
        # "." must include the helper a repo copies in, so it passes the repo's own lint
        self.assertTrue((FIX.root / "scripts/mutmut-diff.py").is_file())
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

    def test_synced_scripts_pass_under_a_repos_own_ruff_settings(self) -> None:
        # The sync owns these files, so a repo cannot edit them. A repo whose pyproject.toml is
        # blocked from taking the standard tables runs Ruff with its own settings, or the defaults.
        d = FIX.tmp / "synced"
        (d / "scripts").mkdir(parents=True)
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        for script in SYNCED_SCRIPTS:
            shutil.copy(script, d / "scripts" / script.name)
        own = "lint.select=['E','F','I','RUF','B','UP']"
        for config in (
            ("--isolated",),
            ("--isolated", "--config", own),
            ("--config", "ruff.toml"),
        ):
            for command in (("check",), ("format", "--check")):
                r = self.ruff(*command, *config, "scripts", cwd=d)
                self.assertEqual(r.returncode, 0, f"{command} {config}\n{r.stdout}{r.stderr}")

    def test_the_exemption_does_not_hide_a_fault_from_the_standards(self) -> None:
        # Here, where the scripts are written, they are still held to the standard rules.
        d = FIX.tmp / "unexempted"
        d.mkdir()
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        for script in SYNCED_SCRIPTS:
            text = script.read_text(encoding="utf-8")
            self.assertIn(EXEMPTION, text, script.name)
            (d / script.name).write_text(text.replace(EXEMPTION, ""), encoding="utf-8")
        for command in (("check",), ("format", "--check")):
            r = self.ruff(*command, "--config", "ruff.toml", ".", cwd=d)
            self.assertEqual(r.returncode, 0, f"{command}\n{r.stdout}{r.stderr}")

    def test_target_is_python_311(self) -> None:
        r = self.ruff("check", "--show-settings", "src/fixture_pkg/calc.py")
        self.assertRegex(r.stdout, r"target_version\s*=\s*3\.11|Py311")


class MypyTests(NeedsUv):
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


class PytestHypothesisTests(NeedsUv):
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

    def test_profile_is_loaded_before_a_property_module_is_collected(self) -> None:
        """conftest.py loads the profile, so a module collected first sees it too."""
        p = FIX.root / "tests" / "test_a_first.py"
        p.write_text(
            "from hypothesis import settings\n\n\n"
            "def test_mutation_profile_is_active() -> None:\n"
            "    assert settings.default.max_examples == 20\n",
            encoding="utf-8",
        )
        try:
            r = FIX.uv("pytest", "-q", str(p), env={"HYPOTHESIS_PROFILE": "mutation"})
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        finally:
            p.unlink()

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


class CoverageTests(NeedsUv):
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
        floor = tomllib.loads(repo_text())["tool"]["coverage"]["report"]["fail_under"]
        self.assertEqual(floor, 80)  # the floor a repo starts from


def git(cwd: Path, *args: str) -> str:
    r = run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args], cwd)
    assert r.returncode == 0, r.stderr
    return r.stdout


SAVED = "pyproject.toml.mutmut-diff.saved"
LOCK = "pyproject.toml.mutmut-diff.lock"
# Stands in for mutmut (python -m finds it in the project first). In the step named by
# STUB_WAITS_IN it starts a worker of its own and waits until a file named "go" appears.
STUB_MUTMUT = {
    "mutmut/__init__.py": "",
    "mutmut/__main__.py": """\
import os
import subprocess
import sys
import time
from pathlib import Path

step = sys.argv[1]
if step == os.environ.get("STUB_WAITS_IN"):
    worker = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    Path("pids").write_text(f"{os.getpid()} {worker.pid}")
    for _ in range(600):
        if Path("go").exists():
            worker.kill()
            break
        time.sleep(0.05)
if step == "results":
    print("    pkg.a.x__mutmut_1: survived")
""",
}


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

    def _mutmut_is(self, fake: Callable[..., object]) -> contextlib.AbstractContextManager[object]:
        """Every start of mutmut answered by `fake`, which gets the command line."""
        return mock.patch.object(
            self.m, "_mutmut", lambda *args, **_: fake([sys.executable, "-m", "mutmut", *args])
        )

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

            with self._mutmut_is(fake_run):
                code = self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(code, 0)
            self.assertEqual(cfg.read_text(encoding="utf-8"), before.replace("a = 1", "a = 2"))

    def test_run_restores_the_block_when_the_write_fails_midway(self) -> None:
        """The first write replaces the file, then raises: the block is still restored, exit 2."""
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

            err = io.StringIO()
            with (
                mock.patch.object(self.m, "write_block", flaky),
                mock.patch.object(self.m, "_mutmut", side_effect=AssertionError("ran")),
                contextlib.redirect_stderr(err),
            ):
                code = self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(code, 2)
            self.assertIn("could not write the managed block", err.getvalue())
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)

    def test_a_first_write_that_fails_is_exit_2_with_no_traceback(self) -> None:
        """The first write fails before it touches the file: a message and exit 2, not a
        traceback with exit 1 (the gate's code). mutmut must not run."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            before = cfg.read_text(encoding="utf-8")
            real = self.m.write_block
            calls: list[int] = []

            def first_fails(path: Path, body: str) -> None:
                calls.append(1)
                if len(calls) == 1:
                    raise OSError("read-only file system")
                real(path, body)

            err = io.StringIO()
            with (
                mock.patch.object(self.m, "write_block", first_fails),
                mock.patch.object(self.m, "_mutmut", side_effect=AssertionError("ran")),
                contextlib.redirect_stderr(err),
            ):
                code = self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=0)
            self.assertEqual(code, 2)
            self.assertIn("read-only file system", err.getvalue())
            self.assertNotIn("Traceback", err.getvalue())
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)

    def test_restore_flag_that_fails_is_exit_2_with_no_traceback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            self.m.write_block(cfg, self.m.FILLED + 'only_mutate = ["src/a.py"]\n')
            err = io.StringIO()
            with (
                mock.patch.object(self.m, "write_block", side_effect=OSError("permission denied")),
                contextlib.redirect_stderr(err),
            ):
                code = self.m.main(["--restore", "--config", str(cfg)])
            self.assertEqual(code, 2)
            self.assertIn("could not empty the managed block", err.getvalue())
            self.assertNotIn("Traceback", err.getvalue())

    def test_restore_leaves_a_selection_it_did_not_write(self) -> None:
        """A run killed before it saved its copy has not touched the block, so there is
        nothing to undo: emptying it would lose the owner's own selection."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            text = cfg.read_text(encoding="utf-8")
            text = text.replace("only_mutate = []", 'only_mutate = ["src/kept.py"]')
            cfg.write_text(text, encoding="utf-8")
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                self.assertEqual(self.m.main(["--restore", "--config", str(cfg)]), 0)
            self.assertEqual(cfg.read_text(encoding="utf-8"), text)
            self.assertIn("left as it is", err.getvalue())

    def test_line_endings_are_preserved(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            crlf = cfg.read_bytes().replace(b"\n", b"\r\n")
            cfg.write_bytes(crlf)
            args = ["--files", "src/a.py", "--config", str(cfg)]
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(self.m.main([*args, "--write"]), 0)
            filled = cfg.read_bytes()
            self.assertIn(b'only_mutate = ["src/a.py"]\r\n', filled)
            self.assertEqual(filled.count(b"\n"), filled.count(b"\r\n"))
            self.assertEqual(self.m.main(["--restore", "--config", str(cfg)]), 0)
            self.assertEqual(cfg.read_bytes(), crlf)

            def fake_run(cmd: list[str], **_: object) -> subprocess.CompletedProcess[str]:
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            with (
                self._mutmut_is(fake_run),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                self.assertEqual(
                    self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None), 0
                )
            self.assertEqual(cfg.read_bytes(), crlf)

    def test_a_block_with_anything_else_in_it_is_refused(self) -> None:
        begin, end = "# >>> mutmut-diff\n", "# <<< mutmut-diff\n"
        rest = "a = 1\n" * 50
        bad = {
            "stray begin": begin + rest + begin + "only_mutate = []\n" + end,
            "stray end": begin + "only_mutate = []\n" + end + rest + end,
            "extra key": begin + "only_mutate = []\ndebug = true\n" + end,
            "extra key alone": begin + "debug = true\n" + end,
            "a cache directory": begin + 'mutants_dir = "x"\n' + end,
            "extra table": begin + "only_mutate = []\n[tool.x]\na = 1\n" + end,
            "wrong type": begin + "only_mutate = [1]\n" + end,
            "not TOML": begin + "only_mutate = [\n" + end,
            "end first": end + "only_mutate = []\n" + begin,
        }
        for name, block in bad.items():
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmp:
                cfg = Path(tmp) / "pyproject.toml"
                cfg.write_text("[tool.mutmut]\n" + block, encoding="utf-8")
                before = cfg.read_bytes()
                for call in (
                    lambda c=cfg: self.m.write_block(c, "only_mutate = []\n"),
                    lambda c=cfg: self.m.main(["--restore", "--config", str(c)]),
                    lambda c=cfg: self.m.run_mutmut(c, "only_mutate = []\n", max_survivors=None),
                ):
                    with (
                        contextlib.redirect_stderr(io.StringIO()),
                        self.assertRaises(SystemExit) as caught,
                    ):
                        call()
                    self.assertEqual(caught.exception.code, 2)
                self.assertEqual(cfg.read_bytes(), before)

    def test_a_directory_as_config_is_exit_2(self) -> None:
        for args in (["--write"], ["--restore"], []):
            with (
                self.subTest(args=args),
                tempfile.TemporaryDirectory() as tmp,
                contextlib.chdir(tmp),
                contextlib.redirect_stderr(io.StringIO()) as err,
            ):
                code = self.m.main(["--files", "src/a.py", "--config", ".", *args])
                self.assertEqual(code, 2)
                self.assertIn("directory", err.getvalue())

    def test_a_skipped_init_file_is_named(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                files = ["src/pkg/__init__.py", "docs/__init__.py", "src/tests/__init__.py"]
                code = self.m.main(["--config", str(cfg), "--files", *files])
            self.assertEqual(code, 3)
            self.assertIn("skipped: 'src/pkg/__init__.py'\n", err.getvalue())

    def test_a_write_keeps_the_file_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            for mode in (0o640, 0o664):
                cfg.chmod(mode)
                self.m.write_block(cfg, "only_mutate = []\n")
                self.assertEqual(cfg.stat().st_mode & 0o777, mode)

    CACHE: ClassVar[dict[str, str]] = {
        "mutants/mutmut-stats.json": '{"tests_by_mangled_function_name": {}}',
        "mutants/src/a.py": "mutated = 1\n",
        "mutants/src/a.py.meta": '{"exit_code_by_key": {}}',
        "mutants/src/a.py.spans": '{"version": 1, "spans": {}}',
    }

    @contextlib.contextmanager
    def _project(self, *settings: str, files: dict[str, str] | None = None) -> Iterator[Path]:
        """A git project in the working directory, with src/a.py and the files given."""
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            cfg = self._config(tmp)
            text = cfg.read_text(encoding="utf-8")
            for line in settings:
                key = line.split(" =")[0]
                text = re.sub(rf"(?m)^{key} = .*\n", "", text)
                text = text.replace("[tool.mutmut]\n", f"[tool.mutmut]\n{line}\n")
            cfg.write_text(text, encoding="utf-8")
            for name, content in {"src/a.py": "x = 1\n", **(files or {})}.items():
                path = Path(name)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")
            git(Path(tmp), "init", "-q")
            yield Path("pyproject.toml")

    @staticmethod
    def _tree() -> dict[str, bytes]:
        return {
            str(p): p.read_bytes()
            for p in Path().rglob("*")
            if p.is_file() and not {".git", "__pycache__"} & set(p.parts)
        }

    def _refused(self, *files: str) -> str:
        """--run exits 2 before mutmut starts, and every file is as it was."""
        before = self._tree()
        err = io.StringIO()
        with (
            mock.patch.object(self.m, "_mutmut", side_effect=AssertionError("ran")),
            contextlib.redirect_stderr(err),
        ):
            try:
                code = self.m.main(["--run", "--files", *(files or ("src/a.py",))])
            except SystemExit as exc:
                code = exc.code
        self.assertEqual(code, 2, err.getvalue())
        self.assertEqual(self._tree(), before)
        self.assertNotIn("Traceback", err.getvalue())
        return err.getvalue()

    def _passes(self) -> Path:
        """--run succeeds, every project file is as it was, and mutmut had an empty directory
        of its own that is gone afterwards."""
        before = self._tree()
        seen: list[Path] = []

        def fake_run(cmd: list[str], **_: object) -> subprocess.CompletedProcess[str]:
            if cmd[-1] == "run":
                self.assertEqual(self._tree().keys() - before.keys(), {SAVED, LOCK})
                table = tomllib.loads(Path("pyproject.toml").read_text(encoding="utf-8"))
                cache = Path(table["tool"]["mutmut"]["mutants_dir"])
                self.assertEqual(list(cache.iterdir()), [])
                (cache / "src").mkdir()
                seen.append(cache)
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        with (
            self._mutmut_is(fake_run),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(self.m.main(["--run", "--files", "src/a.py"]), 0)
        self.assertEqual(self._tree(), before)
        self.assertFalse(seen[0].exists())
        self.assertFalse(seen[0].is_relative_to(Path.cwd()))
        return seen[0]

    def test_run_uses_a_new_private_cache_and_touches_no_project_file(self) -> None:
        kept = {"mutants/src/b.py": "b\n", "mutants/notes.txt": "mine\n"}
        with self._project(files={**self.CACHE, **kept}):
            self.assertNotEqual(self._passes(), self._passes())
        with self._project():
            self._passes()

    def test_run_never_follows_or_removes_a_link_named_mutants(self) -> None:
        for target in (".", "src", "elsewhere", "mutants", "missing"):
            with self.subTest(target=target), self._project(files={"elsewhere/src/a.py": "x"}):
                Path("mutants").symlink_to(target)
                self._passes()
                self.assertTrue(Path("mutants").is_symlink())
        with self._project(files={"mutants/x": "x", "elsewhere/a.py": "mine\n"}):
            Path("mutants/src").symlink_to("../elsewhere")
            self._passes()

    def test_run_leaves_files_git_tracks_in_mutants(self) -> None:
        with self._project(files=self.CACHE):
            git(Path(), "add", "-f", "mutants/src/a.py")
            self._passes()

    def test_run_refuses_a_cache_directory_the_project_sets(self) -> None:
        """No value is safe to reuse: "src" with a source root of "src" or "." names real code."""
        real = {"src/src/a.py": "mine = 1\n", "pkg/src/a.py": "mine = 1\n"}
        cases = (
            ('mutants_dir = "src"',),
            ('mutants_dir = "src"', 'source_paths = ["."]'),
            ('mutants_dir = "pkg"', 'source_paths = ["src", "pkg/inner"]'),
            ('mutants_dir = "pkg"', 'also_copy = ["pkg"]'),
            *((f'mutants_dir = "{v}"',) for v in ("mutants", "tests", ".", "..", "", "../other")),
            ("mutants_dir = 1",),
        )
        for settings in cases:
            with self.subTest(settings=settings), self._project(*settings, files=real):
                self.assertIn("mutants_dir", self._refused())

    def test_run_refuses_a_block_an_interrupted_run_filled(self) -> None:
        with self._project() as cfg:
            self._killed_run(cfg)
            self.m.saved_path(cfg).unlink()
            self.assertIn("--restore", self._refused())
            self.assertEqual(self.m.main(["--restore"]), 0)
            self.assertEqual(self.m.read_block(cfg), "only_mutate = []\n")

    def test_no_room_for_a_cache_is_exit_2(self) -> None:
        full = mock.Mock(side_effect=OSError("no space left"))
        with self._project(), mock.patch.object(self.m.tempfile, "TemporaryDirectory", full):
            self.assertIn("no space left", self._refused())

    def test_the_change_of_each_unkilled_mutant_is_shown_up_to_a_limit(self) -> None:
        limit = self.m.SHOWN_MUTANTS
        names = [f"pkg.a.x__mutmut_{i}" for i in range(limit + 3)]
        results = "".join(f"    {n}: survived\n" for n in names)
        results += "    pkg.a.y__mutmut_1: caught by type check\n"
        shown: list[str] = []

        def fake_run(cmd: list[str], **_: object) -> subprocess.CompletedProcess[str]:
            if cmd[-2] == "show":
                shown.append(cmd[-1])
                return subprocess.CompletedProcess(cmd, cmd[-1] == names[1], "a diff\n", "")
            return subprocess.CompletedProcess(cmd, 0, results, "")

        out = io.StringIO()
        with (
            self._mutmut_is(fake_run),
            contextlib.redirect_stdout(out),
        ):
            self.m._mutmut_and_gate(None)
        self.assertEqual(shown, names[:limit])
        self.assertEqual(out.getvalue().count("a diff"), limit - 1)
        self.assertIn(f"cannot show {names[1]}", out.getvalue())
        self.assertIn("3 more unkilled mutants", out.getvalue())

    def _killed_run(self, cfg: Path) -> None:
        """The state SIGKILL leaves behind: the copy saved, the block filled."""
        self.m._save_original(cfg, self.m.read_block(cfg))
        filled = f'{self.m.FILLED}mutants_dir = "/gone"\nonly_mutate = ["src/a.py"]\n'
        self.m.write_block(cfg, filled)

    def test_a_mutmut_that_cannot_start_is_exit_2_at_every_step(self) -> None:
        """Exit 1 is the survivor gate's, so a launch that fails must never end in a traceback."""
        real = subprocess.Popen
        for step in ("run", "results", "show"):

            def launch(cmd: list[str], *args: object, _step: str = step, **kw: object) -> object:
                if _step in cmd:
                    raise OSError("cannot start")
                return real(cmd, *args, **kw)

            with self.subTest(step=step), self._project(files=STUB_MUTMUT):
                before = self._tree()
                err = io.StringIO()
                with (
                    mock.patch.object(self.m.subprocess, "Popen", launch),
                    contextlib.redirect_stderr(err),
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    try:
                        code = self.m.main(["--run", "--files", "src/a.py"])
                    except SystemExit as exc:
                        code = exc.code
                self.assertEqual(code, 2)
                self.assertIn("cannot start", err.getvalue())
                self.assertEqual(self._tree(), before)

    def _start(self, step: str, *, shell: str = "exec") -> subprocess.Popen[str]:
        """The helper as a real process, once its stub mutmut waits in the step named."""
        Path("cache").mkdir()
        env = {**os.environ, "TMPDIR": str(Path("cache").resolve()), "STUB_WAITS_IN": step}
        cmd = f'{shell} "$0" "$1" --run --files src/a.py'
        helper = subprocess.Popen(
            ["sh", "-c", cmd, sys.executable, str(MUTMUT_DIFF)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        for _ in range(300):
            if Path("pids").exists() and len(Path("pids").read_text().split()) == 2:
                return helper
            time.sleep(0.05)
        helper.kill()
        self.fail(f"the stub never started: {helper.communicate()[0]}")

    @staticmethod
    def _alive(pid: int) -> bool:
        stat = Path(f"/proc/{pid}/stat")
        if Path("/proc/self/stat").exists():
            return stat.exists() and stat.read_text().rsplit(")", 1)[1].split()[0] != "Z"
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        return True

    def test_a_termination_signal_restores_the_config_and_stops_mutmut(self) -> None:
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            for step in ("run", "results", "show"):
                with self.subTest(sig=sig.name, step=step), self._project(files=STUB_MUTMUT):
                    before = self._tree()
                    helper = self._start(step)
                    pids = [int(p) for p in Path("pids").read_text().split()]
                    helper.send_signal(sig)
                    helper.send_signal(sig)  # a second one must not cut the restore short
                    out = helper.communicate(timeout=30)[0]
                    self.assertEqual(helper.returncode, 128 + sig, out)
                    self.assertNotIn("Traceback", out)
                    Path("pids").unlink()
                    self.assertEqual(self._tree(), before)
                    self.assertEqual(list(Path("cache").iterdir()), [])
                    # A killed process takes a moment to go on a busy machine.
                    deadline = time.monotonic() + 10
                    while any(map(self._alive, pids)) and time.monotonic() < deadline:
                        time.sleep(0.05)
                    self.assertEqual([p for p in pids if self._alive(p)], [])

    def test_a_restore_that_fails_during_a_signal_keeps_the_signals_exit_code(self) -> None:
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            with self.subTest(sig=sig.name), self._project(files=STUB_MUTMUT):
                helper = self._start("run")
                config = Path("pyproject.toml")
                # Bytes that are not UTF-8, left during the run: the restore cannot read the file.
                config.write_bytes(config.read_bytes() + b"\xff\n")
                helper.send_signal(sig)
                out = helper.communicate(timeout=30)[0]
                Path("pids").unlink()
                self.assertEqual(helper.returncode, 128 + sig, out)
                self.assertIn("could not put the managed block back", out)
                self.assertNotIn("Traceback", out)
                self.assertTrue(Path("pyproject.toml.mutmut-diff.saved").exists(), out)
                self.assertFalse(Path("pyproject.toml.mutmut-diff.lock").exists(), out)

    def test_mutmut_cannot_read_the_terminal(self) -> None:
        """In a process group of its own it would be stopped for trying, and the run would hang."""
        reads = "import sys\nopen('typed', 'a').write(sys.stdin.read())\n"
        with self._project(files={**STUB_MUTMUT, "mutmut/__main__.py": reads}):
            cmd = [sys.executable, str(MUTMUT_DIFF), "--run", "--files", "src/a.py"]
            r = subprocess.run(cmd, input="yes", capture_output=True, text=True, check=False)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(Path("typed").read_text(), "")

    def _group(self, worker: str) -> tuple[subprocess.Popen[str], int]:
        """A stand-in for mutmut that waits for its worker, both in a group of their own. The
        worker is ready, and its pid known, before this returns."""
        ready = "from pathlib import Path; import os; Path('worker').write_text(str(os.getpid()))"
        leader = (
            "import signal, subprocess, sys\n"
            "signal.signal(signal.SIGTERM, lambda *_: None)\n"
            "worker = subprocess.Popen([sys.executable, '-c', sys.argv[1]])\n"
            "worker.wait(float(sys.argv[2]))\n"
        )
        # The one that ignores SIGTERM must outlive its leader; the other is waited for.
        patience = "0.5" if "SIG_IGN" in worker else "60"
        child = subprocess.Popen(
            [sys.executable, "-c", leader, f"{worker}\n{ready}\ntime.sleep(60)", patience],
            text=True,
            process_group=0,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(child.wait)
        for _ in range(300):
            if Path("worker").exists() and Path("worker").read_text():
                return child, int(Path("worker").read_text())
            time.sleep(0.05)
        self.m._stop(child)
        self.fail("the worker never started")

    def test_a_worker_gets_the_chance_to_finish(self) -> None:
        worker = (
            "import signal, sys, time\nfrom pathlib import Path\n"
            "def end(*_):\n    Path('tidied').touch()\n    sys.exit()\n"
            "signal.signal(signal.SIGTERM, end)"
        )
        with self._project():
            child, _pid = self._group(worker)
            self.m._stop(child)
            self.assertTrue(Path("tidied").exists())

    def test_a_worker_that_ignores_the_signal_is_killed(self) -> None:
        worker = "import signal, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)"
        with self._project():
            child, pid = self._group(worker)
            self.m._stop(child)
            deadline = time.monotonic() + 10
            while self._alive(pid) and time.monotonic() < deadline:
                time.sleep(0.05)
            alive = self._alive(pid)
            if alive:
                os.kill(pid, signal.SIGKILL)
            self.assertFalse(alive)

    @contextlib.contextmanager
    def _own_handlers(self) -> Iterator[dict[int, object]]:
        """Signals sent to this process reach the helper's handlers, and never the test run."""
        names = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
        real = {s: signal.getsignal(s) for s in names}
        mine: dict[int, object] = {s: lambda *_: self.fail("reached the caller") for s in names}
        try:
            for s, handler in mine.items():
                signal.signal(s, handler)
            yield mine
        finally:
            for s, old in real.items():
                signal.signal(s, old)

    def test_a_signal_waits_until_mutmut_is_waited_for(self) -> None:
        """Raised anywhere else it could cut a write or the restore short."""
        got_past = False
        with (
            self._own_handlers(),
            self.assertRaises(SystemExit) as caught,
            self.m._SIGNALS.handled(),
        ):
            signal.raise_signal(signal.SIGTERM)
            got_past = True
        self.assertTrue(got_past)
        self.assertEqual(caught.exception.code, 128 + signal.SIGTERM)

    def test_only_the_first_signal_ends_the_wait(self) -> None:
        signals = self.m._Signals()
        signals.waiting = True
        with self.assertRaises(SystemExit) as caught:
            signals._note(signal.SIGTERM, None)
        self.assertEqual(caught.exception.code, 128 + signal.SIGTERM)
        signals._note(signal.SIGHUP, None)  # does not raise
        self.assertEqual(signals.caught, signal.SIGTERM)

    def test_a_signal_while_mutmut_is_stopped_does_not_leave_it_running(self) -> None:
        """The wait can end for another reason than a signal, and the first one come then."""
        stopped = False

        def stop(_child: object) -> None:
            nonlocal stopped
            signal.raise_signal(signal.SIGTERM)
            stopped = True

        child = mock.Mock()
        child.communicate.side_effect = MemoryError
        signals = self.m._SIGNALS
        with (
            self._own_handlers(),
            mock.patch.object(self.m, "_stop", stop),
            self.assertRaises(MemoryError),
            signals.handled(),
        ):
            signals.communicate(child)
        self.assertTrue(stopped)

    def test_a_signal_before_the_wait_stops_mutmut_without_waiting(self) -> None:
        child = mock.Mock()
        signals = self.m._SIGNALS
        with (
            self._own_handlers(),
            mock.patch.object(self.m, "_stop") as stop,
            self.assertRaises(SystemExit),
            signals.handled(),
        ):
            signal.raise_signal(signal.SIGTERM)  # while mutmut was being started
            signals.communicate(child)
        child.communicate.assert_not_called()
        stop.assert_called_once_with(child)

    def test_the_callers_handlers_come_back_only_when_no_signal_came(self) -> None:
        """After one, the process is on its way out: a repeat must not change the exit code."""
        with self._own_handlers() as mine:
            with self.m._SIGNALS.handled():
                pass
            self.assertEqual({s: signal.getsignal(s) for s in mine}, mine)
            with self.assertRaises(SystemExit), self.m._SIGNALS.handled():
                signal.raise_signal(signal.SIGTERM)
            self.assertEqual({signal.getsignal(s) for s in mine}, {signal.SIG_IGN})

    def test_a_hangup_the_caller_ignores_stays_ignored(self) -> None:
        with self._project(files=STUB_MUTMUT):
            helper = self._start("run", shell="trap '' HUP; exec")
            helper.send_signal(signal.SIGHUP)
            Path("go").touch()
            out = helper.communicate(timeout=30)[0]
            self.assertEqual(helper.returncode, 0, out)

    def test_write_refuses_a_selection_it_did_not_write(self) -> None:
        args = ["--write", "--files", "src/a.py"]
        with self._project() as cfg, contextlib.redirect_stdout(io.StringIO()):
            self.m.write_block(cfg, 'only_mutate = ["src/kept.py"]\n')
            before = self._tree()
            err = io.StringIO()
            with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as caught:
                self.m.main(args)
            self.assertEqual(caught.exception.code, 2)
            self.assertIn("did not write", err.getvalue())
            self.assertEqual(self._tree(), before)
        with self._project() as cfg, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(self.m.main(args), 0)
            self.assertEqual(self.m.main([*args, "src/b.py"]), 0)  # its own may be replaced
            self.assertIn("src/b.py", self.m.read_block(cfg))

    def test_restore_refuses_another_branch_that_differs_only_in_the_block(self) -> None:
        with self._project() as cfg:
            self._killed_run(cfg)
            self.m.write_block(cfg, 'only_mutate = ["src/other_branch.py"]\n')
            self.assertIn("another branch", self._restore_refused(cfg))

    def test_restore_accepts_the_original_block_already_back(self) -> None:
        with self._project() as cfg:
            self.m.write_block(cfg, 'only_mutate = ["src/kept.py"]\n')
            before = cfg.read_bytes()
            self._killed_run(cfg)
            cfg.write_bytes(before)  # git checkout pyproject.toml
            self.assertEqual(self.m.main(["--restore"]), 0)
            self.assertEqual(cfg.read_bytes(), before)
            self.assertFalse(self.m.saved_path(cfg).exists())

    def test_a_link_before_a_parent_step_is_refused(self) -> None:
        """`link/../pyproject.toml` is the file beside the link's target, not the one here."""
        with self._project(files={"elsewhere/pyproject.toml": "x = 1\n", "elsewhere/in/f": ""}):
            Path("link").symlink_to("elsewhere/in")
            Path("dir").mkdir()
            Path("dir/up").symlink_to("../elsewhere")
            before = self._tree()
            for path in ("link/../pyproject.toml", "dir/../dir/up/pyproject.toml"):
                for mode in (["--write", "--files", "src/a.py"], ["--restore"]):
                    with (
                        self.subTest(path=path, mode=mode),
                        contextlib.redirect_stderr(io.StringIO()) as err,
                    ):
                        self.assertEqual(self.m.main(["--config", path, *mode]), 2)
                        self.assertIn("symlink", err.getvalue())
            self.assertEqual(self._tree(), before)

    def test_restore_is_byte_identical_for_every_kind_of_block(self) -> None:
        bodies = ("", "# mine\n", "only_mutate = []\n", 'only_mutate = ["src/kept.py"]\n')
        for body in bodies:
            for newline in ("\n", "\r\n"):
                with self.subTest(body=body, newline=newline), self._project() as cfg:
                    self.m.write_block(cfg, body)
                    before = cfg.read_bytes().replace(b"\n", newline.encode())
                    cfg.write_bytes(before)
                    self._killed_run(cfg)
                    self.assertNotEqual(cfg.read_bytes(), before)
                    self.assertEqual(self.m.main(["--restore"]), 0)
                    self.assertEqual(cfg.read_bytes(), before)
                    self.assertFalse(self.m.saved_path(cfg).exists())

    def test_restore_refuses_a_config_the_copy_was_not_taken_from(self) -> None:
        with self._project() as cfg:
            self._killed_run(cfg)
            other = cfg.read_text(encoding="utf-8").replace("a = 1", "a = 2")
            cfg.write_text(other, encoding="utf-8")
            self.assertIn("changed outside the managed block", self._restore_refused(cfg))

    def test_restore_puts_back_the_saved_selection_and_removes_the_sidecar(self) -> None:
        """An interrupted run's original selection is restored from its sidecar file."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            saved = self.m.saved_path(cfg)
            original = 'only_mutate = ["src/kept.py"]\n'
            self._killed_run(cfg)
            saved.write_text(self.m._saved_text(cfg, original), encoding="utf-8")
            self.assertEqual(self.m.main(["--restore", "--config", str(cfg)]), 0)
            self.assertIn(original.strip(), cfg.read_text(encoding="utf-8"))
            self.assertFalse(saved.exists())

    def test_a_leftover_sidecar_blocks_a_new_run_until_restored(self) -> None:
        """A second run must not overwrite the only copy of the original selection."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            saved = self.m.saved_path(cfg)
            saved.write_text("only_mutate = []\n", encoding="utf-8")
            before = cfg.read_text(encoding="utf-8")
            err = io.StringIO()
            with (
                mock.patch.object(self.m, "_mutmut", side_effect=AssertionError("ran")),
                contextlib.redirect_stderr(err),
                self.assertRaises(SystemExit) as caught,
            ):
                self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            # Exit 1 is the survivor gate's code; a refused run must not look like it.
            self.assertEqual(caught.exception.code, 2)
            self.assertIn("--restore", err.getvalue())
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)
            self.assertTrue(saved.exists())

    def test_a_copy_that_cannot_be_written_is_removed_and_is_exit_2(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            before = cfg.read_text(encoding="utf-8")
            real = os.fdopen

            def full_disk(fd: int, *args: object, **kwargs: object) -> object:
                handle = real(fd, *args, **kwargs)
                handle.write = mock.Mock(side_effect=OSError("no space left"))
                return handle

            err = io.StringIO()
            with (
                mock.patch.object(self.m.os, "fdopen", full_disk),
                mock.patch.object(self.m, "_mutmut", side_effect=AssertionError("ran")),
                contextlib.redirect_stderr(err),
            ):
                code = self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(code, 2)
            self.assertIn("no space left", err.getvalue())
            self.assertFalse(self.m.saved_path(cfg).exists())
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)

    def _restore_refused(self, cfg: Path) -> str:
        before = cfg.read_text(encoding="utf-8")
        err = io.StringIO()
        with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as caught:
            self.m.main(["--restore", "--config", str(cfg)])
        self.assertEqual(caught.exception.code, 2)
        self.assertEqual(cfg.read_text(encoding="utf-8"), before)
        self.assertTrue(os.path.lexists(self.m.saved_path(cfg)))
        return err.getvalue()

    def test_restore_refuses_a_copy_that_is_not_a_saved_selection(self) -> None:
        bad = (
            'only_mutate = ["src/a.p',
            'only_mutate = ["src/a.py"]',
            "only_mutate = 1\n",
            "only_mutate = [1]\n",
            'only_mutate = []\nsource_paths = ["."]\n',
            "token = 'x'\n",
        )
        for text in bad:
            with self.subTest(text=text), tempfile.TemporaryDirectory() as tmp:
                cfg = self._config(tmp)
                cfg.write_text(
                    cfg.read_text(encoding="utf-8").replace(
                        "only_mutate = []", 'only_mutate = ["src/kept.py"]'
                    ),
                    encoding="utf-8",
                )
                saved = self.m.saved_path(cfg)
                saved.write_text(self.m._saved_text(cfg, text), encoding="utf-8")
                self.assertIn("nothing was changed", self._restore_refused(cfg))
        # cut off in the first line, or written by something else
        for text in ("", self.m.SAVED_HEADER[:20], "only_mutate = []\n"):
            with self.subTest(text=text), tempfile.TemporaryDirectory() as tmp:
                cfg = self._config(tmp)
                self.m.saved_path(cfg).write_text(text, encoding="utf-8")
                self.assertIn("not a saved selection", self._restore_refused(cfg))

    def test_restore_refuses_a_symlinked_copy(self) -> None:
        for target in ("other", "missing"):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as tmp:
                cfg = self._config(tmp)
                Path(tmp, "other").write_text('only_mutate = ["x.py"]\n', encoding="utf-8")
                self.m.saved_path(cfg).symlink_to(target)
                self.assertIn("not a regular file", self._restore_refused(cfg))

    def test_the_copy_is_complete_or_absent(self) -> None:
        """A run killed while writing its copy must leave no file under the copy's name."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            with (
                mock.patch.object(self.m.os, "link", side_effect=KeyboardInterrupt),
                self.assertRaises(KeyboardInterrupt),
            ):
                self.m._save_original(cfg, 'only_mutate = ["src/kept.py"]\n')
            self.assertFalse(self.m.saved_path(cfg).exists())
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["pyproject.toml"])

    def test_write_refuses_while_a_saved_selection_is_pending(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            cfg = self._config(Path(tmp))
            before = cfg.read_text(encoding="utf-8")
            self.m.saved_path(cfg).write_text("only_mutate = []\n", encoding="utf-8")
            err = io.StringIO()
            with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as caught:
                self.m.main(["--write", "--files", "src/a.py", "--config", "pyproject.toml"])
            self.assertEqual(caught.exception.code, 2)
            self.assertIn("--restore", err.getvalue())
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)
            self.assertFalse(Path(tmp, "pyproject.toml.mutmut-diff.lock").exists())

    def test_a_copy_that_cannot_be_removed_is_exit_2_and_says_the_block_is_back(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            before = cfg.read_text(encoding="utf-8")

            def fake_run(cmd: list[str], **_: object) -> subprocess.CompletedProcess[str]:
                if cmd[-1] == "run":
                    self.m.saved_path(cfg).unlink()
                    self.m.saved_path(cfg).mkdir()
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            err = io.StringIO()
            with (
                self._mutmut_is(fake_run),
                contextlib.redirect_stdout(io.StringIO()),
                contextlib.redirect_stderr(err),
            ):
                code = self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(code, 2)
            self.assertIn("is back", err.getvalue())
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)

    def test_what_follows_a_parent_step_is_checked_where_it_is(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            Path("sub").mkdir()
            Path("real.toml").write_text("", encoding="utf-8")
            # a link beside the file named does not matter; a link that is named does
            Path("sub/pyproject.toml").symlink_to("../real.toml")
            Path("pyproject.toml").write_text("", encoding="utf-8")
            self.assertFalse(self.m._through_symlink(Path("sub/../pyproject.toml")))
            Path("pyproject.toml").unlink()
            Path("pyproject.toml").symlink_to("real.toml")
            self.assertTrue(self.m._through_symlink(Path("sub/../pyproject.toml")))

    def test_a_missing_git_is_exit_2_not_the_gate_code(self) -> None:
        err = io.StringIO()
        with (
            mock.patch.object(self.m.subprocess, "run", side_effect=FileNotFoundError("git")),
            contextlib.redirect_stderr(err),
            self.assertRaises(SystemExit) as caught,
        ):
            self.m.git("status")
        self.assertEqual(caught.exception.code, 2)
        self.assertIn("cannot run git", err.getvalue())

    def test_write_that_fails_is_exit_2_with_no_traceback_and_no_lock_left(self) -> None:
        """--write: a failed write is a message and exit 2, the config is as it was, and the
        lock file is removed."""
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            cfg = self._config(Path(tmp))
            before = cfg.read_text(encoding="utf-8")
            err = io.StringIO()
            with (
                mock.patch.object(self.m, "write_block", side_effect=OSError("read-only fs")),
                contextlib.redirect_stderr(err),
            ):
                code = self.m.main(["--write", "--files", "src/a.py", "--config", "pyproject.toml"])
            self.assertEqual(code, 2)
            self.assertIn("could not write the managed block", err.getvalue())
            self.assertIn("read-only fs", err.getvalue())
            self.assertNotIn("Traceback", err.getvalue())
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)
            self.assertFalse(Path(tmp, "pyproject.toml.mutmut-diff.lock").exists())

    def _lock_cannot_be_created(self, argv: list[str]) -> tuple[int, str, str]:
        """Run main with the lock's O_EXCL create refused (a permission error): the exit is a
        SystemExit with code 2 and a message, never an uncaught OSError."""
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            cfg = self._config(Path(tmp))
            before = cfg.read_text(encoding="utf-8")
            err = io.StringIO()
            with (
                mock.patch.object(self.m.os, "open", side_effect=PermissionError("denied")),
                contextlib.redirect_stderr(err),
                self.assertRaises(SystemExit) as caught,
            ):
                self.m.main([*argv, "--config", "pyproject.toml"])
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)
            self.assertNotIn("Traceback", err.getvalue())
            return caught.exception.code, err.getvalue(), before

    def test_a_lock_that_cannot_be_created_is_exit_2_for_run(self) -> None:
        code, err, _ = self._lock_cannot_be_created(["--run", "--files", "src/a.py"])
        self.assertEqual(code, 2)
        self.assertIn("cannot create the lock", err)

    def test_a_lock_that_cannot_be_created_is_exit_2_for_write(self) -> None:
        code, err, _ = self._lock_cannot_be_created(["--write", "--files", "src/a.py"])
        self.assertEqual(code, 2)
        self.assertIn("cannot create the lock", err)

    def test_a_lock_that_cannot_be_created_is_exit_2_for_restore(self) -> None:
        code, err, _ = self._lock_cannot_be_created(["--restore"])
        self.assertEqual(code, 2)
        self.assertIn("cannot create the lock", err)

    def test_an_unreadable_config_is_exit_2_with_no_traceback(self) -> None:
        """A config the user cannot read is a usage error (2), not an uncaught OSError (1)."""
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            self._config(Path(tmp))
            err = io.StringIO()
            with (
                mock.patch.object(self.m.Path, "read_text", side_effect=PermissionError("denied")),
                contextlib.redirect_stderr(err),
                self.assertRaises(SystemExit) as caught,
            ):
                self.m.main(["--files", "src/a.py", "--config", "pyproject.toml"])
            self.assertEqual(caught.exception.code, 2)
            self.assertNotIn("Traceback", err.getvalue())

    def test_a_symlinked_config_is_refused_for_write(self) -> None:
        """An atomic replace would swap the link for a file and leave its target untouched."""
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            target = Path(tmp, "real.toml")
            target.write_text("[tool.x]\na = 1\n\n" + _mutmut_table(), encoding="utf-8")
            before = target.read_text(encoding="utf-8")
            Path(tmp, "pyproject.toml").symlink_to("real.toml")
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = self.m.main(["--write", "--files", "src/a.py"])
            self.assertEqual(code, 2)
            self.assertIn("a symlink", err.getvalue())
            self.assertEqual(target.read_text(encoding="utf-8"), before)
            self.assertTrue(Path(tmp, "pyproject.toml").is_symlink())

    def test_a_config_in_a_symlinked_directory_is_refused_for_write(self) -> None:
        """A symlinked directory on the way to the config is refused the same way as a file."""
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            real = Path(tmp, "real")
            real.mkdir()
            target = real / "pyproject.toml"
            target.write_text("[tool.x]\na = 1\n\n" + _mutmut_table(), encoding="utf-8")
            before = target.read_text(encoding="utf-8")
            Path(tmp, "linked").symlink_to(real, target_is_directory=True)
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = self.m.main(
                    ["--write", "--files", "src/a.py", "--config", "linked/pyproject.toml"]
                )
            self.assertEqual(code, 2)
            self.assertIn("a symlink", err.getvalue())
            self.assertEqual(target.read_text(encoding="utf-8"), before)

    def test_a_string_source_paths_is_a_configuration_error_not_characters(self) -> None:
        """source_paths = "src" must not be split into ['s', 'r', 'c'] (that selects nothing, exit 3)."""
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            Path(tmp, "pyproject.toml").write_text(
                '[tool.mutmut]\nsource_paths = "src"\n', encoding="utf-8"
            )
            err = io.StringIO()
            with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as caught:
                self.m.main(["--files", "src/a.py", "--config", "pyproject.toml"])
            self.assertEqual(caught.exception.code, 2)
            self.assertIn("must be a list of strings", err.getvalue())
            self.assertNotIn("Traceback", err.getvalue())

    def test_a_non_table_tool_is_a_configuration_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            Path(tmp, "pyproject.toml").write_text('tool = "nope"\n', encoding="utf-8")
            err = io.StringIO()
            with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as caught:
                self.m.main(["--files", "src/a.py", "--config", "pyproject.toml"])
            self.assertEqual(caught.exception.code, 2)
            self.assertNotIn("Traceback", err.getvalue())

    def test_parent_traversal_without_a_symlink_is_allowed(self) -> None:
        """sub/../pyproject.toml names a regular file; only real symlinks are refused."""
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "sub").mkdir()
            self.assertFalse(self.m._through_symlink(Path(tmp, "sub", "..", "pyproject.toml")))
            with contextlib.chdir(tmp):
                self.assertFalse(self.m._through_symlink(Path("sub", "..", "pyproject.toml")))

    def test_a_self_referencing_symlink_is_refused_without_a_traceback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            Path(tmp, "loop.toml").symlink_to("loop.toml")
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = self.m.main(["--restore", "--config", "loop.toml"])
            self.assertEqual(code, 2)
            self.assertNotIn("Traceback", err.getvalue())

    def test_a_lock_that_cannot_be_removed_is_kept_and_exit_2(self) -> None:
        """If the lock cannot be removed it stays, so the next run still refuses."""
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            cfg = Path(tmp, "pyproject.toml")
            cfg.write_text("", encoding="utf-8")
            lock = Path(tmp, "pyproject.toml.mutmut-diff.lock")
            err = io.StringIO()
            with (
                mock.patch.object(self.m.Path, "unlink", side_effect=PermissionError("denied")),
                contextlib.redirect_stderr(err),
                self.assertRaises(SystemExit) as caught,
            ):
                with self.m.exclusive(cfg):
                    pass
            self.assertEqual(caught.exception.code, 2)
            self.assertIn("which is kept", err.getvalue())
            self.assertNotIn("Traceback", err.getvalue())
            self.assertTrue(lock.exists())
            lock.unlink()

    def test_run_puts_back_the_block_as_it_was_not_an_empty_one(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            self.m.write_block(cfg, 'only_mutate = ["src/kept.py"]\n')
            before = cfg.read_text(encoding="utf-8")
            done = subprocess.CompletedProcess([], 0, stdout="", stderr="")
            with mock.patch.object(self.m, "_mutmut", return_value=done):
                self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)

    def _run_with_failing_restore(
        self, cfg: Path, *, survivors: str, max_survivors: int | None, bad_bytes: bool, code: int
    ) -> tuple[int, str]:
        """Run with a mutmut that exits `code`, then corrupt the config so the restore fails."""

        def fake_run(cmd: list[str], **_: object) -> subprocess.CompletedProcess[str]:
            if cmd[-1] == "run":
                if bad_bytes:
                    # the user leaves bytes that are not UTF-8 in the file during the run
                    cfg.write_bytes(cfg.read_bytes() + b"\xff\xfe\n")
                return subprocess.CompletedProcess(cmd, code, stdout="", stderr="")
            return subprocess.CompletedProcess(cmd, 0, stdout=survivors, stderr="")

        err = io.StringIO()
        real_write = self.m.write_block
        calls: list[int] = []

        def restore_fails(path: Path, body: str) -> None:
            calls.append(1)
            if len(calls) == 2:  # the first call fills the block, the second is the restore
                raise OSError("permission denied")
            real_write(path, body)

        # With bad bytes the real restore fails on its own: it reads the file as UTF-8.
        patched_write = restore_fails if not bad_bytes else real_write
        with (
            self._mutmut_is(fake_run),
            mock.patch.object(self.m, "write_block", patched_write),
            contextlib.redirect_stderr(err),
        ):
            got = self.m.run_mutmut(
                cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=max_survivors
            )
        return got, err.getvalue()

    def test_failed_restore_on_oserror_is_an_error_even_when_the_run_passed(self) -> None:
        """A restore that raises OSError leaves the config filled: exit 2, and say so."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            got, err = self._run_with_failing_restore(
                cfg, survivors="", max_survivors=None, bad_bytes=False, code=0
            )
            self.assertEqual(got, 2)
            self.assertIn("could not put the managed block back", err)
            self.assertIn("--restore", err)

    def test_failed_restore_beats_the_survivor_gate(self) -> None:
        """Survivors above the limit do not hide a failed restore: the config is left dirty."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            got, err = self._run_with_failing_restore(
                cfg,
                survivors="pkg.a.f__mutmut_1: survived\n",
                max_survivors=0,
                bad_bytes=False,
                code=0,
            )
            self.assertEqual(got, 2)
            self.assertIn("could not put the managed block back", err)

    def test_restore_that_cannot_decode_the_file_is_an_error(self) -> None:
        """Non-UTF-8 bytes left in the config make the restore raise UnicodeDecodeError."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            got, err = self._run_with_failing_restore(
                cfg, survivors="", max_survivors=None, bad_bytes=True, code=0
            )
            self.assertEqual(got, 2)
            self.assertIn("could not put the managed block back", err)

    def test_a_failing_mutmut_run_is_exit_2_as_the_docs_say(self) -> None:
        """commands.md documents exit 2 for a mutmut error, whatever mutmut's own code was."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            before = cfg.read_text(encoding="utf-8")

            def fake_run(cmd: list[str], **_: object) -> subprocess.CompletedProcess[str]:
                return subprocess.CompletedProcess(cmd, 5 if cmd[-1] == "run" else 0, "", "")

            with self._mutmut_is(fake_run):
                code = self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(code, 2)
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)

    def test_no_tests_counts_against_the_gate_like_a_survivor(self) -> None:
        """An unreached mutant is unproven: the gate counts it, and reports it apart."""
        out = (
            "    pkg.a.f__mutmut_1: killed\n"
            "    pkg.a.f__mutmut_2: survived\n"
            "    pkg.b.g__mutmut_1: no tests\n"
        )
        self.assertEqual(self.m.count_survivors(out), 1)
        self.assertEqual(self.m.count_uncovered(out), 1)
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            done = subprocess.CompletedProcess([], 0, stdout=out, stderr="")
            with (
                mock.patch.object(self.m, "_mutmut", return_value=done),
                contextlib.redirect_stdout(io.StringIO()),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                self.assertEqual(
                    self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=2), 0
                )
                self.assertEqual(
                    self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=1), 1
                )

    def _gate(self, out: str, max_survivors: int) -> tuple[int, str]:
        """Run the gate over a fixture `mutmut results` output, as the CLI would see it."""
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            done = subprocess.CompletedProcess([], 0, stdout=out, stderr="")
            stdout = io.StringIO()
            with (
                mock.patch.object(self.m, "_mutmut", return_value=done),
                contextlib.redirect_stdout(stdout),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                code = self.m.run_mutmut(
                    cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=max_survivors
                )
            return code, stdout.getvalue()

    def test_timeout_fails_the_gate_fail_closed(self) -> None:
        """A mutant that hit its time limit has no verdict: it is not killed, so it fails."""
        out = "    pkg.a.f__mutmut_1: killed\n    pkg.a.f__mutmut_2: timeout\n"
        self.assertEqual(self.m.count_unkilled(out), {"timeout": 1})
        code, stdout = self._gate(out, 0)
        self.assertEqual(code, 1)
        self.assertIn("timeout: 1", stdout)
        self.assertEqual(self._gate(out, 1)[0], 0)  # one unkilled mutant, one allowed

    def test_suspicious_fails_the_gate_fail_closed(self) -> None:
        """mutmut's 'suspicious' is a run that crashed in a way that is not a kill: it fails."""
        out = "    pkg.a.f__mutmut_1: killed\n    pkg.a.f__mutmut_2: suspicious\n"
        self.assertEqual(self.m.count_unkilled(out), {"suspicious": 1})
        code, stdout = self._gate(out, 0)
        self.assertEqual(code, 1)
        self.assertIn("suspicious: 1", stdout)
        self.assertEqual(self._gate(out, 1)[0], 0)

    def test_not_checked_fails_the_gate_fail_closed(self) -> None:
        """A mutant mutmut never checked is unproven, so it fails like a survivor."""
        out = "    pkg.a.f__mutmut_1: killed\n    pkg.a.f__mutmut_2: not checked\n"
        self.assertEqual(self.m.count_unkilled(out), {"not checked": 1})
        code, stdout = self._gate(out, 0)
        self.assertEqual(code, 1)
        self.assertIn("not checked: 1", stdout)
        self.assertEqual(self._gate(out, 1)[0], 0)

    def test_only_killed_mutants_pass_the_gate(self) -> None:
        out = "    pkg.a.f__mutmut_1: killed\n    pkg.a.f__mutmut_2: killed\n"
        self.assertEqual(self.m.count_unkilled(out), {})
        self.assertEqual(self._gate(out, 0)[0], 0)

    def test_caught_by_type_check_is_a_kill_and_passes_the_gate(self) -> None:
        """The type checker rejected the mutant: that is a kill, so it does not count."""
        out = "    pkg.a.f__mutmut_1: killed\n    pkg.a.f__mutmut_2: caught by type check\n"
        self.assertEqual(self.m.count_unkilled(out), {})
        code, stdout = self._gate(out, 0)
        self.assertEqual(code, 0)
        self.assertNotRegex(stdout, r"caught by type check: \d")  # no summary count for it

    def test_other_statuses_still_fail_the_gate(self) -> None:
        """Only killed and caught-by-type-check pass; every other status fails closed."""
        for status in ("skipped", "segfault", "check was interrupted by user"):
            with self.subTest(status=status):
                out = f"    pkg.a.f__mutmut_1: {status}\n"
                self.assertEqual(self.m.count_unkilled(out), {status: 1})
                code, stdout = self._gate(out, 0)
                self.assertEqual(code, 1)
                self.assertIn(f"{status}: 1", stdout)

    def test_source_root_dot_selects_the_whole_tree(self) -> None:
        for root in (".", "./"):
            with self.subTest(root=root):
                got = self.m.select_files(
                    ["module.py", "pkg/x.py", "tests/test_m.py"],
                    source_paths=[root],
                    do_not_mutate=[],
                )
                self.assertEqual(got, ["module.py", "pkg/x.py"])

    def test_directory_boundary_still_applies_to_named_roots(self) -> None:
        self.assertEqual(
            self.m.select_files(["srcx/a.py", "src/a.py"], source_paths=["src"], do_not_mutate=[]),
            ["src/a.py"],
        )

    def test_test_files_under_a_source_root_are_not_selected(self) -> None:
        changed = [
            "src/pkg/tests/test_a.py",
            "src/pkg/test_b.py",
            "src/pkg/x_test.py",
            "src/pkg/conftest.py",
            "src/test/t.py",
            "src/pkg/testing.py",
            "src/pkg/latest.py",
        ]
        got = self.m.select_files(changed, source_paths=["src"], do_not_mutate=[])
        self.assertEqual(got, ["src/pkg/latest.py", "src/pkg/testing.py"])

    @unittest.skipUnless(os.sep == "/", "a backslash separates names only on Windows")
    def test_a_backslash_in_a_posix_name_is_part_of_the_name(self) -> None:
        self.assertEqual(
            self.m.select_files(["src/a\\b.py"], source_paths=["src"], do_not_mutate=[]),
            ["src/a\\b.py"],
        )

    def test_names_outside_the_basic_plane_render_as_valid_toml(self) -> None:
        names = ["src/\U0001f642.py", 'src/q"b\\s\r\t.py', "src/caf\u00e9.py"]
        data = tomllib.loads(self.m.render_only_mutate(names))
        self.assertEqual(data["only_mutate"], names)

    def test_a_failing_results_call_is_an_error_and_the_block_is_restored(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            before = cfg.read_text(encoding="utf-8")

            def fake_run(cmd: list[str], **_: object) -> subprocess.CompletedProcess[str]:
                if cmd[-1] == "results":
                    return subprocess.CompletedProcess(cmd, 4, stdout="", stderr="results boom\n")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            err = io.StringIO()
            with (
                self._mutmut_is(fake_run),
                contextlib.redirect_stderr(err),
            ):
                code = self.m.run_mutmut(cfg, 'only_mutate = ["src/a.py"]\n', max_survivors=None)
            self.assertEqual(code, 2)
            self.assertIn("results boom", err.getvalue())
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)

    def test_a_failed_replace_keeps_the_old_config_and_leaves_no_temp_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self._config(tmp)
            before = cfg.read_text(encoding="utf-8")
            with (
                mock.patch.object(self.m.os, "replace", side_effect=OSError("disk full")),
                self.assertRaises(OSError),
            ):
                self.m.write_block(cfg, 'only_mutate = ["src/a.py"]\n')
            self.assertEqual(cfg.read_text(encoding="utf-8"), before)
            self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()), ["pyproject.toml"])

    def test_render_block_is_valid_toml(self) -> None:
        text = self.m.render_only_mutate(["src/a.py", 'src/we"ird.py', "src/a[1].py"])
        data = tomllib.loads(text)
        self.assertEqual(data["only_mutate"][0], "src/a.py")
        self.assertEqual(len(data["only_mutate"]), 3)


class MutmutDiffCli(NeedsUv):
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

    def test_worktree_flag_lists_a_file_never_added(self) -> None:
        d = self.make_repo("app")
        (d / "src/pkg/fresh.py").write_text("def f() -> int:\n    return 1\n")
        (self.git_root / ".gitignore").write_text("ignored.py\n")
        (d / "src/pkg/ignored.py").write_text("X = 1\n")
        self.assertEqual(self.script(d, "--base", "main").returncode, 3)
        r = self.script(d, "--base", "main", "--worktree")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(tomllib.loads(r.stdout)["only_mutate"], ["src/pkg/fresh.py"])

    def test_a_link_that_became_a_module_is_a_change(self) -> None:
        d = self.make_repo()
        git(d, "checkout", "-q", "main")
        (d / "src/pkg/b.py").unlink()
        (d / "src/pkg/b.py").symlink_to("a.py")
        git(d, "commit", "-q", "-am", "link")
        git(d, "checkout", "-q", "-B", "feature")
        (d / "src/pkg/b.py").unlink()
        (d / "src/pkg/b.py").write_text("def f() -> int:\n    return 1\n")
        git(d, "commit", "-q", "-am", "module")
        r = self.script(d, "--base", "main")
        self.assertEqual(r.returncode, 0, r.stderr)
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

    def test_non_ascii_names_survive_the_worktree_diff_under_the_c_locale(self) -> None:
        """Git output is read as bytes and decoded as UTF-8; UTF-8 mode lets the file checks
        open non-ASCII names while the locale is C."""
        d = self.make_repo()
        committed, loose = "src/caf\u00e9.py", "src/na\u00efve \u65e5\u672c.py"
        (d / committed).write_text("def f(x: int) -> int:\n    return x\n", encoding="utf-8")
        git(d, "add", "-A")
        git(d, "commit", "-q", "-m", "committed")
        (d / loose).write_text("def g(x: int) -> int:\n    return x\n", encoding="utf-8")
        git(d, "add", "-N", loose)  # known to git, not committed: only the worktree diff has it
        env = {"LC_ALL": "C", "PYTHONUTF8": "1", "PYTHONCOERCECLOCALE": "0"}
        r = run([sys.executable, str(MUTMUT_DIFF), "--base", "main", "--worktree"], d, env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(sorted(tomllib.loads(r.stdout)["only_mutate"]), sorted([committed, loose]))

    def test_non_ascii_names_on_an_ascii_filesystem_are_a_usage_error(self) -> None:
        """Dropping such a file silently would exit 3 as if nothing changed: say so instead."""
        d = self.make_repo()
        name = "src/caf\u00e9.py"
        (d / name).write_text("def f(x: int) -> int:\n    return x\n", encoding="utf-8")
        git(d, "add", "-A")
        git(d, "commit", "-q", "-m", "non-ascii")
        env = {"LC_ALL": "C", "PYTHONUTF8": "0", "PYTHONCOERCECLOCALE": "0"}
        r = run([sys.executable, str(MUTMUT_DIFF), "--base", "main"], d, env)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("cannot open", r.stderr)
        self.assertNotIn("Traceback", r.stderr)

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

    def _touch_and_commit(self, d: Path) -> None:
        (d / "src/pkg/a.py").write_text((d / "src/pkg/a.py").read_text() + "\n# touched\n")
        git(d, "commit", "-q", "-am", "change")

    def test_a_carriage_return_in_a_name_survives_git(self) -> None:
        """Text-mode git output would turn the CR into a newline and mangle the name."""
        d = self.make_repo()
        name = "src/pkg/a\rb.py"
        (d / name).write_text("def f(x: int) -> int:\n    return x\n", encoding="utf-8")
        git(d, "add", "-A")
        git(d, "commit", "-q", "-m", "cr name")
        r = self.script(d, "--base", "main")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(tomllib.loads(r.stdout)["only_mutate"], [name])

    def test_a_file_deleted_since_its_commit_is_not_mutated(self) -> None:
        d = self.make_repo()
        self._touch_and_commit(d)
        git(d, "rm", "-q", "src/pkg/a.py")
        r = self.script(d, "--base", "main", "--worktree")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("only_mutate = []", (d / "pyproject.toml").read_text())

    def test_a_broken_config_is_a_usage_error_not_a_traceback(self) -> None:
        d = self.make_repo()
        (d / "pyproject.toml").write_text("[tool.mutmut\nbroken = \n")
        r = self.script(d, "--base", "main", "--write")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertNotIn("Traceback", r.stderr)

    def test_run_refuses_a_config_that_mutmut_does_not_read(self) -> None:
        """mutmut reads only ./pyproject.toml; a block written elsewhere would be ignored."""
        d = self.make_repo()
        self._touch_and_commit(d)
        other = d / "other.toml"
        other.write_text((d / "pyproject.toml").read_text())
        before, other_before = (d / "pyproject.toml").read_text(), other.read_text()
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        r = run(
            [
                FIX.venv_bin("python"),
                str(MUTMUT_DIFF),
                "--base",
                "main",
                "--run",
                "--config",
                "other.toml",
            ],
            d,
            env,
        )
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertEqual(other.read_text(), other_before)
        self.assertEqual((d / "pyproject.toml").read_text(), before)

    def test_a_held_lock_refuses_a_write_and_is_left_alone(self) -> None:
        d = self.make_repo()
        self._touch_and_commit(d)
        lock = d / "pyproject.toml.mutmut-diff.lock"
        lock.write_text("")
        before = (d / "pyproject.toml").read_text()
        r = self.script(d, "--base", "main", "--write")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertTrue(lock.exists())
        self.assertEqual((d / "pyproject.toml").read_text(), before)

    def test_the_lock_is_removed_after_a_write(self) -> None:
        d = self.make_repo()
        self._touch_and_commit(d)
        r = self.script(d, "--base", "main", "--write")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse((d / "pyproject.toml.mutmut-diff.lock").exists())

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

    def gate(self, d: Path, *files: str) -> subprocess.CompletedProcess[str]:
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        args = ["--files", *files, "--run", "--max-survivors", "0"]
        return run([FIX.venv_bin("python"), str(MUTMUT_DIFF), *args], d, env)

    def two_file_repo(self) -> Path:
        """a.py is fully tested, b.py has a survivor (its only test proves too little)."""
        d = self.make_repo()
        body = "def {0}(x: int, y: int) -> int:\n    return x + y\n"
        (d / "src/pkg/a.py").write_text(body.format("add"))
        (d / "src/pkg/b.py").write_text(body.format("plus"))
        (d / "tests/test_a.py").write_text(
            "from pkg.a import add\n\n\ndef test_add() -> None:\n    assert add(1, 2) == 3\n"
        )
        (d / "tests/test_b.py").write_text(
            "from pkg.b import plus\n\n\ndef test_plus() -> None:\n    assert plus(1, 0) == 1\n"
        )
        return d

    def test_a_second_run_on_another_file_gives_that_files_own_verdict(self) -> None:
        """mutmut caches by file and does not notice a new selection: b.py must be judged by
        its own tests, whether it is as the first run left it or edited since."""
        for edited in (False, True):
            with self.subTest(edited=edited):
                d = self.two_file_repo()
                first = self.gate(d, "src/pkg/a.py")
                self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
                if edited:
                    b = d / "src/pkg/b.py"
                    b.write_text(b.read_text() + "\n# touched\n")
                second = self.gate(d, "src/pkg/b.py")
                self.assertEqual(second.returncode, 1, second.stdout + second.stderr)
                self.assertRegex(second.stdout, r"pkg\.b\.\S+: survived")
                self.assertRegex(second.stdout, r"(?m)^-    return x \+ y$")  # the change
                self.assertIn("mutmut-diff: no tests: 0", second.stdout)
                self.assertNotIn("pkg.a.", second.stdout)

    def test_a_better_test_clears_the_survivor_on_the_next_run(self) -> None:
        d = self.two_file_repo()
        self.assertEqual(self.gate(d, "src/pkg/b.py").returncode, 1)
        test = d / "tests/test_b.py"
        test.write_text(test.read_text().replace("plus(1, 0) == 1", "plus(1, 2) == 3"))
        again = self.gate(d, "src/pkg/b.py")
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)

    def test_a_name_with_glob_characters_mutates_only_that_file(self) -> None:
        """Unescaped, a[1].py is a pattern that matches a1.py and not itself."""
        d = self.make_repo()
        for name in ("a[1]", "a1"):
            shutil.copy(d / "src/pkg/a.py", d / f"src/pkg/{name}.py")
        (d / "tests/test_a.py").write_text(
            "from importlib import import_module\n\n\ndef test_add() -> None:\n"
            '    for name in ("a[1]", "a1"):\n'
            '        assert import_module(f"pkg.{name}").add(1, 2) == 3\n'
        )
        r = self.gate(d, "src/pkg/a[1].py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)  # is_pos has no test
        self.assertIn("pkg.a[1].", r.stdout)
        self.assertNotIn("pkg.a1.", r.stdout)
        self.assertFalse((d / "mutants").exists())

    def test_an_untested_file_fails_the_zero_survivor_gate(self) -> None:
        """A fully killed, covered file plus a file no test reaches: --max-survivors 0 must
        fail, because a mutant nothing runs is as unproven as one that survives."""
        d = self.make_repo()
        (d / "src/pkg/a.py").write_text("def add(x: int, y: int) -> int:\n    return x + y\n")
        (d / "src/pkg/b.py").write_text("def mul(x: int, y: int) -> int:\n    return x * y\n")
        (d / "tests/test_a.py").write_text(
            "from pkg.a import add\n\n\ndef test_add() -> None:\n"
            "    assert add(1, 2) == 3\n    assert add(-1, 1) == 0\n    assert add(0, 0) == 0\n"
        )
        git(d, "commit", "-q", "-am", "change")
        before = (d / "pyproject.toml").read_text()
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        r = run(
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
        out = r.stdout + r.stderr
        self.assertEqual(r.returncode, 1, out)
        self.assertRegex(out, r"pkg\.b\.\S+: no tests")  # the untested file is what failed it
        self.assertNotRegex(out, r"pkg\.a\.\S+: survived")  # the covered file is fully killed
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
        script_word = "uv run --frozen python" if runner == "uv" else "python"
        cmd = self.commands()[name].replace("{run}", run_word).replace("{bin}", bin_word)
        cmd = cmd.replace("{script}", script_word)
        env = dict(extra_env or {})
        if runner == "pip":
            env["PATH"] = f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"
        return run(["bash", "-c", cmd], FIX.root, env)

    def test_every_command_is_defined(self) -> None:
        self.assertEqual(sorted(self.commands()), sorted(self.NAMES))

    def test_the_runnable_commands_pass_on_the_fixture(self) -> None:
        need_uv(self)
        for name in self.RUNNABLE:
            for runner in ("uv", "pip"):
                with self.subTest(command=name, runner=runner):
                    r = self.shell(name, runner)
                    self.assertEqual(r.returncode, 0, f"{name}\n{r.stdout}{r.stderr}")

    def test_ast_command_passes_on_the_fixture_with_the_shipped_rules(self) -> None:
        need_uv(self)
        sg = STD.parent / "lint" / "ast-grep" / "python" / "sgconfig.yml"
        for runner in ("uv", "pip"):
            with self.subTest(runner=runner):
                r = self.shell("ast", runner, {"AST_GREP_CONFIG": str(sg)})
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_ast_command_refuses_a_suppression_that_would_hide_itself(self) -> None:
        need_uv(self)
        # At the place the README says to copy them, so the command's default finds them.
        rules = FIX.root / ".ast-grep" / "python"
        shutil.copytree(STD.parent / "lint" / "ast-grep" / "python", rules)
        line = "v = 1 if True else (2 if True else 3)"
        ignore = "ast-grep-" + "ignore"
        cases = {
            f"{line}  # {ignore}\n": False,
            f"{line}  #\u00a0{ignore}\n": False,
            f"{line}  #: {ignore}\n": False,
            f"{line}  # 1 {ignore}\n": False,
            f"# 2026 {ignore}\n\n{line}\n": False,
            f"{line}  # _{ignore}\n": False,
            f"{line}  # \u0663 {ignore}\n": False,
            f"{line}  # 1 {ignore}: nested-ternary\n": False,
            f"{line}  # {ignore}  # reason: none given\n": False,
            f"{line}  # {ignore}: nested-ternary, ignore-needs-reason  # reason: x\n": False,
            f"{line}  # {ignore}: nested-ternary # reason: b, ignore-needs-reason\n": False,
            f"{line}  # {ignore}: nested-ternary  # reason: a fixture\n": True,
            f"{line}  # {ignore}: nested-ternary, cast-any  # reason: a fixture\n": True,
        }
        try:
            for suffix in (".py", ".pyi", ".py3", ".bzl"):
                probe = FIX.root / "src" / "fixture_pkg" / f"quiet{suffix}"
                for text, passes in cases.items():
                    with self.subTest(text=text, suffix=suffix):
                        probe.write_text(text, encoding="utf-8")
                        r = self.shell("ast", "uv")
                        self.assertEqual(r.returncode == 0, passes, r.stdout + r.stderr)
                probe.unlink()
        finally:
            shutil.rmtree(FIX.root / ".ast-grep")
            for probe in (FIX.root / "src" / "fixture_pkg").glob("quiet.*"):
                probe.unlink()

    def test_ast_command_refuses_a_suppression_wherever_ast_grep_reads(self) -> None:
        need_uv(self)
        rules = FIX.root / ".ast-grep" / "python"
        shutil.copytree(STD.parent / "lint" / "ast-grep" / "python", rules)
        line = "v = 1 if True else (2 if True else 3)"
        ignore = "ast-grep-" + "ignore"
        # Directory names a search might leave out, and every extension read as Python.
        places = [
            "src/fixture_pkg/mutants/quiet.py",
            "src/fixture_pkg/node_modules/quiet.py",
            "src/fixture_pkg/BUILD.bazel",
            "src/fixture_pkg/quiet.bzl",
        ]
        # ast-grep skips what an ignore file names, and the fixture's names every "mutants".
        # Anchor it to the root, so a package that only shares the name is read.
        ignore_file = FIX.root / ".ignore"
        ignored = ignore_file.read_text(encoding="utf-8")
        try:
            ignore_file.write_text(ignored.replace("mutants", "/mutants"), encoding="utf-8")
            for place in places:
                probe = FIX.root / place
                made = not probe.parent.exists()
                probe.parent.mkdir(exist_ok=True)
                # The finding first, then silenced: the premise of the refusal.
                for text, found in ((line, "nested-ternary"), (f"{line}  # {ignore}", ignore)):
                    with self.subTest(place=place, found=found):
                        probe.write_text(f"{text}\n", encoding="utf-8")
                        r = self.shell("ast", "uv")
                        self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                        self.assertIn(found, r.stdout)
                        self.assertIn(probe.name, r.stdout)
                probe.unlink()
                if made:
                    probe.parent.rmdir()
        finally:
            ignore_file.write_text(ignored, encoding="utf-8")
            shutil.rmtree(FIX.root / ".ast-grep")
            for place in places:
                (FIX.root / place).unlink(missing_ok=True)

    def test_ast_command_finds_a_problem_wherever_the_file_is(self) -> None:
        need_uv(self)
        rules = STD.parent / "lint" / "ast-grep" / "python"
        line = "v = 1 if True else (2 if True else 3)\n"
        hidden = {
            "hidden directory": (".hidden/a.py", "", ""),
            "hidden file": ("src/.a.py", "", ""),
            ".ignore": ("src/a.py", ".ignore", "src/a.py"),
            "parent .ignore": ("src/a.py", "../.ignore", "a.py"),
            ".gitignore, committed all the same": ("src/a.py", ".gitignore", "src/a.py"),
            "info/exclude, committed all the same": ("src/a.py", ".git/info/exclude", "src/a.py"),
        }
        cmd = self.commands()["ast"].replace("{bin}", "")
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}

        def repo(tmp: str, path: str) -> Path:
            d = Path(tmp, "repo")
            shutil.copytree(rules, d / ".ast-grep" / "python")
            (d / path).parent.mkdir(parents=True, exist_ok=True)
            (d / path).write_text(line, encoding="utf-8")
            return d

        def commit_all(d: Path) -> None:
            for argv in (["git", "init", "-q"], ["git", "add", "-A", "-f", "--", "."]):
                r = run(argv, d)
                self.assertEqual(r.returncode, 0, r.stderr)

        for how, (path, ignore_file, entry) in hidden.items():
            with self.subTest(how), tempfile.TemporaryDirectory() as tmp:
                d = repo(tmp, path)
                commit_all(d)
                if ignore_file:
                    (d / ignore_file).parent.mkdir(parents=True, exist_ok=True)
                    (d / ignore_file).write_text(f"{entry}\n", encoding="utf-8")
                r = run(["bash", "-c", cmd], d, env)
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertIn(path, r.stdout)

        # What git ignores and does not track is not in a fresh checkout: tool output.
        with self.subTest("untracked output"), tempfile.TemporaryDirectory() as tmp:
            d = repo(tmp, "src/a.py")
            (d / "src" / "a.py").write_text("v = 1\n", encoding="utf-8")
            odd = ["\u00e9", "[cache]", "sp ", "a*b", "q?", "{x,y}", "back\\slash", 'qu"ote', "!bang"]
            patterns = ["/mutants/", "/build/"]
            patterns += ["/" + re.sub(r"([\[\]*?{}\\ !])", r"\\\1", name) + "/" for name in odd]
            (d / ".gitignore").write_text("\n".join(patterns) + "\n", encoding="utf-8")
            commit_all(d)
            made = [f"{name}/a.py" for name in odd]
            for path in ("mutants/a.py", "build/lib/a.py", ".venv/a.py", *made):
                (d / path).parent.mkdir(parents=True, exist_ok=True)
                (d / path).write_text(line, encoding="utf-8")
            r = run(["bash", "-c", cmd], d, env)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

        # A link is not followed: it must point to code the scan reads at its own path.
        marker = "ast-grep-" + "ignore"
        silenced = f"# {marker}\n\n{line}"
        links = {
            "a file of another kind": ("src/l.py", "../outside.inc", "outside.inc"),
            "a file outside the repository": ("src/l.py", "../../ext/a.py", "../ext/a.py"),
            "a directory outside the repository": ("linked", "../ext", "../ext/a.py"),
            "an ignored directory": ("linked", "made", "made/a.py"),
        }
        for how, (link, target, code) in links.items():
            with self.subTest(how), tempfile.TemporaryDirectory() as tmp:
                d = repo(tmp, code)
                (d / code).write_text(silenced, encoding="utf-8")
                (d / "src").mkdir(exist_ok=True)
                (d / ".gitignore").write_text("/made/\n", encoding="utf-8")
                (d / link).symlink_to(target)
                for argv in (["git", "init", "-q"], ["git", "add", "-A"]):
                    run(argv, d)
                r = run(["bash", "-c", cmd], d, env)
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertIn(f"./{link}: a link to code the scan does not read", r.stderr)

        with self.subTest("links to code the scan reads"), tempfile.TemporaryDirectory() as tmp:
            d = repo(tmp, "real/a.py")
            (d / "real" / "a.py").write_text("v = 1\n", encoding="utf-8")
            (d / "linked").symlink_to("real")
            (d / "b.py").symlink_to("real/a.py")
            (d / "loop").symlink_to(".")
            (d / "dangling").symlink_to("nowhere")
            commit_all(d)
            r = run(["bash", "-c", cmd], d, env)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

        # A virtual environment with a committed file is read, so its suppressions count.
        with self.subTest("committed .venv"), tempfile.TemporaryDirectory() as tmp:
            d = repo(tmp, ".venv/a.py")
            (d / ".venv" / "a.py").write_text(f"v = 1  # {marker}\n", encoding="utf-8")
            commit_all(d)
            r = run(["bash", "-c", cmd], d, env)
            self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn(".venv/a.py", r.stdout)

    def shipped_ast(self, tmp: str, files: dict[str, str], links: dict[str, str], ignore: str = "") -> subprocess.CompletedProcess[str]:
        """The ast command in a repository that tracks files and links; names starting with + stay untracked."""
        d = Path(tmp, "repo")
        shutil.copytree(STD.parent / "lint" / "ast-grep" / "python", d / ".ast-grep" / "python")
        (d / ".gitignore").write_text(ignore, encoding="utf-8")
        for name, text in files.items():
            if not name.startswith("+"):
                (d / name).parent.mkdir(parents=True, exist_ok=True)
                (d / name).write_text(text, encoding="utf-8")
        for link, target in links.items():
            (d / link).parent.mkdir(parents=True, exist_ok=True)
            (d / link).symlink_to(target)
        for argv in (["git", "init", "-q"], ["git", "add", "-A", "-f", "--", "."]):
            r = run(argv, d)
            self.assertEqual(r.returncode, 0, r.stderr)
        for name, text in files.items():
            if name.startswith("+"):
                (d / name[1:]).parent.mkdir(parents=True, exist_ok=True)
                (d / name[1:]).write_text(text, encoding="utf-8")
        cmd = self.commands()["ast"].replace("{bin}", "")
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        return run(["bash", "-c", cmd], d, env)

    def test_ast_command_refuses_a_link_into_a_skipped_virtual_environment(self) -> None:
        need_uv(self)
        silenced = "# ast-grep-" + "ignore\n\nv = 1 if True else (2 if True else 3)\n"
        links = {
            "a file": ("linked.py", ".venv/a.py"),
            "a directory": ("linked", ".venv/pkg"),
            "the environment itself": ("linked", ".venv"),
            "a nested one": ("linked.py", "sub/.venv/a.py"),
        }
        for how, (link, target) in links.items():
            code = f"+{target}" if target.endswith(".py") else f"+{target}/a.py"
            with self.subTest(how), tempfile.TemporaryDirectory() as tmp:
                r = self.shipped_ast(tmp, {code: silenced}, {link: target})
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertIn(f"./{link}: a link to code the scan does not read", r.stderr)

    def test_ast_command_allows_links_a_virtual_environment_makes_itself(self) -> None:
        need_uv(self)
        with tempfile.TemporaryDirectory() as tmp:
            files = {"+.venv/lib/a.py": "v = 1\n"}
            r = self.shipped_ast(tmp, files, {})
            (Path(tmp, "repo", ".venv", "lib64")).symlink_to("lib")
            r = run(["bash", "-c", self.commands()["ast"].replace("{bin}", "")], Path(tmp, "repo"),
                    {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"})
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        # Committed, so the environment is read, and a link into it is too.
        with tempfile.TemporaryDirectory() as tmp:
            r = self.shipped_ast(tmp, {".venv/a.py": "v = 1\n"}, {"linked.py": ".venv/a.py"})
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_ast_command_leaves_alone_an_untracked_link_ignored_as_a_directory(self) -> None:
        """A pattern ending in a slash does not match a link: worktrees link these in."""
        need_uv(self)
        cmd = self.commands()["ast"].replace("{bin}", "")
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        cases = {
            "anchored": ("target", "/target/\n"),
            "any depth": ("node_modules", "node_modules/\n"),
            "nested": ("sub/node_modules", "node_modules/\n"),
            "odd name": ("sub/a b[1]*", "a*/\n"),
        }
        for how, (link, ignore) in cases.items():
            with self.subTest(how), tempfile.TemporaryDirectory() as tmp:
                outside = Path(tmp, "elsewhere")
                outside.mkdir()
                (outside / "a.py").write_text("v = 1  # ast-grep-" + "ignore\n", encoding="utf-8")
                r = self.shipped_ast(tmp, {"src/a.py": "v = 1\n", "sub/b.py": "v = 1\n"}, {}, ignore=ignore)
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                d = Path(tmp, "repo")
                (d / link).symlink_to(outside)
                r = run(["bash", "-c", cmd], d, env)
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                # The same link, committed, is part of the change.
                self.assertEqual(run(["git", "add", "-f", "--", f":(literal){link}"], d).returncode, 0)
                r = run(["bash", "-c", cmd], d, env)
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertIn(f"./{link}: a link to code the scan does not read", r.stderr)

    def test_ast_command_still_refuses_other_untracked_links(self) -> None:
        need_uv(self)
        cmd = self.commands()["ast"].replace("{bin}", "")
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        cases = {
            "not ignored": ("linked", "/target/\n", "a.py"),
            "ignored somewhere else": ("sub/target", "/target/\n", "a.py"),
            "re-included": ("keep_modules", "*_modules/\n!keep_modules/\n", "a.py"),
            "a source file, not a directory": ("src/made.py", "made.py/\n", None),
        }
        for how, (link, ignore, inside) in cases.items():
            with self.subTest(how), tempfile.TemporaryDirectory() as tmp:
                outside = Path(tmp, "elsewhere")
                if inside:
                    outside.mkdir()
                (outside / inside if inside else outside).write_text("v = 1\n", encoding="utf-8")
                r = self.shipped_ast(tmp, {"src/a.py": "v = 1\n", "sub/b.py": "v = 1\n"}, {}, ignore=ignore)
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                d = Path(tmp, "repo")
                (d / link).symlink_to(outside)
                r = run(["bash", "-c", cmd], d, env)
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertIn(f"./{link}: a link to code the scan does not read", r.stderr)

    def test_ast_command_refuses_a_link_where_tracked_code_was(self) -> None:
        need_uv(self)
        cmd = self.commands()["ast"].replace("{bin}", "")
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        with tempfile.TemporaryDirectory() as tmp:
            r = self.shipped_ast(tmp, {"made/a.py": "v = 1\n"}, {}, ignore="made/\n")
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            d = Path(tmp, "repo")
            (d / "made").rename(Path(tmp, "elsewhere"))
            (d / "made").symlink_to(Path(tmp, "elsewhere"))
            r = run(["bash", "-c", cmd], d, env)
            self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn("./made: a link to code the scan does not read", r.stderr)

    def test_ast_command_refuses_a_link_into_any_git_directory(self) -> None:
        need_uv(self)
        links = {"a file": ("linked.py", "sub/.git/hooks/a.py"), "a directory": ("linked", "sub/.git/hooks")}
        for how, (link, target) in links.items():
            with self.subTest(how), tempfile.TemporaryDirectory() as tmp:
                r = self.shipped_ast(tmp, {"+sub/.git/hooks/a.py": "v = 1\n"}, {link: target})
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertIn(f"./{link}: a link to code the scan does not read", r.stderr)

    def test_ast_command_leaves_alone_a_virtual_environment_that_is_a_link(self) -> None:
        need_uv(self)
        cmd = self.commands()["ast"].replace("{bin}", "")
        env = {"PATH": f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"}
        for where in (".venv", "sub/.venv"):
            with self.subTest(where), tempfile.TemporaryDirectory() as tmp:
                outside = Path(tmp, "environment")
                outside.mkdir()
                (outside / "a.py").write_text("v = 1  # ast-grep-" + "ignore\n", encoding="utf-8")
                r = self.shipped_ast(tmp, {"src/a.py": "v = 1\n"}, {})
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                d = Path(tmp, "repo")
                (d / where).parent.mkdir(exist_ok=True)
                (d / where).symlink_to(outside)
                r = run(["bash", "-c", cmd], d, env)
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                # Code outside the environment may still not link into it.
                (d / "linked.py").symlink_to(f"{where}/a.py")
                r = run(["bash", "-c", cmd], d, env)
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertIn("./linked.py: a link to code the scan does not read", r.stderr)
        # A committed link is part of the change, so it is checked like any other.
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "environment").mkdir()
            r = self.shipped_ast(tmp, {}, {".venv": "../environment"})
            self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn("./.venv: a link to code the scan does not read", r.stderr)

    def test_ast_command_reads_an_ignored_path_holding_a_newline(self) -> None:
        need_uv(self)
        line = "v = 1 if True else (2 if True else 3)\n"
        with tempfile.TemporaryDirectory() as tmp:
            files = {"n\x01l/a.py": line, "+n\nl/made.py": line}
            r = self.shipped_ast(tmp, files, {}, ignore="n*/\n")
            self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
            for path in ("n\x01l/a.py", "n\nl/made.py"):
                self.assertIn(path, r.stdout)

    def test_ratchet_command_passes_at_the_baseline_and_fails_above_it(self) -> None:
        need_uv(self)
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
            # The README's steps: format the copied script, then create the baseline once.
            fmt = run([FIX.venv_bin("ruff"), "format", "scripts/ratchet.py"], FIX.root)
            self.assertEqual(fmt.returncode, 0, fmt.stderr)
            self.assertEqual(self.shell("format-check", "uv").returncode, 0)
            report = self.commands()["ratchet"].split("&& ")[1].split(" >")[0]
            init = "python3 scripts/ratchet.py --format ruff --baseline ratchet-baseline.json"
            report = report.replace("{run}", "uv run --frozen")
            line = f"{report} > r.json && {init} --update --init < r.json"
            made = run(["bash", "-c", line], FIX.root)
            (FIX.root / "r.json").unlink()
            self.assertEqual(made.returncode, 0, made.stdout + made.stderr)
            self.assertEqual(json.loads(base.read_text()), {"C901": 1, "PLR0911": 1})
            base.write_text("{}\n", encoding="utf-8")
            r = self.shell("ratchet", "uv")
            self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
            self.assertIn("C901", r.stderr)
            base.write_text('{"C901": 1, "PLR0911": 1}\n', encoding="utf-8")
            r = self.shell("ratchet", "uv")
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        finally:
            complex_src.unlink()
            (FIX.root / "scripts" / "ratchet.py").unlink()
            base.unlink(missing_ok=True)
            (FIX.root / "ruff.toml").unlink()
            (FIX.root / "ruff-ratchet.toml").unlink()

    def test_mutation_command_points_at_the_script(self) -> None:
        self.assertIn("mutmut-diff.py", self.commands()["mutation"])

    def test_mutation_command_runs_in_both_runner_forms(self) -> None:
        """A script is run as `python script`, not `python -m python script`. --help proves
        the command line runs; a real mutation run needs a git history (tested above)."""
        need_uv(self)
        cmd = self.commands()["mutation"]
        self.assertNotIn("python -m python", cmd)
        venv_path = f"{FIX.root / '.venv' / 'bin'}{os.pathsep}{os.environ['PATH']}"
        for runner, env in (
            ("uv run --frozen python", {}),
            ("python", {"PATH": venv_path}),
        ):
            with self.subTest(runner=runner):
                argv = cmd.replace("{script}", runner).replace("--base origin/main --run", "--help")
                self.assertNotIn("python -m", argv)
                r = run(argv.split(), FIX.root, env)
                self.assertEqual(r.returncode, 0, f"{argv}\n{r.stdout}{r.stderr}")
                self.assertIn("usage:", r.stdout)

    def test_fetch_note_covers_shallow_clones(self) -> None:
        text = (STD / "commands.md").read_text(encoding="utf-8")
        self.assertIn("full depth", text)
        self.assertIn("unshallow", text)


class NoUvPath(unittest.TestCase):
    """What happens when uv is not on PATH: nothing is skipped, the pure tests still pass
    and the fixture tests fail with the reason (not a silent green run)."""

    def setUp(self) -> None:
        global FIX
        self._saved = FIX

    def tearDown(self) -> None:
        global FIX
        FIX = self._saved

    def _run_cases(self, *cases: type[unittest.TestCase]) -> unittest.TestResult:
        suite = unittest.TestSuite(
            unittest.defaultTestLoader.loadTestsFromTestCase(c) for c in cases
        )
        return unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(suite)

    def test_without_uv_nothing_is_built_and_nothing_is_skipped(self) -> None:
        global FIX
        FIX = None
        with mock.patch.object(shutil, "which", return_value=None):
            self.assertIsNone(ensure_fixture())  # returns; a SkipTest here was the silent green run
        self.assertIsNone(FIX)

    def test_fixture_tests_fail_loudly_without_uv(self) -> None:
        global FIX
        FIX = None
        with mock.patch.object(shutil, "which", return_value=None):  # uv is not on PATH
            result = self._run_cases(RuffTests, MutmutDiffCli)
        self.assertEqual(result.skipped, [])
        self.assertFalse(result.wasSuccessful())
        ran = result.testsRun
        self.assertEqual(len(result.failures) + len(result.errors), ran)
        self.assertTrue(all(NO_UV in text for _, text in result.failures), result.failures[:1])

    def test_pure_unit_tests_pass_without_uv(self) -> None:
        global FIX
        FIX = None
        with mock.patch.object(shutil, "which", return_value=None):  # uv is not on PATH
            result = self._run_cases(MutmutDiffUnit, FilesExist)
        self.assertEqual(result.skipped, [])
        self.assertEqual(result.errors, [])
        self.assertEqual(result.failures, [])
        self.assertGreater(result.testsRun, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
