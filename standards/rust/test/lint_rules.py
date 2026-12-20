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
    """A missing tool is a failure: this suite never skips (house rule: no skips)."""
    if not present:
        raise RuntimeError(f"{tool} is missing: install it, the lint suite does not skip")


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
        if not code or not spans:
            continue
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

    def test_the_lints_are_not_denied_by_the_table(self) -> None:
        # Measured, never failing the lint command: the table must not deny them.
        table = toml(STD / "lints.fragment.toml")["workspace"]["lints"]["clippy"]  # type: ignore[index]
        for lint in RATCHET_LINTS:
            self.assertNotEqual(table.get(lint), "deny", lint)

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
    return json.loads(result.stdout or "[]")  # type: ignore[no-any-return]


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

    def test_comment_rules_match_the_python_rules(self) -> None:
        # One definition of a ticket id and a banner across languages.
        def regex(language: str, rule: str) -> str:
            text = (LINT / "ast-grep" / language / "rules" / f"{rule}.yml").read_text(encoding="utf-8")
            match = re.search(r"^\s*regex: (.+)$", text, re.MULTILINE)
            assert match is not None, f"{language}/{rule} has no regex"
            return match.group(1)

        self.assertTrue(
            (LINT / "ast-grep" / "python" / "rules").is_dir(),
            "the Python ast-grep rules are not in this tree: the cross-language comparison cannot run",
        )
        for rule in ("comment-ticket-id", "comment-banner"):
            self.assertEqual(regex("rust", rule), regex("python", rule), rule)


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

    def test_unreadable_input_is_a_usage_error(self) -> None:
        d = TMP / "unsafe-allow"
        d.mkdir(exist_ok=True)
        result = run(["python3", "-I", str(NEW_STD / "unsafe-allowlist.py"), "x.txt"], d, stdin="not json")
        self.assertEqual(result.returncode, 2)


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
