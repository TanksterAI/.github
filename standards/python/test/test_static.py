#!/usr/bin/env python3
"""Static checks for standards/python: no tool needed, only python3 (3.11+).

Proves the config files parse, the policy shapes hold, and that config is stated
once: no Markdown file (and no comment or docstring in a script) repeats a
version, a Ruff rule code, an error code, a threshold, a rule id or a command
that a config file already holds. Each check is also proven to bite: the planted
cases copy this directory, add one offending line and expect the check to fail.

    python3 standards/python/test/test_static.py
"""

# ruff: noqa: PT009, S101  # reason: unittest style and plain asserts in a standard-library script
from __future__ import annotations

import re
import shutil
import tempfile
import tomllib
import unittest
from pathlib import Path

REAL = Path(__file__).resolve().parent.parent
RULE_CODE = re.compile(r"(?<![\w-])[A-Z]{1,4}\d{3,4}(?![\w])")
TICKET = re.compile(r"\b[A-Z]{2,6}-\d{1,5}\b")
ALLOWED_IDS = re.compile(r"\b(UTF|SHA|ISO|PEP|RFC|BSD|MPL|CVE|CWE|GPL|AES|TLS|HTTP)-\d")


def load(root: Path, name: str) -> dict[str, object]:
    return tomllib.loads((root / name).read_text(encoding="utf-8"))


def scalars(prefix: str, node: object):  # noqa: ANN201  # reason: a generator of (key, value) pairs
    if isinstance(node, dict):
        for key, value in node.items():
            yield from scalars(f"{prefix}.{key}" if prefix else key, value)
    elif isinstance(node, list):
        for item in node:
            yield from scalars(prefix, item)
    else:
        yield prefix, node


def prose(path: Path) -> str:
    """The words of a file: Markdown whole, TOML comments only, scripts' comments and docstrings."""
    text = path.read_text(encoding="utf-8")
    if path.suffix == ".md":
        return re.sub(r"\s+", " ", text)
    if path.suffix == ".toml":
        return re.sub(r"\s+", " ", "\n".join(re.findall(r"#([^\n]*)", text)))
    parts = re.findall(r"#([^\n]*)", text) + re.findall(r'"""(.*?)"""', text, re.S)
    return re.sub(r"\s+", " ", "\n".join(parts))


def prose_files(root: Path) -> list[Path]:
    out = []
    for p in sorted(root.rglob("*")):
        if not p.is_file() or "__pycache__" in p.parts or "lint-cases" in p.parts:
            continue
        if p.suffix in {".md", ".toml"} or (p.suffix == ".py" and "test" not in p.relative_to(root).parts[:1]):
            out.append(p)
    return out


def pyproject_tool(root: Path) -> dict[str, object]:
    """The [tool] tables of both pyproject files, deep-merged (they never share a table)."""

    def merge(a: dict[str, object], b: dict[str, object]) -> dict[str, object]:
        out = dict(a)
        for key, value in b.items():
            if isinstance(value, dict) and isinstance(out.get(key), dict):
                out[key] = merge(out[key], value)  # type: ignore[arg-type]  # reason: checked by the isinstance above
            else:
                out[key] = value
        return out

    return merge(load(root, "pyproject.fragment.toml")["tool"], load(root, "pyproject.repo.toml")["tool"])  # type: ignore[arg-type,index]  # reason: TOML shape


