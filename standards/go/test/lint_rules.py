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
from typing import ClassVar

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
            if REQUIRE_ALL:
                raise RuntimeError(f"go install {name} failed:\n{done.stderr[-600:]}")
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
    done = run(
        ["golangci-lint", "run", "--config", config, "--output.json.path", str(report), "--output.text.path", "/dev/null", "./..."],
        d,
    )
    # 0 means clean, 1 means issues were reported; anything else (or no report) is a broken run.
    if done.returncode not in (0, 1) or not report.exists():
        raise RuntimeError(f"golangci-lint produced no report (exit {done.returncode}):\n{done.stderr[-600:]}")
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
        found = sorted(p for p in (CASES / "golangci").iterdir() if p.is_dir() and p.name.startswith("bad_"))
        self.assertTrue(found, f"no bad_ golangci samples in {CASES / 'golangci'}")
        return found

    def good(self) -> list[Path]:
        found = sorted(p for p in (CASES / "golangci").iterdir() if p.is_dir() and p.name.startswith("good_"))
        self.assertTrue(found, f"no good_ golangci samples in {CASES / 'golangci'}")
        return found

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
        enabled = set(enabled_linters())
        self.assertTrue(enabled, "no enabled linters parsed from .golangci.yml")
        self.assertEqual(sorted(enabled - wanted), [], "a linter has no bad sample")

    def test_every_revive_and_gocritic_rule_has_a_bad_sample(self) -> None:
        text = (NEW_STD / ".golangci.yml").read_text(encoding="utf-8")
        revive = set(re.findall(r"- name: ([\w-]+)", text))
        have_samples = {
            (p / "EXPECT").read_text(encoding="utf-8").strip().split("|", 1)[1]
            for p in self.bad()
            if "|" in (p / "EXPECT").read_text(encoding="utf-8")
        }
        gocritic = set()
        block = re.search(r"enabled-checks:\n((?:\s+- \w+\n)+)", text)
        self.assertIsNotNone(block, "no gocritic enabled-checks parsed from .golangci.yml")
        if block:
            gocritic = set(re.findall(r"- (\w+)", block.group(1)))
        self.assertTrue(gocritic, "no gocritic checks parsed")
        self.assertEqual(sorted((revive | gocritic) - have_samples), [])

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
        cases = sorted(p for p in (CASES / "ratchet").iterdir() if p.is_dir() and p.name.startswith("bad_"))
        self.assertTrue(cases, f"no bad_ ratchet samples in {CASES / 'ratchet'}")
        for case in cases:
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

    def test_a_broken_config_fails_the_command_and_says_why(self) -> None:
        d = stage("ratchet-broken", CASES / "ratchet", ".golangci-ratchet.yml")
        (d / "scripts").mkdir()
        shutil.copy(LINT / "ratchet.py", d / "scripts" / "ratchet.py")
        (d / "ratchet-baseline.json").write_text("{}", encoding="utf-8")
        (d / ".golangci-ratchet.yml").write_text("version: [\n", encoding="utf-8")
        result = sh(command("ratchet"), d)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(result.stderr.strip(), "a broken config must print its reason on stderr, not nothing")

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


def scan(sample_dir: Path) -> list[dict[str, object]]:
    """ast-grep's findings over sample_dir with the Go rules."""
    assert AST_GREP is not None
    d = TMP / f"ast-{sample_dir.name}"
    shutil.rmtree(d, ignore_errors=True)
    shutil.copytree(LINT / "ast-grep" / "go", d / "cfg")
    shutil.copytree(sample_dir, d / "src")
    result = run([AST_GREP, "scan", "--config", str(d / "cfg" / "sgconfig.yml"), "--json=compact", "src"], d)
    return json.loads(result.stdout or "[]")  # type: ignore[no-any-return]


