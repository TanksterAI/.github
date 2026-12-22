#!/usr/bin/env python3
"""Proves every Rust lint rule fires on a bad sample and stays quiet on a good one.

Runs the real pinned tools (the pinned toolchain's clippy, cargo-deny, ast-grep)
against the samples in test/lint-cases. Standard library only.

    python3 standards/rust/test/lint_rules.py
    REQUIRE_ALL=1 python3 standards/rust/test/lint_rules.py   # a missing tool is a failure

STD_RS_DIR points the tests at another copy of the clippy, lint-table and deny
configuration (for example an older checkout), to show the tests fail on a
configuration that lacks the rules. The samples, the ast-grep rules and the
scripts always come from this checkout. AST_GREP names an ast-grep binary to
use instead of installing the pinned one.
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
STD = Path(os.environ.get("STD_RS_DIR", NEW_STD)).resolve()
LINT = NEW_STD.parent / "lint"
CASES = HERE / "lint-cases"
REQUIRE_ALL = os.environ.get("REQUIRE_ALL") == "1"

# Lints that rustc owns; every other lint in a case name is clippy's.
RUSTC_LINTS = {"unsafe_code", "unused_must_use", "unreachable_pub"}

TMP: Path
AST_GREP: str | None = None
LIB_MARKER = "// crate: lib"
RATCHET_LINTS = ("cognitive_complexity", "excessive_nesting", "too_many_lines")
RATCHET_FLAGS = [arg for n in RATCHET_LINTS for arg in ("-W", f"clippy::{n}")]


def run(
    argv: list[str], cwd: Path, env: dict[str, str] | None = None, stdin: str | None = None
) -> subprocess.CompletedProcess[str]:
    full = {**os.environ, "CARGO_TERM_COLOR": "never", "CARGO_INCREMENTAL": "0", **(env or {})}
    return subprocess.run(
        argv, cwd=cwd, env=full, input=stdin, capture_output=True, text=True, check=False
    )


def toml(path: Path) -> dict[str, object]:
    return tomllib.loads(path.read_text(encoding="utf-8"))


def command(name: str) -> str:
    return toml(NEW_STD / "commands.toml")["commands"][name]  # type: ignore[index,return-value]


def need(tool: str, present: bool) -> None:
    """A missing tool is a failure with REQUIRE_ALL=1 (CI), and a reported skip without it."""
    if present:
        return
    if REQUIRE_ALL:
        raise RuntimeError(f"{tool} is missing and REQUIRE_ALL=1")
    raise unittest.SkipTest(f"{tool} is missing")


def setUpModule() -> None:  # noqa: N802  # reason: the name unittest looks for
    global TMP, AST_GREP
    TMP = Path(tempfile.mkdtemp(prefix="rs-lint-"))
    pin = toml(NEW_STD / "versions.toml")["toolchain"]["channel"]  # type: ignore[index]
    os.environ["RUSTUP_TOOLCHAIN"] = str(pin)
    os.environ.pop("RUSTFLAGS", None)
    AST_GREP = os.environ.get("AST_GREP") or install_ast_grep()


def tearDownModule() -> None:  # noqa: N802  # reason: the name unittest looks for
    if os.environ.get("STD_RS_KEEP") != "1":
        shutil.rmtree(TMP, ignore_errors=True)


def install_ast_grep() -> str | None:
    """The pinned ast-grep, installed by uv into a temporary environment."""
    if shutil.which("uv") is None:
        return None
    pin = toml(NEW_STD / "versions.toml")["cross-language"]["ast-grep"]  # type: ignore[index]
    venv = TMP / "ag-venv"
    made = run(["uv", "venv", "--quiet", str(venv)], TMP)
    if made.returncode != 0:
        return None
    done = run(
        ["uv", "pip", "install", "--quiet", "--python", str(venv / "bin" / "python"), f"ast-grep-cli=={pin}"],
        TMP,
    )
    binary = venv / "bin" / "ast-grep"
    return str(binary) if done.returncode == 0 and binary.exists() else None


def cases(group: str) -> tuple[list[Path], list[Path]]:
    files = sorted((CASES / group).glob("*.rs"))
    return [p for p in files if p.name.startswith("bad_")], [p for p in files if p.name.startswith("good_")]


def expected_level(lint: str) -> str:
    """deny and forbid both fail the build; anything else in the table is a warning."""
    if lint not in LEVELS:
        raise AssertionError(f"{lint} is not in lints.fragment.toml, so no level is configured")
    return "error" if LEVELS[lint] in {"deny", "forbid"} else "warning"


def table_levels() -> dict[str, str]:
    table = toml(STD / "lints.fragment.toml")["workspace"]["lints"]  # type: ignore[index]
    levels: dict[str, str] = {}
    for family in ("rust", "clippy"):
        for name, value in table[family].items():  # type: ignore[index,union-attr]
            levels[name] = value["level"] if isinstance(value, dict) else value
    return levels


LEVELS = table_levels()


def lint_of(path: Path) -> str:
    return path.stem.split("_", 1)[1]


def code_of(lint: str) -> str:
    return lint if lint in RUSTC_LINTS else f"clippy::{lint}"


def workspace(name: str, group: str) -> Path:
    """A workspace whose one crate has a binary per sample, under the lint table."""
    d = TMP / name
    shutil.rmtree(d, ignore_errors=True)
    (d / "crates" / "cases" / "src" / "bin").mkdir(parents=True)
    fragment = (STD / "lints.fragment.toml").read_text(encoding="utf-8")
    (d / "Cargo.toml").write_text(
        '[workspace]\nmembers = ["crates/cases"]\nresolver = "3"\n\n'
        '[workspace.package]\nedition = "2024"\nversion = "0.1.0"\npublish = false\n\n' + fragment,
        encoding="utf-8",
    )
    (d / "crates" / "cases" / "Cargo.toml").write_text(
        '[package]\nname = "cases"\nversion.workspace = true\nedition.workspace = true\n'
        "publish.workspace = true\n\n[lints]\nworkspace = true\n",
        encoding="utf-8",
    )
    shutil.copy(STD / "clippy.toml", d / "clippy.toml")
    members = ["crates/cases"]
    for path in sorted((CASES / group).glob("*.rs")):
        if path.read_text(encoding="utf-8").startswith(LIB_MARKER):
            crate = d / "crates" / path.stem
            (crate / "src").mkdir(parents=True)
            shutil.copy(path, crate / "src" / "lib.rs")
            (crate / "Cargo.toml").write_text(
                f'[package]\nname = "{path.stem}"\nversion.workspace = true\n'
                "edition.workspace = true\npublish.workspace = true\n\n[lints]\nworkspace = true\n",
                encoding="utf-8",
            )
            members.append(f"crates/{path.stem}")
        else:
            shutil.copy(path, d / "crates" / "cases" / "src" / "bin" / path.name)
    manifest = (d / "Cargo.toml").read_text(encoding="utf-8")
    quoted = ", ".join(f'"{m}"' for m in members)
    (d / "Cargo.toml").write_text(manifest.replace('["crates/cases"]', f"[{quoted}]", 1), encoding="utf-8")
    return d


def diagnostics(d: Path, extra: list[str] | None = None) -> dict[str, set[tuple[str, str]]]:
    """Clippy's findings per sample: {stem: {(code, level)}}."""
    argv = ["cargo", "clippy", "--keep-going", "--all-targets", "--message-format", "json"]
    argv += ["--", *(extra or [])]
    result = run(argv, d)
    if '"reason":"build-finished"' not in result.stdout:
        raise RuntimeError(f"cargo clippy did not finish (exit {result.returncode}):\n{result.stderr[-600:]}")
    found: dict[str, set[tuple[str, str]]] = {}
    for line in result.stdout.splitlines():
        if not line.startswith("{"):
            continue
        message = json.loads(line)
        if message.get("reason") != "compiler-message":
            continue
        body = message["message"]
        code = (body.get("code") or {}).get("code")
        spans = [s for s in body.get("spans", []) if s.get("is_primary")]
        if not spans:
            continue
        if not code:
            if not body["level"].startswith("error"):
                continue
            code = "does-not-compile"  # a syntax error has no code, and must not read as silence
        parts = Path(spans[0]["file_name"]).parts
        stem = Path(parts[-1]).stem if "bin" in parts else parts[parts.index("crates") + 1]
        found.setdefault(stem, set()).add((code, body["level"]))
    return found