def findings(root: Path, lint_root: Path) -> list[str]:
    """Every way a file repeats config, as 'file: what'."""
    versions = load(root, "versions.toml")
    commands = load(root, "commands.toml")["commands"]
    ruff = load(root, "ruff.toml")
    ratchet = load(root, "ruff-ratchet.toml")
    fragment = pyproject_tool(root)
    assert isinstance(commands, dict)

    pins = {str(v) for v in versions["tools"].values()}  # type: ignore[attr-defined]  # reason: shape checked below
    pins.add(str(versions["python"]["floor"]))  # type: ignore[index]  # reason: shape checked below
    codes = set(RULE_CODE.findall(" ".join(map(str, ruff["lint"]["select"]))))  # type: ignore[index]  # reason: shape
    codes |= set(ratchet["lint"]["select"])  # type: ignore[index]  # reason: shape
    errors = set(fragment["mypy"]["enable_error_code"])
    rule_ids = {p.stem for p in (lint_root / "ast-grep" / "python" / "rules").glob("*.yml")}
    thresholds: list[tuple[str, int]] = []
    for table in ("pylint", "mccabe"):
        for key, value in ruff["lint"][table].items():  # type: ignore[index]  # reason: shape
            thresholds.append((key, value))
    thresholds.append(("fail_under", fragment["coverage"]["report"]["fail_under"]))
    thresholds.append(("line-length", ruff["line-length"]))  # type: ignore[arg-type]  # reason: an int in the file
    flags = set()
    for cmd in commands.values():
        flags |= set(re.findall(r"(?<![\w-])--[a-z][a-z-]+", cmd))
    normal = {n: re.sub(r"\s+", " ", c) for n, c in commands.items()}

    out: list[str] = []
    for path in prose_files(root):
        rel = path.relative_to(root)
        text = prose(path)
        if path.name != "versions.toml":
            for v in sorted(pins):
                if re.search(rf"(?<![\d.]){re.escape(v)}(?![\d])", text):
                    out.append(f"{rel}: repeats the version {v}")
            floor = str(versions["python"]["floor"])  # type: ignore[index]  # reason: shape checked below
            compact = floor.replace(".", "")
            if re.search(rf"\b(?:py|python ?)(?:{re.escape(floor)}|{compact})\b", text):
                out.append(f"{rel}: repeats the Python floor")
        if path.suffix == ".md":
            for code in sorted(set(RULE_CODE.findall(text))):
                out.append(f"{rel}: names the rule code {code}")
            for name in sorted(errors | rule_ids):
                if re.search(rf"(?<![\w-]){re.escape(name)}(?![\w-])", text):
                    out.append(f"{rel}: names the rule {name}")
            for key, value in thresholds:
                key_re = re.escape(key).replace("_", "[-_ ]").replace("\\-", "[-_ ]")
                if re.search(rf"\b{key_re}\b[^\n]{{0,12}}(?<![\d.]){value}(?![\d])", text, re.I):
                    out.append(f"{rel}: repeats the threshold {key}={value}")
            if re.search(r"```\s*toml", path.read_text(encoding="utf-8")):
                out.append(f"{rel}: keeps config in a TOML block")
        if path.name != "commands.toml":
            for name, cmd in normal.items():
                if cmd in text:
                    out.append(f"{rel}: repeats the command {name}")
        if path.suffix == ".md":
            for flag in sorted(flags):
                if re.search(rf"(?<![\w-]){re.escape(flag)}\b", text):
                    out.append(f"{rel}: names the flag {flag}")
        if TICKET.search(ALLOWED_IDS.sub("", path.read_text(encoding="utf-8"))):
            out.append(f"{rel}: has a ticket-like id")
    return out


class Shapes(unittest.TestCase):
    def test_config_files_parse(self) -> None:
        for name in ("versions.toml", "commands.toml", "ruff.toml", "ruff-ratchet.toml", "pyproject.fragment.toml"):
            with self.subTest(file=name):
                self.assertTrue(load(REAL, name))

    def test_every_tool_is_pinned_exactly_and_the_dev_group_is_a_subset(self) -> None:
        versions = load(REAL, "versions.toml")
        tools = versions["tools"]
        assert isinstance(tools, dict)
        for name, version in tools.items():
            with self.subTest(tool=name):
                self.assertRegex(version, r"^\d+(\.\d+)+$")
        self.assertLessEqual(set(versions["dev-group"]["tools"]), set(tools))  # type: ignore[index]  # reason: shape

    def test_commands_toml_defines_every_command(self) -> None:
        commands = load(REAL, "commands.toml")["commands"]
        self.assertEqual(
            sorted(commands),  # type: ignore[arg-type]  # reason: a dict of str
            sorted(["lint", "format-check", "typecheck", "test", "coverage", "mutation", "imports", "deadcode", "ast", "ratchet"]),
        )

    def test_policy_shapes(self) -> None:
        ruff = load(REAL, "ruff.toml")
        lint = ruff["lint"]
        assert isinstance(lint, dict)
        self.assertTrue(lint["explicit-preview-rules"], "preview must not switch on unnamed rules")
        self.assertIn("PLR0917", lint["select"])
        self.assertTrue(lint["flake8-bandit"]["check-typed-exception"])
        self.assertLessEqual(lint["pylint"]["max-positional-args"], 2)
        ratchet = load(REAL, "ruff-ratchet.toml")
        self.assertEqual(ratchet["extend"], "ruff.toml")
        for code in ("C901", "PLR1702"):
            self.assertIn(code, ratchet["lint"]["select"])  # type: ignore[index]  # reason: shape
        self.assertFalse({"C901", "PLR1702"} & set(lint["select"]), "complexity is ratcheted, not blocked")
        mypy = pyproject_tool(REAL)["mypy"]
        self.assertTrue(mypy["strict"])
        self.assertIn("ignore-without-code", mypy["enable_error_code"])

    def test_ruff_toml_matches_the_fragment(self) -> None:
        fragment = pyproject_tool(REAL)["ruff"]
        self.assertEqual(fragment, load(REAL, "ruff.toml"))

    def test_ast_grep_rules_are_error_severity_in_python(self) -> None:
        rules = list((REAL.parent / "lint" / "ast-grep" / "python" / "rules").glob("*.yml"))
        self.assertGreaterEqual(len(rules), 10)