class AstGrepRules(unittest.TestCase):
    """Comment and test-hygiene rules the linters cannot express."""

    findings: dict[str, set[str]]

    @classmethod
    def setUpClass(cls) -> None:
        need("ast-grep (uv or AST_GREP)", AST_GREP is not None)
        cls.findings = {}
        for item in scan(CASES / "ast-grep"):
            cls.findings.setdefault(Path(str(item["file"])).name, set()).add(str(item["ruleId"]))

    @staticmethod
    def rule_of(path: Path) -> str:
        return re.sub(r"_test$", "", path.stem.split("_", 1)[1]).split("--", 1)[0]

    def samples(self, prefix: str) -> list[Path]:
        found = sorted(p for p in (CASES / "ast-grep").glob("*.go") if p.name.startswith(prefix))
        self.assertTrue(found, f"no {prefix}* ast-grep samples in {CASES / 'ast-grep'}")
        return found

    def test_every_rule_has_a_bad_and_a_good_sample(self) -> None:
        ids = {p.stem for p in (LINT / "ast-grep" / "go" / "rules").glob("*.yml")}
        self.assertEqual(ids - {self.rule_of(p) for p in self.samples("bad_")}, set())
        self.assertEqual(ids - {self.rule_of(p) for p in self.samples("good_")}, set())

    def test_every_bad_sample_fires_its_rule(self) -> None:
        for path in self.samples("bad_"):
            with self.subTest(path.name):
                self.assertIn(self.rule_of(path), self.findings.get(path.name, set()))

    def test_every_good_sample_is_silent(self) -> None:
        for path in self.samples("good_"):
            with self.subTest(path.name):
                self.assertEqual(self.findings.get(path.name, set()), set())

    def test_comment_rules_match_the_other_languages(self) -> None:
        def regex(language: str, rule: str) -> str | None:
            file = LINT / "ast-grep" / language / "rules" / f"{rule}.yml"
            if not file.exists():
                return None
            match = re.search(r"^\s*regex: (.+)$", file.read_text(encoding="utf-8"), re.MULTILINE)
            return match.group(1) if match else None

        others = sorted(p.name for p in (LINT / "ast-grep").iterdir() if p.is_dir() and p.name != "go")
        if not others:
            self.skipTest("no other language has ast-grep rules yet, so the comment regexes have nothing to match")
        compared = 0
        for rule in ("comment-ticket-id", "comment-banner"):
            ours = regex("go", rule)
            self.assertIsNotNone(ours, rule)
            for other in others:
                theirs = regex(other, rule)
                self.assertIsNotNone(theirs, f"{other} has no {rule} rule to match the Go one")
                self.assertEqual(ours, theirs, f"{rule} differs from {other}")
                compared += 1
        self.assertEqual(compared, 2 * len(others), "the comparison must run for every rule and language")