class ClippyRules(unittest.TestCase):
    """The lint table and clippy.toml: each rule fires on its bad sample, never on a good one."""

    found: dict[str, set[tuple[str, str]]]

    @classmethod
    def setUpClass(cls) -> None:
        need("cargo", shutil.which("cargo") is not None)
        cls.found = diagnostics(workspace("clippy-cases", "clippy"))

    def test_samples_exist_for_every_denied_lint(self) -> None:
        table = toml(NEW_STD / "lints.fragment.toml")["workspace"]["lints"]  # type: ignore[index]
        denied = {
            name
            for family in ("rust", "clippy")
            for name, level in table[family].items()  # type: ignore[index,union-attr]
            if level == "deny" or (isinstance(level, dict) and level.get("level") == "deny")
        }
        covered = {lint_of(p) for p in cases("clippy")[0]}
        self.assertEqual(sorted(denied - covered), [], "a denied lint has no bad sample")

    def test_every_bad_sample_fires_its_lint(self) -> None:
        for path in cases("clippy")[0]:
            with self.subTest(path.name):
                codes = {code for code, _ in self.found.get(path.stem, set())}
                self.assertIn(code_of(lint_of(path)), codes)

    def test_each_lint_fires_at_its_configured_level(self) -> None:
        for path in cases("clippy")[0]:
            with self.subTest(path.name):
                lint = lint_of(path)
                configured = LEVELS[lint]
                levels = {lvl for code, lvl in self.found.get(path.stem, set()) if code == code_of(lint)}
                self.assertEqual(levels, {expected_level(lint)})

    def test_every_good_sample_is_silent(self) -> None:
        for path in cases("clippy")[1]:
            with self.subTest(path.name):
                self.assertEqual(self.found.get(path.stem, set()), set())

    def test_every_bad_sample_has_a_good_twin_unless_it_is_a_pure_ban(self) -> None:
        bad = {lint_of(p) for p in cases("clippy")[0]}
        good = {lint_of(p) for p in cases("clippy")[1]}
        pure_bans = {
            "panic", "todo", "unimplemented", "dbg_macro", "expect_used", "unwrap_in_result",
            "print_stderr", "allow_attributes_without_reason", "undocumented_unsafe_blocks",
            "multiple_unsafe_ops_per_block", "missing_safety_doc", "unsafe_code", "unused_must_use",
        }  # fmt: skip
        self.assertEqual(sorted(bad - good - pure_bans), [])


