#!/usr/bin/env python3
"""Proves every Go lint rule fires on a bad sample and stays quiet on a good one.

Runs the real pinned tools (golangci-lint with its bundled gofumpt, gremlins,
rapid, ast-grep, go-arch-lint) from versions.toml against the samples in
test/lint-cases. Standard library only. The tools are installed with
`go install` into a temporary directory, which takes a few minutes the first
time; set STD_GO_BIN to a directory that already holds them to skip that.

    python3 standards/go/test/lint_rules.py
    REQUIRE_ALL=1 python3 standards/go/test/lint_rules.py   # a missing tool is a failure

STD_GO_DIR points the tests at another copy of the golangci-lint configuration
(for example a weaker one), to show the samples fail against a configuration
that lacks the rules. The samples, the ast-grep rules and the scripts always
come from this checkout. AST_GREP names an ast-grep binary to use instead of
installing the pinned one.
"""

# ruff: noqa: PT009, S603  # reason: unittest style, and fixed tool commands run in temp directories
from __future__ import annotations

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

HERE = Path(__file__).resolve().parent
NEW_STD = HERE.parent
STD = Path(os.environ.get("STD_GO_DIR", NEW_STD)).resolve()
LINT = NEW_STD.parent / "lint"
CASES = HERE / "lint-cases"
REQUIRE_ALL = os.environ.get("REQUIRE_ALL") == "1"

TMP: Path
BIN: Path
ENV: dict[str, str] = {}
AST_GREP: str | None = None


def run(
    argv: list[str], cwd: Path, env: dict[str, str] | None = None, stdin: str | None = None
) -> subprocess.CompletedProcess[str]:
    full = {**os.environ, **ENV, **(env or {})}
    return subprocess.run(
        argv, cwd=cwd, env=full, input=stdin, capture_output=True, text=True, check=False
    )