class AstCommand(unittest.TestCase):
    """The shipped ast command runs the rules, from this repo's layout and from an adopting repo's."""

    bin: Path

    @classmethod
    def setUpClass(cls) -> None:
        need("ast-grep (uv or AST_GREP)", AST_GREP is not None)
        cls.bin = TMP / "ast-bin"
        cls.bin.mkdir(parents=True, exist_ok=True)
        link = cls.bin / "ast-grep"
        link.unlink(missing_ok=True)
        link.symlink_to(Path(str(AST_GREP)))

    def staged(self, name: str, layout: str, files: list[Path]) -> Path:
        """A repo root with the Go rules at layout (the sync's .ast-grep/go, or this repo's path) and the files in src."""
        d = TMP / name
        shutil.rmtree(d, ignore_errors=True)
        shutil.copytree(LINT / "ast-grep" / "go", d / layout)
        (d / "src").mkdir()
        for path in files:
            shutil.copy(path, d / "src" / path.name)
        return d

    def ast(self, d: Path) -> subprocess.CompletedProcess[str]:
        path = f"{self.bin}{os.pathsep}{os.environ['PATH']}"
        return run(["sh", "-c", command("ast")], d, {"PATH": path})

    def check(self, layout: str) -> None:
        good = sorted((CASES / "ast-grep").glob("good_*.go"))
        bad = CASES / "ast-grep" / "bad_test-sleep_test.go"
        self.assertTrue(good, "no good samples to scan")
        clean = self.ast(self.staged(f"ast-good-{layout.replace('/', '-').strip('.')}", layout, good))
        self.assertEqual(clean.returncode, 0, clean.stdout + clean.stderr)
        dirty = self.ast(self.staged(f"ast-bad-{layout.replace('/', '-').strip('.')}", layout, [bad]))
        self.assertNotEqual(dirty.returncode, 0, dirty.stdout + dirty.stderr)
        self.assertIn("test-sleep", dirty.stdout + dirty.stderr)

    def test_the_command_finds_the_rules_in_this_repos_layout(self) -> None:
        self.check("standards/lint/ast-grep/go")

    def test_the_command_finds_the_rules_in_an_adopting_repos_layout(self) -> None:
        self.check(".ast-grep/go")

    # Every spelling the pinned ast-grep honours: the marker is the first
    # alphabetic text of any comment. Each one silences the sleep rule on the sample.
    HEAD = 'package a\n\nimport (\n\t"testing"\n\t"time"\n)\n\nfunc TestA(t *testing.T) {\n'
    SLEEP = "\ttime.Sleep(time.Second)"
    TAIL = "\n\tt.Fatal(1)\n}\n"
    SUPPRESSIONS: ClassVar[dict[str, str]] = {
        "bare, line above": "{head}\t// ast-grep-ignore\n{sleep}{tail}",
        "whole file": "// ast-grep-ignore\n\n{head}{sleep}{tail}",
        "with a rule id": "{head}\t// ast-grep-ignore: test-sleep\n{sleep}{tail}",
        "with a reason": "{head}\t// ast-grep-ignore: test-sleep // reason: slow\n{sleep}{tail}",
        "id without a colon": "{head}\t// ast-grep-ignore test-sleep\n{sleep}{tail}",
        "no space": "{head}\t//ast-grep-ignore\n{sleep}{tail}",
        "tabs and spaces": "{head}\t//\t   ast-grep-ignore   :   test-sleep\n{sleep}{tail}",
        "punctuation and digits first": "{head}\t// -- 1) _ ast-grep-ignore\n{sleep}{tail}",
        "trailing": "{head}{sleep} // ast-grep-ignore{tail}",
        "block": "{head}\t/* ast-grep-ignore */\n{sleep}{tail}",
        "block, trailing": "{head}{sleep} /* ast-grep-ignore: test-sleep */{tail}",
        "block over lines": "{head}\t/*\n\t ast-grep-ignore */ time.Sleep(time.Second){tail}",
        "block over lines, whole file": "/*\n * ast-grep-ignore\n */\n\n{head}{sleep}{tail}",
        "CRLF, whole file": "// ast-grep-ignore\r\n\r\n{head}{sleep}{tail}",
    }

    def suppressed(self, spelling: str) -> str:
        text = self.SUPPRESSIONS[spelling]
        return text.replace("{head}", self.HEAD).replace("{sleep}", self.SLEEP).replace("{tail}", self.TAIL)

    def plant(self, name: str, path: str, text: str) -> Path:
        d = self.staged(name, ".ast-grep/go", [])
        (d / path).parent.mkdir(parents=True, exist_ok=True)
        (d / path).write_bytes(text.encode())
        return d

    def refused(self, d: Path, where: str) -> None:
        result = self.ast(d)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn(where, result.stdout)
        self.assertIn("ast-grep-ignore is banned", result.stderr)

    def test_every_suppression_spelling_silences_ast_grep(self) -> None:
        # The premise of the refusals below: without it they could pass for another reason.
        assert AST_GREP is not None
        plain = self.HEAD + self.SLEEP + self.TAIL
        for number, spelling in enumerate(["none", *self.SUPPRESSIONS]):
            with self.subTest(spelling):
                text = plain if spelling == "none" else self.suppressed(spelling)
                d = self.plant(f"premise-{number}", "src/a_test.go", text)
                argv = [str(AST_GREP), "scan", "--config", ".ast-grep/go/sgconfig.yml", "--filter", "^test-sleep$", "--json=compact", "src"]
                found = json.loads(run(argv, d).stdout)
                self.assertEqual(len(found), 1 if spelling == "none" else 0)

    def test_every_suppression_spelling_is_refused(self) -> None:
        for number, spelling in enumerate(self.SUPPRESSIONS):
            with self.subTest(spelling):
                d = self.plant(f"suppressed-{number}", "src/a_test.go", self.suppressed(spelling))
                self.refused(d, "src/a_test.go")

    def test_a_suppression_is_refused_wherever_the_file_is(self) -> None:
        # ast-grep skips hidden paths; the other names are ones a search might leave out.
        paths = ["a.go", ".hidden/a.go", "src/.a.go", "src/vendor/a.go", "src/testdata/a.go", "with space/a b.go"]
        for number, path in enumerate(paths):
            with self.subTest(path):
                self.refused(self.plant(f"placed-{number}", path, self.suppressed("whole file")), path)

    def test_a_suppression_behind_a_symlink_is_refused(self) -> None:
        d = self.plant("linked", "outside.inc", self.suppressed("whole file"))
        (d / "src" / "linked.go").symlink_to("../outside.inc")
        self.refused(d, "src/linked.go")

    def test_the_marker_outside_go_files_is_not_refused(self) -> None:
        d = self.plant("prose", "README.md", "ast-grep-ignore is for other files\n")
        (d / "src" / "a.go").write_text("// Package a ignores nothing.\npackage a\n", encoding="utf-8")
        result = self.ast(d)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def commit_all(self, d: Path) -> None:
        for argv in (["git", "init", "-q"], ["git", "add", "-A", "-f", "--", "."]):
            result = run(argv, d)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_finding_is_found_wherever_the_file_is(self) -> None:
        # The Go tool builds a file whatever an ignore file says about it.
        bad = (CASES / "ast-grep" / "bad_test-sleep_test.go").read_text(encoding="utf-8")
        hidden = {
            "hidden directory": (".hidden/a_test.go", "", ""),
            "hidden file": ("src/.a_test.go", "", ""),
            ".ignore": ("src/a_test.go", ".ignore", "src/a_test.go"),
            "parent .ignore": ("src/a_test.go", "../.ignore", "a_test.go"),
            ".gitignore, committed all the same": ("src/a_test.go", ".gitignore", "src/a_test.go"),
            "info/exclude, committed all the same": ("src/a_test.go", ".git/info/exclude", "src/a_test.go"),
            "ignored directory, committed all the same": ("vendor/a_test.go", ".gitignore", "vendor/"),
        }
        for number, (how, (path, ignore_file, line)) in enumerate(hidden.items()):
            with self.subTest(how):
                d = self.plant(f"found-{number}/repo", path, bad)
                self.commit_all(d)
                if ignore_file:
                    (d / ignore_file).parent.mkdir(parents=True, exist_ok=True)
                    (d / ignore_file).write_text(f"{line}\n", encoding="utf-8")
                result = self.ast(d)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(path, result.stdout)

    def test_a_link_to_code_the_scan_does_not_read_is_refused(self) -> None:
        plain = self.HEAD + self.SLEEP + self.TAIL
        cases = {
            "a file of another kind": ("src/l_test.go", "../outside.inc", "outside.inc"),
            "a file outside the repository": ("src/l_test.go", "../../ext/a_test.go", "../ext/a_test.go"),
            "a directory outside the repository": ("linked", "../ext", "../ext/a_test.go"),
            "an ignored directory": ("linked", "made", "made/a_test.go"),
        }
        for number, (how, (link, target, code)) in enumerate(cases.items()):
            # A suppressed file may be refused by the marker search first.
            texts = {"plain": (plain, f"./{link}: a link to code the scan does not read"),
                     "suppressed": (self.suppressed("whole file"), "")}
            for kind, (text, message) in texts.items():
                with self.subTest(how, text=kind):
                    d = self.plant(f"link-{number}-{kind}/repo", code, text)
                    (d / ".gitignore").write_text("/made/\n", encoding="utf-8")
                    (d / link).symlink_to(target)
                    run(["git", "init", "-q"], d)
                    run(["git", "add", "-A"], d)
                    result = self.ast(d)
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertIn(message, result.stderr)

    def test_a_link_of_another_kind_without_a_suppression_is_refused(self) -> None:
        bad = (CASES / "ast-grep" / "bad_test-sleep_test.go").read_text(encoding="utf-8")
        d = self.plant("found-linked", "outside.inc", bad)
        (d / "src" / "linked_test.go").symlink_to("../outside.inc")
        result = self.ast(d)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("./src/linked_test.go: a link to code the scan does not read", result.stderr)

    def test_only_an_untracked_link_ignored_as_a_directory_is_left_alone(self) -> None:
        clean = "// Package a is clean.\npackage a\n"
        for number, (link, ignore) in enumerate((("vendor", "/vendor/\n"), ("src/node_modules", "node_modules/\n"))):
            with self.subTest(link):
                d = self.plant(f"dirlink-{number}/repo", "src/a.go", clean)
                (d.parent / "elsewhere").mkdir()
                (d / ".gitignore").write_text(ignore, encoding="utf-8")
                self.commit_all(d)
                (d / link).symlink_to(d.parent / "elsewhere")
                result = self.ast(d)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                (d / "linked").symlink_to(d.parent / "elsewhere")
                result = self.ast(d)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("./linked: a link to code the scan does not read", result.stderr)
                (d / "linked").unlink()
                run(["git", "add", "-f", "--", link], d)
                result = self.ast(d)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(f"./{link}: a link to code the scan does not read", result.stderr)

    def test_a_link_to_code_the_scan_reads_passes(self) -> None:
        d = self.plant("inside", "real/a.go", "// Package a is clean.\npackage a\n")
        (d / "linked").symlink_to("real")
        (d / "src" / "a.go").symlink_to("../real/a.go")
        (d / "loop").symlink_to(".")
        (d / "dangling").symlink_to("nowhere")
        self.commit_all(d)
        result = self.ast(d)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_output_that_git_ignores_and_does_not_track_is_not_read(self) -> None:
        bad = (CASES / "ast-grep" / "bad_test-sleep_test.go").read_text(encoding="utf-8")
        d = self.plant("output", "src/a.go", "// Package a is clean.\npackage a\n")
        odd = ["\u00e9", "[cache]", "sp ", "a*b", "q?", "{x,y}", "back\\slash", 'qu"ote', "!bang"]
        patterns = ["/vendor/", "node_modules/"]
        patterns += ["/" + re.sub(r"([\[\]*?{}\\ !])", r"\\\1", name) + "/" for name in odd]
        (d / ".gitignore").write_text("\n".join(patterns) + "\n", encoding="utf-8")
        self.commit_all(d)
        for directory in ("vendor/x", "node_modules/x", *odd):
            (d / directory).mkdir(parents=True)
            (d / directory / "a_test.go").write_text(bad, encoding="utf-8")
        result = self.ast(d)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        # The control: the same finding in a tracked file is reported.
        (d / "src" / "a_test.go").write_text(bad, encoding="utf-8")
        self.assertEqual(self.ast(d).returncode, 1)

    def test_an_ignored_path_holding_a_newline_hides_nothing(self) -> None:
        bad = (CASES / "ast-grep" / "bad_test-sleep_test.go").read_text(encoding="utf-8")
        d = self.plant("newline", "n\x01l/a_test.go", bad)
        (d / ".gitignore").write_text("n*/\n", encoding="utf-8")
        self.commit_all(d)
        (d / "n\nl").mkdir()
        (d / "n\nl" / "made_test.go").write_text(bad, encoding="utf-8")
        result = self.ast(d)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        for path in ("n\x01l/a_test.go", "n\nl/made_test.go"):
            self.assertIn(path, result.stdout)

    def test_a_link_into_any_git_directory_is_refused(self) -> None:
        plain = self.HEAD + self.SLEEP + self.TAIL
        links = {"a file": ("src/l_test.go", "../sub/.git/hooks/a_test.go"), "a directory": ("linked", "sub/.git/hooks")}
        for number, (how, (link, target)) in enumerate(links.items()):
            with self.subTest(how):
                d = self.plant(f"gitdir-{number}/repo", "sub/.git/hooks/a_test.go", plain)
                (d / link).symlink_to(target)
                run(["git", "init", "-q"], d)
                run(["git", "add", "-A"], d)
                result = self.ast(d)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(f"./{link}: a link to code the scan does not read", result.stderr)