class RatchetedRules(unittest.TestCase):
    """Complexity, nesting and length are measured, not denied: the ratchet counts them."""

    ws: Path
    measured: dict[str, int] | None = None

    @classmethod
    def setUpClass(cls) -> None:
        need("cargo", shutil.which("cargo") is not None)
        cls.ws = workspace("ratchet-cases", "clippy-ratchet")
        (cls.ws / "scripts").mkdir()
        shutil.copy(LINT / "ratchet.py", cls.ws / "scripts" / "ratchet.py")

    def ratchet(self, baseline: dict[str, int]) -> subprocess.CompletedProcess[str]:
        (self.ws / "ratchet-baseline.json").write_text(json.dumps(baseline), encoding="utf-8")
        return run(["sh", "-c", command("ratchet")], self.ws)

    def test_the_blocking_lint_command_does_not_fail_on_the_measured_lints(self) -> None:
        found = diagnostics(self.ws)
        codes = {code for items in found.values() for code, _ in items}
        self.assertEqual(codes & {code_of(lint) for lint in RATCHET_LINTS}, set())

    def test_each_bad_sample_is_counted(self) -> None:
        found = diagnostics(self.ws, RATCHET_FLAGS)
        for path in cases("clippy-ratchet")[0]:
            with self.subTest(path.name):
                codes = {(c, lvl) for c, lvl in found.get(path.stem, set())}
                self.assertIn((code_of(lint_of(path)), "warning"), codes)

    def test_the_good_sample_counts_nothing(self) -> None:
        found = diagnostics(self.ws, RATCHET_FLAGS)
        self.assertEqual(found.get("good_all", set()), set())

    def test_the_ratchet_command_fails_when_counts_exceed_the_baseline(self) -> None:
        result = self.ratchet({})
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        text = result.stdout + result.stderr
        for lint in RATCHET_LINTS:
            self.assertIn(f"clippy::{lint}", text)

    def counts(self) -> dict[str, int]:
        """The measured counts, read once: a run against an empty baseline prints one RISE line per rule."""
        if RatchetedRules.measured is None:
            result = self.ratchet({})
            rises = re.findall(r"RISE (\S+): 0 -> (\d+)", result.stderr)
            if result.returncode != 1 or not rises:
                raise AssertionError(
                    "the ratchet printed no RISE lines for an empty baseline "
                    f"(exit {result.returncode}): the tool failed or its output format changed\n"
                    + result.stdout + result.stderr
                )
            RatchetedRules.measured = {code: int(n) for code, n in rises}
        return dict(RatchetedRules.measured)

    def test_the_ratchet_command_passes_at_the_measured_counts(self) -> None:
        counts = self.counts()
        for lint in RATCHET_LINTS:
            self.assertGreaterEqual(counts.get(f"clippy::{lint}", 0), 1, lint)
        result = self.ratchet(counts)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_the_ratchet_command_fails_when_one_count_rises(self) -> None:
        counts = self.counts()
        counts["clippy::too_many_lines"] -= 1
        result = self.ratchet(counts)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("RISE clippy::too_many_lines", result.stderr)


def scan(sample_dir: Path, rules: Path | None = None, extra: list[str] | None = None) -> list[dict[str, object]]:
    """ast-grep's findings over sample_dir with the Rust rules."""
    assert AST_GREP is not None
    rules = rules or LINT / "ast-grep" / "rust"
    d = TMP / f"ast-{sample_dir.name}"
    shutil.rmtree(d, ignore_errors=True)
    shutil.copytree(rules, d / "cfg")
    shutil.copytree(sample_dir, d / "src")
    result = run([AST_GREP, "scan", "--config", str(d / "cfg" / "sgconfig.yml"), "--json=compact", *(extra or []), "src"], d)
    # 0 is clean or hints only, 1 is error findings; anything else is a broken run.
    if result.returncode not in (0, 1) or not result.stdout:
        raise RuntimeError(f"ast-grep scan failed (exit {result.returncode}):\n{result.stderr[-600:]}")
    return json.loads(result.stdout)  # type: ignore[no-any-return]