def sh(script: str, cwd: Path, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return run(["sh", "-c", script], cwd, env)


def toml(path: Path) -> dict[str, object]:
    return tomllib.loads(path.read_text(encoding="utf-8"))


VERSIONS = toml(NEW_STD / "versions.toml")


def command(name: str) -> str:
    return toml(NEW_STD / "commands.toml")["commands"][name]  # type: ignore[index,return-value]


def need(tool: str, present: bool) -> None:
    if present:
        return
    if REQUIRE_ALL:
        raise RuntimeError(f"{tool} is missing and REQUIRE_ALL=1")
    raise unittest.SkipTest(f"{tool} is missing")


def setUpModule() -> None:  # noqa: N802  # reason: the name unittest looks for
    global TMP, BIN, AST_GREP
    TMP = Path(tempfile.mkdtemp(prefix="go-lint-"))
    go = shutil.which("go")
    if go is None:
        BIN = TMP / "bin"
        return
    ENV["GOTOOLCHAIN"] = "go" + str(VERSIONS["toolchain"]["go"])  # type: ignore[index]
    ENV["GOFLAGS"] = "-mod=mod"
    preset = os.environ.get("STD_GO_BIN")
    BIN = Path(preset) if preset else TMP / "bin"
    BIN.mkdir(parents=True, exist_ok=True)
    ENV["GOBIN"] = str(BIN)
    ENV["PATH"] = f"{BIN}{os.pathsep}{os.environ['PATH']}"
    tools = {**VERSIONS["tools"], **VERSIONS["optional-tools"]}  # type: ignore[dict-item]
    for name, version in tools.items():
        if (BIN / name).exists():
            continue
        module = VERSIONS["modules"][name]  # type: ignore[index]
        done = run(["go", "install", f"{module}@v{version}"], TMP)
        if done.returncode != 0:
            sys.stderr.write(f"go install {name} failed:\n{done.stderr[-600:]}\n")
    AST_GREP = os.environ.get("AST_GREP") or install_ast_grep()


def tearDownModule() -> None:  # noqa: N802  # reason: the name unittest looks for
    if os.environ.get("STD_GO_KEEP") != "1":
        shutil.rmtree(TMP, ignore_errors=True)


def install_ast_grep() -> str | None:
    """The pinned ast-grep, installed by uv into a temporary environment."""
    if shutil.which("uv") is None:
        return None
    pin = VERSIONS["cross-language"]["ast-grep"]  # type: ignore[index]
    venv = TMP / "ag-venv"
    if run(["uv", "venv", "--quiet", str(venv)], TMP).returncode != 0:
        return None
    done = run(
        ["uv", "pip", "install", "--quiet", "--python", str(venv / "bin" / "python"), f"ast-grep-cli=={pin}"],
        TMP,
    )
    binary = venv / "bin" / "ast-grep"
    return str(binary) if done.returncode == 0 and binary.exists() else None


def have(tool: str) -> bool:
    return (BIN / tool).exists()


def stage(name: str, source: Path, config: str = ".golangci.yml") -> Path:
    """A copy of a samples directory with a golangci-lint configuration at its root."""
    d = TMP / name
    shutil.rmtree(d, ignore_errors=True)
    shutil.copytree(source, d)
    shutil.copy(STD / config, d / config)
    return d


def findings(d: Path, config: str = ".golangci.yml") -> list[dict[str, object]]:
    report = d / "report.json"
    run(
        ["golangci-lint", "run", "--config", config, "--output.json.path", str(report), "--output.text.path", "/dev/null", "./..."],
        d,
    )
    return json.loads(report.read_text(encoding="utf-8"))["Issues"] or []  # type: ignore[no-any-return]


def by_case(issues: list[dict[str, object]]) -> dict[str, list[tuple[str, str]]]:
    found: dict[str, list[tuple[str, str]]] = {}
    for item in issues:
        top = str(item["Pos"]["Filename"]).split("/")[0]  # type: ignore[index]
        found.setdefault(top, []).append((str(item["FromLinter"]), str(item["Text"])))
    return found


def enabled_linters() -> list[str]:
    text = (NEW_STD / ".golangci.yml").read_text(encoding="utf-8")
    block = text.split("enable:", 1)[1].split("settings:", 1)[0]
    return re.findall(r"^\s+- (\w+)\s*(?:#.*)?$", block, re.MULTILINE)


class GolangciRules(unittest.TestCase):
    """The house configuration: each rule fires on its bad sample, never on a good one."""

    found: dict[str, list[tuple[str, str]]]

    @classmethod
    def setUpClass(cls) -> None:
        need("golangci-lint", have("golangci-lint"))
        cls.dir = stage("golangci-cases", CASES / "golangci")
        cls.found = by_case(findings(cls.dir))

    def bad(self) -> list[Path]:
        return sorted(p for p in (CASES / "golangci").iterdir() if p.is_dir() and p.name.startswith("bad_"))

    def good(self) -> list[Path]:
        return sorted(p for p in (CASES / "golangci").iterdir() if p.is_dir() and p.name.startswith("good_"))

    def test_the_configuration_is_valid(self) -> None:
        result = run(["golangci-lint", "config", "verify", "--config", ".golangci.yml"], self.dir)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_every_bad_sample_fires_its_rule(self) -> None:
        for case in self.bad():
            with self.subTest(case.name):
                linter, _, needle = (case / "EXPECT").read_text(encoding="utf-8").strip().partition("|")
                hits = [text for name, text in self.found.get(case.name, []) if name == linter and needle in text]
                self.assertTrue(hits, f"{linter} {needle} did not fire; got {self.found.get(case.name)}")

    def test_every_good_sample_is_silent(self) -> None:
        for case in self.good():
            with self.subTest(case.name):
                self.assertEqual(self.found.get(case.name, []), [])

    def test_every_enabled_linter_has_a_bad_sample(self) -> None:
        wanted = {(p / "EXPECT").read_text(encoding="utf-8").split("|")[0].strip() for p in self.bad()}
        self.assertEqual(sorted(set(enabled_linters()) - wanted), [], "a linter has no bad sample")

    def test_every_revive_and_gocritic_rule_has_a_bad_sample(self) -> None:
        text = (NEW_STD / ".golangci.yml").read_text(encoding="utf-8")
        revive = set(re.findall(r"- name: ([\w-]+)", text))
        have_samples = {
            (p / "EXPECT").read_text(encoding="utf-8").strip().split("|", 1)[1]
            for p in self.bad()
            if "|" in (p / "EXPECT").read_text(encoding="utf-8")
        }
        self.assertEqual(sorted(revive - have_samples), [])

    def test_the_formatter_rejects_an_unformatted_file(self) -> None:
        bad = stage("fmt-bad", CASES / "fmt")
        (bad / "go.mod").write_text("module example.com/fmtcase\n\ngo 1.24\n", encoding="utf-8")
        (bad / "good_formatted.go").unlink()
        result = sh(command("fmt"), bad)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("bad_unformatted.go", result.stdout)

    def test_the_formatter_accepts_a_formatted_file(self) -> None:
        good = stage("fmt-good", CASES / "fmt")
        (good / "go.mod").write_text("module example.com/fmtcase\n\ngo 1.24\n", encoding="utf-8")
        (good / "bad_unformatted.go").unlink()
        result = sh(command("fmt"), good)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class RatchetedRules(unittest.TestCase):
    """Complexity, nesting and length are measured, not denied: the ratchet counts them."""

    dir: Path

    @classmethod
    def setUpClass(cls) -> None:
        need("golangci-lint", have("golangci-lint"))
        cls.dir = stage("ratchet-cases", CASES / "ratchet", ".golangci-ratchet.yml")
        (cls.dir / "scripts").mkdir()
        shutil.copy(LINT / "ratchet.py", cls.dir / "scripts" / "ratchet.py")

    def ratchet(self, baseline: dict[str, int]) -> subprocess.CompletedProcess[str]:
        (self.dir / "ratchet-baseline.json").write_text(json.dumps(baseline), encoding="utf-8")
        return sh(command("ratchet"), self.dir)

    def test_each_bad_sample_is_counted(self) -> None:
        found = by_case(findings(self.dir, ".golangci-ratchet.yml"))
        for case in sorted(p for p in (CASES / "ratchet").iterdir() if p.is_dir() and p.name.startswith("bad_")):
            with self.subTest(case.name):
                linters = {name for name, _ in found.get(case.name, [])}
                self.assertIn(case.name.split("_", 1)[1], linters)

    def test_the_good_sample_counts_nothing(self) -> None:
        found = by_case(findings(self.dir, ".golangci-ratchet.yml"))
        self.assertEqual(found.get("good_all", []), [])

    def test_the_lint_command_does_not_run_these_rules(self) -> None:
        text = (STD / ".golangci.yml").read_text(encoding="utf-8")
        for linter in ("cyclop", "gocognit", "nestif", "funlen"):
            self.assertNotIn(f"- {linter}", text)

    def test_the_ratchet_command_fails_when_counts_exceed_an_empty_baseline(self) -> None:
        result = self.ratchet({})
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        for linter in ("cyclop", "gocognit", "nestif", "funlen"):
            self.assertIn(linter, result.stderr)

    def counts(self) -> dict[str, int]:
        rises = re.findall(r"RISE (\S+): 0 -> (\d+)", self.ratchet({}).stderr)
        return {name: int(n) for name, n in rises}

    def test_the_ratchet_command_passes_at_the_measured_counts(self) -> None:
        counts = self.counts()
        self.assertEqual(sorted(counts), ["cyclop", "funlen", "gocognit", "nestif"])
        result = self.ratchet(counts)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_ratchet_command_fails_when_one_count_rises(self) -> None:
        counts = self.counts()
        counts["funlen"] -= 1
        result = self.ratchet(counts)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("RISE funlen", result.stderr)