FIXTURE_MOD = 'module example.com/fixture\n\ngo 1.24\n\nrequire pgregory.net/rapid v{rapid}\n'


def fixture(name: str) -> Path:
    """A module with one package, a table test, and the shipped rapid example."""
    d = TMP / name
    shutil.rmtree(d, ignore_errors=True)
    (d / "clamp").mkdir(parents=True)
    rapid = VERSIONS["dev-dependencies"]["pgregory.net/rapid"]  # type: ignore[index]
    (d / "go.mod").write_text(FIXTURE_MOD.format(rapid=rapid), encoding="utf-8")
    (d / "clamp" / "clamp.go").write_text(
        "// Package clamp is the fixture the standards tests run the Go tooling on.\n"
        "package clamp\n\n// Bounds is an inclusive range.\ntype Bounds struct{ Low, High int }\n\n"
        "// Clamp limits value to bounds.\nfunc Clamp(value int, bounds Bounds) int {\n"
        "\tif value < bounds.Low {\n\t\treturn bounds.Low\n\t}\n\tif value > bounds.High {\n\t\treturn bounds.High\n\t}\n\treturn value\n}\n",
        encoding="utf-8",
    )
    (d / "clamp" / "clamp_test.go").write_text(
        'package clamp_test\n\nimport (\n\t"testing"\n\n\t"example.com/fixture/clamp"\n)\n\n'
        "func TestClampEachSide(t *testing.T) {\n\tt.Parallel()\n\n"
        "\tbounds := clamp.Bounds{Low: 0, High: 10}\n"
        "\tcases := map[string]struct{ in, want int }{\n"
        '\t\t"below":  {in: -5, want: 0},\n\t\t"above":  {in: 50, want: 10},\n\t\t"inside": {in: 5, want: 5},\n\t\t"low edge": {in: 0, want: 0},\n\t\t"high edge": {in: 10, want: 10},\n\t}\n'
        "\tfor name, tc := range cases {\n\t\tt.Run(name, func(t *testing.T) {\n\t\t\tt.Parallel()\n\n"
        '\t\t\tif got := clamp.Clamp(tc.in, bounds); got != tc.want {\n\t\t\t\tt.Fatalf("Clamp(%d) = %d, want %d", tc.in, got, tc.want)\n\t\t\t}\n\t\t})\n\t}\n}\n',
        encoding="utf-8",
    )
    shutil.copy(NEW_STD / "rapid_example_test.go", d / "clamp" / "rapid_example_test.go")
    for config in (".golangci.yml", ".gremlins.yaml"):
        shutil.copy(STD / config if config == ".golangci.yml" else NEW_STD / config, d / config)
    fmt = run(["golangci-lint", "fmt", "--config", ".golangci.yml", "./..."], d)
    if fmt.returncode != 0:
        raise RuntimeError(f"golangci-lint fmt failed:\n{fmt.stderr[-600:]}")
    tidy = run(["go", "mod", "tidy"], d)
    if tidy.returncode != 0:
        raise RuntimeError(tidy.stderr)
    return d