class AstGrepRules(unittest.TestCase):
    """Comment, test-hygiene, swallowed-error and unsafe rules clippy cannot express."""

    findings: dict[str, set[str]]

    @classmethod
    def setUpClass(cls) -> None:
        need("ast-grep (uv or AST_GREP)", AST_GREP is not None)
        cls.findings = {}
        for item in scan(CASES / "ast-grep"):
            cls.findings.setdefault(Path(str(item["file"])).name, set()).add(str(item["ruleId"]))

    @staticmethod
    def rule_of(path: Path) -> str:
        return lint_of(path).split("--", 1)[0]

    def test_every_rule_has_a_bad_and_a_good_sample(self) -> None:
        ids = {p.stem for p in (LINT / "ast-grep" / "rust" / "rules").glob("*.yml")}
        bad, good = cases("ast-grep")
        self.assertEqual(ids - {self.rule_of(p) for p in bad}, set(), "a rule has no bad sample")
        self.assertEqual(ids - {self.rule_of(p) for p in good}, set(), "a rule has no good sample")

    def test_every_bad_sample_fires_its_rule(self) -> None:
        for path in cases("ast-grep")[0]:
            with self.subTest(path.name):
                self.assertIn(self.rule_of(path), self.findings.get(path.name, set()))

    def test_every_good_sample_is_silent(self) -> None:
        for path in cases("ast-grep")[1]:
            with self.subTest(path.name):
                self.assertEqual(self.findings.get(path.name, set()), set())

    def test_every_sample_parses(self) -> None:
        # A sample that does not parse would be silent for the wrong reason.
        assert AST_GREP is not None
        result = run(
            [AST_GREP, "scan", "--inline-rules", "id: parse\nlanguage: rust\nrule:\n  kind: ERROR\n", "--json=compact", "."],
            CASES / "ast-grep",
        )
        self.assertEqual([item["file"] for item in json.loads(result.stdout)], [], result.stderr)

    def test_comment_rules_match_the_other_languages(self) -> None:
        # One definition of a ticket id and a banner across languages.
        def regexes(language: str, rule: str) -> list[str]:
            text = (LINT / "ast-grep" / language / "rules" / f"{rule}.yml").read_text(encoding="utf-8")
            return re.findall(r"^\s*regex: (.+)$", text, re.MULTILINE)

        others = sorted(p.name for p in (LINT / "ast-grep").iterdir() if p.is_dir() and p.name != "rust")
        self.assertIn("go", others)
        for rule in ("comment-ticket-id", "comment-banner"):
            for other in others:
                with self.subTest(f"{other} {rule}"):
                    self.assertEqual(regexes("rust", rule), regexes(other, rule))


class UnsafeAllowList(unittest.TestCase):
    """unsafe-allowlist.py: unsafe lives only in files the list names, each with a reason."""

    @classmethod
    def setUpClass(cls) -> None:
        need("ast-grep (uv or AST_GREP)", AST_GREP is not None)

    def check(self, allowlist: str | None) -> subprocess.CompletedProcess[str]:
        d = TMP / "unsafe-allow"
        shutil.rmtree(d, ignore_errors=True)
        (d / "src").mkdir(parents=True)
        shutil.copy(CASES / "ast-grep" / "bad_unsafe-code.rs", d / "src" / "a.rs")
        shutil.copy(CASES / "ast-grep" / "good_unsafe-code.rs", d / "src" / "b.rs")
        shutil.copytree(LINT / "ast-grep" / "rust", d / "cfg")
        if allowlist is not None:
            (d / "unsafe-allowlist.txt").write_text(allowlist, encoding="utf-8")
        assert AST_GREP is not None
        report = run(
            [AST_GREP, "scan", "--config", "cfg/sgconfig.yml", "--filter", "^unsafe-code$", "--json=compact", "src"], d
        ).stdout
        return run(["python3", "-I", str(NEW_STD / "unsafe-allowlist.py"), "unsafe-allowlist.txt"], d, stdin=report)

    def test_unsafe_in_an_unlisted_file_fails(self) -> None:
        result = self.check(None)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("src/a.rs", result.stderr)

    def test_a_listed_file_with_a_reason_passes(self) -> None:
        result = self.check("src/a.rs  # reads a pointer the test owns\n")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_an_entry_without_a_reason_fails(self) -> None:
        result = self.check("src/a.rs\n")
        self.assertEqual(result.returncode, 1)
        self.assertIn("no reason", result.stderr)

    def test_a_stale_entry_fails(self) -> None:
        result = self.check("src/a.rs  # reads a pointer\nsrc/b.rs  # used to hold unsafe\n")
        self.assertEqual(result.returncode, 1)
        self.assertIn("src/b.rs", result.stderr)

    def test_a_file_listed_twice_fails(self) -> None:
        result = self.check("src/a.rs  # one reason\nsrc/a.rs  # another\n")
        self.assertEqual(result.returncode, 1)
        self.assertIn("listed twice", result.stderr)

    def test_empty_input_is_a_usage_error(self) -> None:
        d = TMP / "unsafe-empty"
        d.mkdir(exist_ok=True)
        result = run(["python3", "-I", str(NEW_STD / "unsafe-allowlist.py"), "x.txt"], d, stdin="")
        self.assertEqual(result.returncode, 2)

    def test_unreadable_input_is_a_usage_error(self) -> None:
        d = TMP / "unsafe-allow"
        d.mkdir(exist_ok=True)
        result = run(["python3", "-I", str(NEW_STD / "unsafe-allowlist.py"), "x.txt"], d, stdin="not json")
        self.assertEqual(result.returncode, 2)