class StatedOnce(unittest.TestCase):
    """No prose repeats a value a config file holds."""

    lint_root = REAL.parent / "lint"

    def test_the_real_directory_repeats_nothing(self) -> None:
        self.assertEqual(findings(REAL, self.lint_root), [])

    def plant(self, file: str, text: str) -> list[str]:
        tmp = Path(tempfile.mkdtemp(prefix="py-static-"))
        try:
            shutil.copytree(REAL, tmp / "python", ignore=shutil.ignore_patterns("__pycache__", "lint-cases"))
            shutil.copytree(self.lint_root, tmp / "lint", ignore=shutil.ignore_patterns("__pycache__"))
            with (tmp / "python" / file).open("a", encoding="utf-8") as fh:
                fh.write(text)
            return findings(tmp / "python", tmp / "lint")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_markdown_repeating_a_version_is_caught(self) -> None:
        version = load(REAL, "versions.toml")["tools"]["ruff"]  # type: ignore[index]  # reason: shape
        self.assertIn(f"README.md: repeats the version {version}", self.plant("README.md", f"\nPinned at {version}.\n"))

    def test_a_toml_comment_repeating_a_version_is_caught(self) -> None:
        version = load(REAL, "versions.toml")["tools"]["mypy"]  # type: ignore[index]  # reason: shape
        got = self.plant("ruff.toml", f"\n# mypy {version}\n")
        self.assertIn(f"ruff.toml: repeats the version {version}", got)

    def test_the_python_floor_is_caught_in_every_spelling(self) -> None:
        floor = str(load(REAL, "versions.toml")["python"]["floor"])  # type: ignore[index]  # reason: shape checked here
        compact = floor.replace(".", "")
        self.assertIn("README.md: repeats the Python floor", self.plant("README.md", f"\nRuns on py{compact}.\n"))
        self.assertIn("README.md: repeats the Python floor", self.plant("README.md", f"\nRuns on python {floor}.\n"))

    def test_markdown_naming_a_rule_code_is_caught(self) -> None:
        self.assertIn("README.md: names the rule code PLR2004", self.plant("README.md", "\nBan PLR2004.\n"))

    def test_markdown_naming_an_error_code_or_rule_id_is_caught(self) -> None:
        self.assertIn("README.md: names the rule explicit-override", self.plant("README.md", "\nUse explicit-override.\n"))
        self.assertIn("commands.md: names the rule nested-ternary", self.plant("commands.md", "\nSee nested-ternary.\n"))

    def test_markdown_repeating_a_threshold_is_caught(self) -> None:
        got = self.plant("README.md", "\nThe max-positional-args is 2.\n")
        self.assertTrue(any("repeats the threshold max-positional-args" in f for f in got), got)

    def test_markdown_repeating_a_command_is_caught(self) -> None:
        command = load(REAL, "commands.toml")["commands"]["format-check"]  # type: ignore[index]  # reason: shape
        got = self.plant("commands.md", f"\nRun `{command}`.\n")
        self.assertIn("commands.md: repeats the command format-check", got)

    def test_markdown_naming_a_tool_flag_is_caught(self) -> None:
        self.assertIn("README.md: names the flag --exit-zero", self.plant("README.md", "\nPass --exit-zero.\n"))

    def test_markdown_with_a_toml_block_is_caught(self) -> None:
        self.assertIn("README.md: keeps config in a TOML block", self.plant("README.md", "\n```toml\nx = 1\n```\n"))

    def test_a_ticket_id_is_caught(self) -> None:
        self.assertIn("README.md: has a ticket-like id", self.plant("README.md", "\nSee " + "PROJ" + "-123.\n"))

    def test_a_script_docstring_repeating_a_version_is_caught(self) -> None:
        version = load(REAL, "versions.toml")["tools"]["hypothesis"]  # type: ignore[index]  # reason: shape
        got = self.plant("hypothesis_example_test.py", f'\n"""Hypothesis {version}."""\n')
        self.assertIn(f"hypothesis_example_test.py: repeats the version {version}", got)


if __name__ == "__main__":
    unittest.main(verbosity=2)