class StandardsFixture(unittest.TestCase):
    """The shipped commands, example and configuration pass on a small module."""

    dir: Path

    @classmethod
    def setUpClass(cls) -> None:
        need("go and golangci-lint", shutil.which("go") is not None and have("golangci-lint"))
        cls.dir = fixture("fixture")

    def test_the_format_command_passes(self) -> None:
        result = sh(command("fmt"), self.dir)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_lint_command_passes_including_the_shipped_example(self) -> None:
        result = sh(command("lint"), self.dir)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_vet_command_passes(self) -> None:
        result = sh(command("vet"), self.dir)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_test_command_runs_the_property_test(self) -> None:
        result = sh(command("test").replace("./...", "-v ./..."), self.dir)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("TestClampIsIdempotent", result.stdout)

    def test_the_coverage_command_writes_a_profile(self) -> None:
        result = sh(command("coverage"), self.dir)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue((self.dir / "coverage.out").stat().st_size > 0)

    def test_the_lint_command_rejects_a_swallowed_error_in_the_module(self) -> None:
        d = fixture("fixture-bad")
        (d / "clamp" / "bad.go").write_text(
            'package clamp\n\nimport "os"\n\n// Drop swallows an error.\nfunc Drop(path string) {\n\t_ = os.Remove(path)\n}\n',
            encoding="utf-8",
        )
        result = sh(command("lint"), d)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("errcheck", result.stdout)

    def test_the_property_test_finds_a_real_bug(self) -> None:
        d = fixture("fixture-bug")
        source = d / "clamp" / "clamp.go"
        source.write_text(source.read_text(encoding="utf-8").replace("return bounds.High", "return value - 1"), encoding="utf-8")
        result = sh(command("test").replace("./...", "-run TestClampIsIdempotent ./..."), d)
        self.assertNotEqual(result.returncode, 0, "a clamp that is not idempotent must fail the property test")
        self.assertIn("not idempotent", result.stdout)