class ShippedCommands(unittest.TestCase):
    """The ast and unsafe-allowlist commands, run as an adopting repo runs them."""

    @classmethod
    def setUpClass(cls) -> None:
        need("ast-grep (uv or AST_GREP)", AST_GREP is not None)

    def adopt(self, name: str, sample: str) -> Path:
        d = TMP / name / "a repo"  # a space in the path, to catch unquoted expansions
        shutil.rmtree(d.parent, ignore_errors=True)
        (d / "src").mkdir(parents=True)
        (d / "scripts").mkdir()
        shutil.copytree(LINT / "ast-grep" / "rust", d / ".ast-grep" / "rust")
        shutil.copy(NEW_STD / "unsafe-allowlist.py", d / "scripts" / "unsafe-allowlist.py")
        shutil.copy(CASES / "ast-grep" / sample, d / "src" / "a.rs")
        return d

    def shipped(self, name: str, d: Path, config: str | None = None) -> subprocess.CompletedProcess[str]:
        assert AST_GREP is not None
        env = {"PATH": f"{Path(AST_GREP).resolve().parent}{os.pathsep}{os.environ['PATH']}"}
        env["AST_GREP_CONFIG"] = config or str(d / ".ast-grep" / "rust" / "sgconfig.yml")
        return run(["sh", "-c", command(name)], d, env)

    def test_the_ast_command_passes_clean_code_and_fails_on_a_finding(self) -> None:
        self.assertEqual(self.shipped("ast", self.adopt("ast-good", "good_swallowed-err--handled.rs")).returncode, 0)
        result = self.shipped("ast", self.adopt("ast-bad", "bad_swallowed-err--is-err.rs"))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("swallowed-err", result.stdout)

    def test_the_unsafe_command_passes_clean_code_and_fails_on_unlisted_unsafe(self) -> None:
        result = self.shipped("unsafe-allowlist", self.adopt("unsafe-good", "good_unsafe-code.rs"))
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.shipped("unsafe-allowlist", self.adopt("unsafe-bad", "bad_unsafe-code.rs"))
        self.assertEqual(result.returncode, 1, result.stderr)

    def test_the_unsafe_command_fails_when_the_scan_does_not_run(self) -> None:
        d = self.adopt("unsafe-noscan", "bad_unsafe-code.rs")
        result = self.shipped("unsafe-allowlist", d, config="missing.yml")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)

    # Every spelling the pinned ast-grep honours: the marker is the first
    # alphabetic text of any comment. Each one silences the unsafe rule on UNSAFE.
    UNSAFE = "pub fn read(p: *const u8) -> u8 {\n    unsafe { *p }\n}\n"
    SUPPRESSIONS: ClassVar[dict[str, str]] = {
        "bare, line above": "{head}    // ast-grep-ignore\n{tail}",
        "whole file": "// ast-grep-ignore\n\n{head}{tail}",
        "with a rule id": "{head}    // ast-grep-ignore: unsafe-code\n{tail}",
        "id without a colon": "{head}    // ast-grep-ignore unsafe-code\n{tail}",
        "no space": "{head}    //ast-grep-ignore\n{tail}",
        "tabs and spaces": "{head}    //\t   ast-grep-ignore   :   unsafe-code\n{tail}",
        "punctuation and digits first": "{head}    // -- 1) _ ast-grep-ignore\n{tail}",
        "trailing": "{head}    unsafe { *p } // ast-grep-ignore\n}\n",
        "block": "{head}    /* ast-grep-ignore */\n{tail}",
        "block, trailing": "{head}    unsafe { *p } /* ast-grep-ignore: unsafe-code */\n}\n",
        "block over lines": "{head}    /*\n     * ast-grep-ignore */ unsafe { *p }\n}\n",
        "block over lines, whole file": "/*\n * ast-grep-ignore\n */\n\n{head}{tail}",
        "outer doc": "{head}    /// ast-grep-ignore\n{tail}",
        "inner doc, whole file": "//! ast-grep-ignore\n\n{head}{tail}",
        "block doc": "{head}    /** ast-grep-ignore */\n{tail}",
        "CRLF, whole file": "// ast-grep-ignore\r\n\r\n{head}{tail}",
    }
    GATES = ("ast", "unsafe-allowlist")

    def suppressed(self, spelling: str) -> str:
        head = "pub fn read(p: *const u8) -> u8 {\n"
        return self.SUPPRESSIONS[spelling].replace("{head}", head).replace("{tail}", "    unsafe { *p }\n}\n")

    def refused(self, d: Path, where: str) -> None:
        for name in self.GATES:
            with self.subTest(command=name):
                result = self.shipped(name, d)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(where, result.stdout)
                self.assertIn("ast-grep-ignore is banned", result.stderr)

    def plant(self, name: str, path: str, text: str) -> Path:
        d = self.adopt(name, "good_unsafe-code.rs")
        (d / path).parent.mkdir(parents=True, exist_ok=True)
        (d / path).write_bytes(text.encode())
        return d

    def test_every_suppression_spelling_silences_ast_grep(self) -> None:
        # The premise of the refusals below: without it they could pass for another reason.
        assert AST_GREP is not None
        for number, spelling in enumerate(["none", *self.SUPPRESSIONS]):
            with self.subTest(spelling):
                text = self.UNSAFE if spelling == "none" else self.suppressed(spelling)
                d = self.plant(f"premise-{number}", "src/a.rs", text)
                argv = [AST_GREP, "scan", "--config", ".ast-grep/rust/sgconfig.yml", "--filter", "^unsafe-code$", "--json=compact", "src"]
                found = json.loads(run(argv, d).stdout)
                self.assertEqual(len(found), 1 if spelling == "none" else 0)

    def test_every_suppression_spelling_is_refused(self) -> None:
        for number, spelling in enumerate(self.SUPPRESSIONS):
            with self.subTest(spelling):
                self.refused(self.plant(f"suppressed-{number}", "src/a.rs", self.suppressed(spelling)), "src/a.rs")

    def test_a_suppressed_ignored_test_is_refused(self) -> None:
        text = "// ast-grep-ignore\n\n#[test]\n#[ignore]\nfn skipped() {\n    assert!(true);\n}\n"
        self.refused(self.plant("ignored-test", "src/a.rs", text), "src/a.rs")

    def test_a_suppression_is_refused_wherever_the_file_is(self) -> None:
        # ast-grep skips hidden paths, and rustc compiles them; a module may be named target.
        for number, path in enumerate(["a.rs", ".hidden/a.rs", "src/.a.rs", "src/target/a.rs", "target/a.rs", "with space/a b.rs"]):
            with self.subTest(path):
                self.refused(self.plant(f"placed-{number}", path, self.suppressed("whole file")), path)

    def test_a_suppression_behind_a_symlink_is_refused(self) -> None:
        d = self.plant("linked", "outside.inc", self.suppressed("whole file"))
        (d / "src" / "linked.rs").symlink_to("../outside.inc")
        self.refused(d, "src/linked.rs")

    def test_clean_code_passes_both_commands(self) -> None:
        d = self.plant("clean", "src/b.rs", "//! An ordinary comment about ignoring.\npub fn f() {}\n")
        (d / "README.md").write_text("ast-grep-ignore is for other files\n", encoding="utf-8")
        for name in self.GATES:
            with self.subTest(command=name):
                result = self.shipped(name, d)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_an_allow_listed_file_may_not_suppress_either(self) -> None:
        d = self.plant("listed", "src/a.rs", self.suppressed("trailing"))
        (d / "unsafe-allowlist.txt").write_text("src/a.rs  # reads a pointer\n", encoding="utf-8")
        self.refused(d, "src/a.rs")

    # Each way a committed file can be left out of ast-grep's own walk: (where the
    # code is, the ignore file that names it, the line in that file).
    HIDDEN: ClassVar[dict[str, tuple[str, str, str]]] = {
        "hidden directory": (".hidden/a.rs", "", ""),
        "hidden file": ("src/.b.rs", "", ""),
        ".ignore": ("src/b.rs", ".ignore", "src/b.rs"),
        "parent .ignore": ("src/b.rs", "../.ignore", "b.rs"),
        ".gitignore, committed all the same": ("src/b.rs", ".gitignore", "src/b.rs"),
        "info/exclude, committed all the same": ("src/b.rs", ".git/info/exclude", "src/b.rs"),
        "ignored directory, committed all the same": ("target/b.rs", ".gitignore", "target/"),
    }

    def commit_all(self, d: Path) -> None:
        for argv in (["git", "init", "-q"], ["git", "add", "-A", "-f", "--", "."]):
            result = run(argv, d)
            self.assertEqual(result.returncode, 0, result.stderr)

    def hide(self, name: str, how: str, text: str, *, git: bool = True) -> tuple[Path, str]:
        path, ignore_file, line = self.HIDDEN[how]
        d = self.plant(name, path, text)
        if git:
            self.commit_all(d)
        if ignore_file:
            (d / ignore_file).parent.mkdir(parents=True, exist_ok=True)
            (d / ignore_file).write_text(f"{line}\n", encoding="utf-8")
        return d, path

    def caught(self, d: Path, path: str) -> None:
        unsafe = self.shipped("unsafe-allowlist", d)
        self.assertEqual(unsafe.returncode, 1, unsafe.stdout + unsafe.stderr)
        self.assertIn(f"{path}: unsafe code, but not in the allow-list", unsafe.stderr)

    def test_unsafe_code_is_found_wherever_the_file_is(self) -> None:
        for number, how in enumerate(self.HIDDEN):
            for git in (True, False):
                # Without a repository nothing is known to be build output, so all is read.
                with self.subTest(how, git=git):
                    self.caught(*self.hide(f"unsafe-hidden-{number}-{git}", how, self.UNSAFE, git=git))

    def test_a_finding_is_found_wherever_the_file_is(self) -> None:
        text = (CASES / "ast-grep" / "bad_swallowed-err--is-err.rs").read_text(encoding="utf-8")
        for number, how in enumerate(self.HIDDEN):
            with self.subTest(how):
                d, path = self.hide(f"ast-hidden-{number}", how, text)
                result = self.shipped("ast", d)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(path, result.stdout)

    def refused_link(self, d: Path, message: str) -> None:
        for name in self.GATES:
            with self.subTest(command=name):
                result = self.shipped(name, d)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(message, result.stderr)

    def test_a_link_to_code_the_scan_does_not_read_is_refused(self) -> None:
        # (link, what it points to, where the code is): none of it is read at a path of its own.
        cases = {
            "a file of another kind": ("src/l.rs", "../outside.inc", "outside.inc"),
            "a file outside the repository": ("src/l.rs", "../../ext/a.rs", "../ext/a.rs"),
            "a directory outside the repository": ("linked", "../ext", "../ext/a.rs"),
            "an ignored directory": ("linked", "made", "made/a.rs"),
        }
        for number, (how, (link, target, code)) in enumerate(cases.items()):
            # A suppressed file may be refused by the marker search first.
            texts = {"plain": (self.UNSAFE, f"./{link}: a link to code the scan does not read"),
                     "suppressed": (self.suppressed("whole file"), "")}
            for kind, (text, message) in texts.items():
                with self.subTest(how, text=kind):
                    d = self.plant(f"link-{number}-{kind}", code, text)
                    (d / ".gitignore").write_text("/made/\n", encoding="utf-8")
                    (d / link).symlink_to(target)
                    run(["git", "init", "-q"], d)
                    run(["git", "add", "-A"], d)
                    self.refused_link(d, message)

    def test_only_an_untracked_link_ignored_as_a_directory_is_left_alone(self) -> None:
        for number, (link, ignore) in enumerate((("target", "/target/\n"), ("src/node_modules", "node_modules/\n"))):
            with self.subTest(link):
                d = self.plant(f"dirlink-{number}", "src/b.rs", "pub fn f() {}\n")
                (d.parent / "elsewhere").mkdir()
                (d / ".gitignore").write_text(ignore, encoding="utf-8")
                self.commit_all(d)
                (d / link).symlink_to(d.parent / "elsewhere")
                for name in self.GATES:
                    with self.subTest(command=name):
                        result = self.shipped(name, d)
                        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                (d / "linked").symlink_to(d.parent / "elsewhere")
                self.refused_link(d, "./linked: a link to code the scan does not read")
                (d / "linked").unlink()
                run(["git", "add", "-f", "--", link], d)
                self.refused_link(d, f"./{link}: a link to code the scan does not read")

    def test_a_link_to_code_the_scan_reads_is_not_followed_and_passes(self) -> None:
        d = self.plant("inside", "real/b.rs", "pub fn f() {}\n")
        (d / "linked").symlink_to("real")
        (d / "src" / "b.rs").symlink_to("../real/b.rs")
        (d / "loop").symlink_to(".")
        (d / "dangling").symlink_to("nowhere")
        (d / "README").symlink_to("/dev/null")
        self.commit_all(d)
        for name in self.GATES:
            with self.subTest(command=name):
                result = self.shipped(name, d)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    # Names git would quote, or that read as a pattern.
    ODD = ("\u00e9", "[cache]", "sp ", "a*b", "q?", "{x,y}", "back\\slash", 'qu"ote', "!bang")

    def test_build_output_that_git_ignores_and_does_not_track_is_not_read(self) -> None:
        # ast exits 0 on a hint, so what it read is judged on its report: the
        # tracked file is the control that the rule is reported at all.
        d = self.plant("output", "src/b.rs", self.UNSAFE)
        (d / "unsafe-allowlist.txt").write_text("src/b.rs  # reads a pointer\n", encoding="utf-8")
        output = ["target/debug/build/x/out", "node_modules/x", *self.ODD]
        patterns = ["/target/", "node_modules/", "/src/made.rs"]
        patterns += ["/" + re.sub(r"([\[\]*?{}\\ !])", r"\\\1", name) + "/" for name in self.ODD]
        (d / ".gitignore").write_text("\n".join(patterns) + "\n", encoding="utf-8")
        self.commit_all(d)
        made = [f"{directory}/made.rs" for directory in output] + ["src/made.rs"]
        for path in made:
            (d / path).parent.mkdir(parents=True, exist_ok=True)
            (d / path).write_text(self.UNSAFE, encoding="utf-8")
        report = self.shipped("ast", d)
        self.assertEqual(report.returncode, 0, report.stdout + report.stderr)
        self.assertIn("src/b.rs", report.stdout)
        for path in made:
            self.assertNotIn(path, report.stdout)
        result = self.shipped("unsafe-allowlist", d)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_an_ignored_path_holding_a_newline_hides_nothing(self) -> None:
        # No pattern is made for it, so it is read, and so is the tracked file
        # whose name differs from it only where the newline is.
        d = self.plant("newline", "n\x01l/a.rs", self.UNSAFE)
        (d / ".gitignore").write_text("n*/\n", encoding="utf-8")
        self.commit_all(d)
        (d / "n\nl").mkdir()
        (d / "n\nl" / "made.rs").write_text(self.UNSAFE, encoding="utf-8")
        result = self.shipped("unsafe-allowlist", d)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        for path in ("n\x01l/a.rs", "n\nl/made.rs"):
            self.assertIn(f"{path}: unsafe code, but not in the allow-list", result.stderr)

    def test_a_link_into_any_git_directory_is_refused(self) -> None:
        links = {"a file": ("src/l.rs", "../sub/.git/hooks/a.rs"), "a directory": ("linked", "sub/.git/hooks")}
        for number, (how, (link, target)) in enumerate(links.items()):
            with self.subTest(how):
                d = self.plant(f"gitdir-{number}", "sub/.git/hooks/a.rs", self.UNSAFE)
                (d / link).symlink_to(target)
                run(["git", "init", "-q"], d)
                run(["git", "add", "-A"], d)
                self.refused_link(d, f"./{link}: a link to code the scan does not read")