class Mutation(unittest.TestCase):
    """gremlins reads .gremlins.yaml and its gate fails a run that kills too little."""

    @classmethod
    def setUpClass(cls) -> None:
        need("gremlins", have("gremlins"))

    def test_the_mutation_command_runs_and_reports(self) -> None:
        d = fixture("mutation")
        result = sh(command("mutation"), d)
        self.assertIn("Test efficacy", result.stdout + result.stderr)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_efficacy_threshold_in_the_config_is_a_gate(self) -> None:
        d = fixture("mutation-gate")
        config = d / ".gremlins.yaml"
        config.write_text(config.read_text(encoding="utf-8").replace("efficacy: 0", "efficacy: 100"), encoding="utf-8")
        result = sh(command("mutation"), d)
        self.assertEqual(result.returncode, 10, result.stdout + result.stderr)

    def test_excluded_paths_are_not_mutated(self) -> None:
        d = fixture("mutation-exclude")
        (d / "clamp" / "mocks").mkdir()
        (d / "clamp" / "mocks" / "a.go").write_text("package mocks\n\n// A is a.\nfunc A() int { return 1 + 2 }\n", encoding="utf-8")
        result = sh(command("mutation").replace("unleash", "unleash --dry-run"), d)
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, 0, output)
        self.assertIn("clamp.go", output, "the dry run must name a mutated file, or the exclusion check proves nothing")
        self.assertNotIn("mocks", output)