class ImportBoundaries(unittest.TestCase):
    """Workspace crates plus cargo-deny bans: a crate that must not be used is refused."""

    @classmethod
    def setUpClass(cls) -> None:
        need("cargo-deny", run(["cargo", "deny", "--version"], TMP).returncode == 0)

    def build(self, name: str, core_uses_infra: bool) -> Path:
        d = TMP / name
        shutil.rmtree(d, ignore_errors=True)
        for crate in ("core", "infra", "app"):
            (d / "crates" / crate / "src").mkdir(parents=True)
            (d / "crates" / crate / "src" / "lib.rs").write_text("", encoding="utf-8")
        (d / "Cargo.toml").write_text(
            '[workspace]\nmembers = ["crates/*"]\nresolver = "3"\n', encoding="utf-8"
        )

        def manifest(crate: str, deps: list[str]) -> None:
            lines = [f'[package]\nname = "{crate}"\nversion = "0.1.0"\nedition = "2024"\npublish = false\n\n[dependencies]']
            lines += [f'{dep} = {{ path = "../{dep}" }}' for dep in deps]
            (d / "crates" / crate / "Cargo.toml").write_text("\n".join(lines) + "\n", encoding="utf-8")

        manifest("infra", [])
        manifest("core", ["infra"] if core_uses_infra else [])
        manifest("app", ["core", "infra"])
        deny = (STD / "deny.toml").read_text(encoding="utf-8")
        boundary = 'deny = [{ crate = "infra", wrappers = ["app"] }]'
        (d / "deny.toml").write_text(re.sub(r"(?m)^deny = \[\]", boundary, deny), encoding="utf-8")
        return d

    def test_a_crate_that_must_stay_inside_its_wrapper_is_refused_elsewhere(self) -> None:
        result = run(["cargo", "deny", "--offline", "check", "bans"], self.build("deny-bad", core_uses_infra=True))
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("infra", result.stderr)

    def test_the_wrapper_itself_may_use_it(self) -> None:
        result = run(["cargo", "deny", "--offline", "check", "bans"], self.build("deny-good", core_uses_infra=False))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class StandardsFixtures(unittest.TestCase):
    """The shipped example and the shipped scripts pass the shipped rules."""

    def test_the_proptest_example_passes_the_ast_grep_rules(self) -> None:
        need("ast-grep (uv or AST_GREP)", AST_GREP is not None)
        d = TMP / "shipped"
        shutil.rmtree(d, ignore_errors=True)
        d.mkdir()
        shutil.copy(NEW_STD / "proptest_example.rs", d / "proptest_example.rs")
        self.assertEqual(scan(d), [])


if __name__ == "__main__":
    sys.exit(0 if unittest.main(exit=False).result.wasSuccessful() else 1)