class MutationDiff(unittest.TestCase):
    """The mutation-diff command tests only the lines the diff touches, so it is proven, not assumed."""

    @classmethod
    def setUpClass(cls) -> None:
        need("gremlins", have("gremlins"))
        need("git", shutil.which("git") is not None)

    def repo(self, name: str) -> Path:
        d = fixture(name)
        git = ["git", "-c", "user.name=standards", "-c", "user.email=standards@example.invalid"]
        for argv in (["git", "init", "-q"], [*git, "add", "-A"], [*git, "commit", "-q", "-m", "fixture"]):
            done = run(argv, d)
            self.assertEqual(done.returncode, 0, done.stderr)
        return d

    def diff(self, d: Path) -> subprocess.CompletedProcess[str]:
        return run(["sh", "-c", command("mutation-diff")], d, {"BASE_REF": "HEAD"})

    def test_with_no_changed_lines_no_mutant_runs(self) -> None:
        result = self.diff(self.repo("mutation-diff-none"))
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, 0, output)
        self.assertIn("No mutant was tested", output)

    def test_a_changed_line_is_tested(self) -> None:
        d = self.repo("mutation-diff-line")
        source = d / "clamp" / "clamp.go"
        source.write_text(source.read_text(encoding="utf-8").replace("value > bounds.High", "value >= bounds.High"), encoding="utf-8")
        result = self.diff(d)
        output = result.stdout + result.stderr
        self.assertNotIn("No mutant was tested", output, output)
        self.assertIn("Test efficacy", output)

    def test_a_file_never_added_is_tested(self) -> None:
        # The check script runs this step for an untracked-only change, which a plain diff against the base leaves out.
        d = self.repo("mutation-diff-none")
        (d / "clamp" / "floor.go").write_text("package clamp\n\n// Below says whether value is under limit.\nfunc Below(value, limit int) bool { return value < limit }\n", encoding="utf-8")
        (d / "clamp" / "floor_test.go").write_text('package clamp\n\nimport "testing"\n\nfunc TestBelow(t *testing.T) {\n\tif !Below(1, 2) {\n\t\tt.Fatal("1 is below 2")\n\t}\n}\n', encoding="utf-8")
        result = self.diff(d)
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, 0, output)
        self.assertRegex(output, r"KILLED \S+ at clamp/floor\.go:")

class LayerBoundaries(unittest.TestCase):
    """depguard bans packages; go-arch-lint bans one of your components using another."""

    @classmethod
    def setUpClass(cls) -> None:
        need("go-arch-lint", have("go-arch-lint"))

    def module(self, name: str, core_uses_infra: bool) -> Path:
        d = TMP / name
        shutil.rmtree(d, ignore_errors=True)
        for part in ("core", "infra"):
            (d / "internal" / part).mkdir(parents=True)
        (d / "go.mod").write_text("module example.com/al\n\ngo 1.24\n", encoding="utf-8")
        (d / "internal" / "infra" / "i.go").write_text("package infra\n\n// Name is infra.\nfunc Name() string { return \"infra\" }\n", encoding="utf-8")
        body = (
            'package core\n\nimport "example.com/al/internal/infra"\n\n// Name uses infra.\nfunc Name() string { return infra.Name() }\n'
            if core_uses_infra
            else 'package core\n\n// Name is core.\nfunc Name() string { return "core" }\n'
        )
        (d / "internal" / "core" / "c.go").write_text(body, encoding="utf-8")
        shutil.copy(NEW_STD / "go-arch-lint.example.yml", d / ".go-arch-lint.yml")
        return d

    def test_a_forbidden_dependency_between_components_fails(self) -> None:
        result = sh(command("arch"), self.module("arch-bad", core_uses_infra=True))
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        output = result.stdout + result.stderr
        self.assertIn("core", output)
        self.assertIn("infra", output, "the failure must name the forbidden dependency")

    def test_an_allowed_dependency_passes(self) -> None:
        result = sh(command("arch"), self.module("arch-good", core_uses_infra=False))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    sys.exit(0 if unittest.main(exit=False).result.wasSuccessful() else 1)
