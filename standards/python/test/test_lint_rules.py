#!/usr/bin/env python3
"""Proves every Python lint rule fires on a bad sample and stays quiet on a good one.

Runs the real pinned tools (Ruff, mypy, import-linter, vulture, ast-grep) from
versions.toml, installed by uv into a temporary virtual environment, against the
samples in test/lint-cases. Standard library only.

    python3 standards/python/test/test_lint_rules.py
    REQUIRE_ALL=1 python3 standards/python/test/test_lint_rules.py   # a missing uv is a failure

STD_PY_DIR points the tests at another copy of standards/python (for example an
older checkout), to show the tests fail on code that lacks the rules.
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
STD = Path(os.environ.get("STD_PY_DIR", NEW_STD)).resolve()
LINT = NEW_STD.parent / "lint"
CASES = HERE / "lint-cases"

# Families that the base set already covers: they need no sample of their own.
BASE_FAMILIES = {"E", "F", "W", "I", "UP", "B", "SIM", "RUF", "S", "PT", "C4"}

ENV: dict[str, str] = {}
TMP: Path
VENV: Path


def sh(
    argv: list[str], cwd: Path, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    full = {**os.environ, **ENV, **(env or {})}
    full.pop("VIRTUAL_ENV", None)
    return subprocess.run(argv, cwd=cwd, env=full, capture_output=True, text=True, check=False)


def write_pyproject(dest: Path) -> None:
    """The standard fragment and the repo-owned seed together, as a repo would have them."""
    fragment = (STD / "pyproject.fragment.toml").read_text(encoding="utf-8")
    repo = (STD / "pyproject.repo.toml").read_text(encoding="utf-8")
    dest.write_text(fragment + "\n" + repo, encoding="utf-8")


def tool(name: str) -> str:
    return str(VENV / "bin" / name)


def versions() -> dict[str, object]:
    return tomllib.loads((STD / "versions.toml").read_text(encoding="utf-8"))


def setUpModule() -> None:  # noqa: N802  # reason: the name unittest looks for
    global TMP, VENV
    if shutil.which("uv") is None:
        if os.environ.get("REQUIRE_ALL") == "1":
            raise RuntimeError("uv is not installed and REQUIRE_ALL=1")
        raise unittest.SkipTest("uv is not on PATH")
    TMP = Path(tempfile.mkdtemp(prefix="py-lint-"))
    VENV = TMP / "venv"
    pins = versions()["tools"]
    names = versions()["dev-group"]["tools"]  # type: ignore[index]  # reason: shape checked by test_static
    assert isinstance(pins, dict)
    specs = [f"{n}=={pins[n]}" for n in names]  # type: ignore[attr-defined]  # reason: names is a list of str
    for argv in (
        ["uv", "venv", "-q", str(VENV)],
        [
            "uv",
            "pip",
            "install",
            "-q",
            "--python",
            str(VENV / "bin" / "python"),
            *specs,
            "typing_extensions",
        ],
    ):
        r = sh(argv, TMP)
        if r.returncode != 0:
            raise RuntimeError(f"{argv}\n{r.stdout}{r.stderr}")


def tearDownModule() -> None:  # noqa: N802  # reason: the name unittest looks for
    if os.environ.get("STD_PY_KEEP"):
        sys.stderr.write(f"kept {TMP}\n")
    else:
        shutil.rmtree(TMP, ignore_errors=True)


def stage(name: str, src: Path) -> Path:
    d = TMP / name
    if d.exists():
        shutil.rmtree(d)
    shutil.copytree(src, d)
    return d


def case_files(kind: str) -> tuple[list[Path], list[Path]]:
    root = CASES / kind
    bad = sorted(p for p in root.rglob("bad_*.py"))
    good = sorted(p for p in root.rglob("good_*.py"))
    return bad, good


def case_target(path: Path, prefix: str) -> str:
    """bad_ERA001.py -> ERA001; bad_ignore-needs-reason-noqa.py -> ignore-needs-reason."""
    stem = path.stem[len(prefix) :].split("--")[0]
    return re.sub(r"-(?:noqa|call|codeless|codeless-colon|nosec|pylint|pragma|ast-grep|import|alias|unittest|param)$", "", stem)


class RuffRules(unittest.TestCase):
    config: Path
    findings: dict[str, set[str]]

    @classmethod
    def setUpClass(cls) -> None:
        d = stage("ruff", CASES / "ruff")
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        r = sh([tool("ruff"), "check", "--output-format", "json", "--no-cache", "."], d)
        assert r.returncode in (0, 1), r.stdout + r.stderr
        cls.findings = {}
        for item in json.loads(r.stdout):
            name = Path(item["filename"]).name
            cls.findings.setdefault(name, set()).add(item["code"])

    def test_every_bad_sample_fires_its_rule(self) -> None:
        bad, _ = case_files("ruff")
        self.assertGreaterEqual(len(bad), 20)
        for path in bad:
            with self.subTest(sample=path.name):
                code = case_target(path, "bad_")
                self.assertIn(code, self.findings.get(path.name, set()))

    def test_every_good_sample_is_clean_under_the_whole_config(self) -> None:
        _, good = case_files("ruff")
        self.assertGreaterEqual(len(good), 10)
        for path in good:
            with self.subTest(sample=path.name):
                self.assertEqual(self.findings.get(path.name, set()), set())

    def test_every_selected_rule_has_a_bad_sample(self) -> None:
        cfg = tomllib.loads((STD / "ruff.toml").read_text(encoding="utf-8"))
        selected = cfg["lint"]["select"]
        bad = {case_target(p, "bad_") for p in case_files("ruff")[0]}
        for entry in selected:
            with self.subTest(selected=entry):
                if re.fullmatch(r"[A-Z]+\d{3}", entry):
                    self.assertIn(entry, bad)
                elif entry not in BASE_FAMILIES:
                    self.assertTrue(any(code.startswith(entry) for code in bad), entry)

    def test_the_fragment_gives_the_same_findings_as_ruff_toml(self) -> None:
        d = stage("ruff-frag", CASES / "ruff")
        write_pyproject(d / "pyproject.toml")
        r = sh([tool("ruff"), "check", "--output-format", "json", "--no-cache", "."], d)
        got: dict[str, set[str]] = {}
        for item in json.loads(r.stdout):
            got.setdefault(Path(item["filename"]).name, set()).add(item["code"])
        self.assertEqual(got, self.findings)

    def test_tests_may_assert_and_compare_to_literals_but_source_may_not(self) -> None:
        d = TMP / "ruff-scope"
        (d / "tests").mkdir(parents=True, exist_ok=True)
        (d / "src").mkdir(exist_ok=True)
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        body = "def f(x: int) -> bool:\n    assert x\n    return x == 42\n"
        (d / "tests" / "test_x.py").write_text(body, encoding="utf-8")
        (d / "src" / "x.py").write_text(body, encoding="utf-8")
        r = sh([tool("ruff"), "check", "--no-cache", "--output-format", "concise", "."], d)
        self.assertIn("src/x.py", r.stdout)
        self.assertNotIn("tests/test_x.py", r.stdout)
        found = json.loads(
            sh([tool("ruff"), "check", "--no-cache", "--output-format", "json", "src"], d).stdout
        )
        self.assertIn("PLR2004", {item["code"] for item in found})

    def test_each_way_round_the_runner_is_reported(self) -> None:
        ways = [
            *(f"from anyio import {n}" for n in ("run_process", "open_process")),
            *(f"from posix import {n}" for n in ("system", "execv", "execve", "posix_spawn")),
            "from posix import posix_spawnp",
            *(f"from nt import {n}" for n in ("system", "execv", "execve", "spawnv", "spawnve")),
            "from nt import startfile",
            *(f"from tankster_exec import {n}" for n in ("subprocess", "os", "shutil", "_wait")),
            "import tankster_exec; tankster_exec.subprocess.run([])",
            "import tankster_exec; tankster_exec.os.system('x')",
            "import tankster_exec; tankster_exec.shutil.os.system('x')",
        ]
        d = TMP / "ruff-ways"
        d.mkdir(exist_ok=True)
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        for i, way in enumerate(ways):
            (d / f"way{i}.py").write_text(way + "\n", encoding="utf-8")
        r = sh([tool("ruff"), "check", "--no-cache", "--output-format", "json", "."], d)
        found = {Path(i["filename"]).name for i in json.loads(r.stdout) if i["code"] == "TID251"}
        for i, way in enumerate(ways):
            with self.subTest(way=way):
                self.assertIn(f"way{i}.py", found)

    def test_preview_rules_run_only_when_named(self) -> None:
        d = TMP / "ruff-preview"
        d.mkdir(exist_ok=True)
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        (d / "m.py").write_text("def f(a: int) -> int:\n    return a  # fine\n", encoding="utf-8")
        shown = sh([tool("ruff"), "check", "--no-cache", "--show-settings", "m.py"], d).stdout
        self.assertIn("explicit_preview_rules = true", shown)


class RunnerInARepository(unittest.TestCase):
    def test_dead_code_is_quiet_where_only_one_tool_is_used(self) -> None:
        d = TMP / "exec-vulture"
        shutil.rmtree(d, ignore_errors=True)
        (d / "tankster_exec").mkdir(parents=True)
        shutil.copy(STD / "tankster_exec.py", d / "tankster_exec" / "__init__.py")
        (d / "app.py").write_text(
            "from tankster_exec import Tool, run\n\n"
            'print(run(Tool.FFPROBE, ["-version"], timeout=60).stdout)\n',
            encoding="utf-8",
        )
        r = sh([tool("vulture"), "tankster_exec", "app.py", "--min-confidence", "60"], d)
        self.assertEqual((r.returncode, r.stdout), (0, ""))

    def test_the_runner_passes_the_type_check_a_repository_holds_it_to(self) -> None:
        d = TMP / "exec-mypy"
        shutil.rmtree(d, ignore_errors=True)
        (d / "tankster_exec").mkdir(parents=True)
        shutil.copy(STD / "tankster_exec.py", d / "tankster_exec" / "__init__.py")
        seed = (STD / "pyproject.repo.toml").read_text(encoding="utf-8")
        fragment = (STD / "pyproject.fragment.toml").read_text(encoding="utf-8")
        (d / "pyproject.toml").write_text(f'[project]\nname = "x"\n\n{seed}\n{fragment}', encoding="utf-8")
        r = sh([tool("mypy"), "--cache-dir=/dev/null", "tankster_exec"], d)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


class RatchetRules(unittest.TestCase):
    def test_complexity_and_nesting_are_measured_not_blocked(self) -> None:
        d = TMP / "ratchet-rules"
        d.mkdir(exist_ok=True)
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        shutil.copy(STD / "ruff-ratchet.toml", d / "ruff-ratchet.toml")
        deep = (
            "def deep(n: int) -> int:\n"
            "    for a in range(n):\n        for b in range(n):\n            for c in range(n):\n"
            "                for e in range(n):\n                    if e:\n                        return a + b + c\n"
            "    return 0\n"
        )
        (d / "deep.py").write_text(deep, encoding="utf-8")
        (d / "branchy.py").write_text(
            "def f(x: int) -> int:\n"
            + "".join(f"    if x == {i}:\n        return {i}\n" for i in range(13))
            + "    return 0\n",
            encoding="utf-8",
        )
        (d / "long.py").write_text(
            "def g() -> None:\n" + "".join(f"    a{i} = {i}\n" for i in range(51)), encoding="utf-8"
        )
        main = sh(
            [
                tool("ruff"),
                "check",
                "--no-cache",
                "--output-format",
                "json",
                "--config",
                "ruff.toml",
                ".",
            ],
            d,
        )
        main_codes = {i["code"] for i in json.loads(main.stdout)}
        self.assertFalse(main_codes & {"C901", "PLR0911", "PLR0912", "PLR0915", "PLR1702"}, main_codes)
        ratchet = sh(
            [
                tool("ruff"),
                "check",
                "--no-cache",
                "--output-format",
                "json",
                "--config",
                "ruff-ratchet.toml",
                ".",
            ],
            d,
        )
        codes = {i["code"] for i in json.loads(ratchet.stdout)}
        self.assertEqual(codes, {"C901", "PLR0911", "PLR0912", "PLR0915", "PLR1702"})

    def test_extending_the_pyproject_form_works_too(self) -> None:
        d = TMP / "ratchet-pyproject"
        d.mkdir(exist_ok=True)
        write_pyproject(d / "pyproject.toml")
        text = (
            (STD / "ruff-ratchet.toml")
            .read_text(encoding="utf-8")
            .replace('extend = "ruff.toml"', 'extend = "pyproject.toml"')
        )
        (d / "ruff-ratchet.toml").write_text(text, encoding="utf-8")
        (d / "m.py").write_text(
            "def f(x: int) -> int:\n"
            + "".join(f"    if x == {i}:\n        return {i}\n" for i in range(12))
            + "    return 0\n",
            encoding="utf-8",
        )
        r = sh(
            [
                tool("ruff"),
                "check",
                "--no-cache",
                "--output-format",
                "json",
                "--config",
                "ruff-ratchet.toml",
                ".",
            ],
            d,
        )
        self.assertIn("C901", {i["code"] for i in json.loads(r.stdout)})


class MypyRules(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.dir = stage("mypy", CASES / "mypy")
        write_pyproject(cls.dir / "pyproject.toml")

    def codes(self, name: str) -> tuple[int, set[str]]:
        r = sh([tool("mypy"), "--no-incremental", "--cache-dir=/dev/null", name], self.dir)
        return r.returncode, set(re.findall(r"\[([a-z-]+)\]$", r.stdout, re.M))

    def test_every_bad_sample_fails_with_its_error_code(self) -> None:
        bad, _ = case_files("mypy")
        self.assertGreaterEqual(len(bad), 8)
        for path in bad:
            with self.subTest(sample=path.name):
                rc, codes = self.codes(path.name)
                self.assertEqual(rc, 1)
                self.assertIn(case_target(path, "bad_"), codes)

    def test_every_good_sample_passes_strict(self) -> None:
        _, good = case_files("mypy")
        self.assertTrue(good)
        for path in good:
            with self.subTest(sample=path.name):
                rc, codes = self.codes(path.name)
                self.assertEqual((rc, codes), (0, set()))

    def test_every_enabled_error_code_has_a_bad_sample(self) -> None:
        # mypy's table lives in the repo-owned seed since the pyproject split
        enabled = tomllib.loads((STD / "pyproject.repo.toml").read_text(encoding="utf-8"))[
            "tool"
        ]["mypy"]["enable_error_code"]
        bad = {case_target(p, "bad_") for p in case_files("mypy")[0]}
        for code in enabled:
            with self.subTest(code=code):
                self.assertIn(code, bad)


class AstGrepRules(unittest.TestCase):
    findings: dict[str, set[str]]

    @classmethod
    def setUpClass(cls) -> None:
        d = stage("ast", CASES / "ast-grep")
        shutil.copytree(LINT / "ast-grep" / "python" / "rules", d / "rules")
        shutil.copy(LINT / "ast-grep" / "python" / "sgconfig.yml", d / "sgconfig.yml")
        r = sh([tool("ast-grep"), "scan", "--json=compact", "."], d)
        assert r.returncode in (0, 1), r.stdout + r.stderr
        cls.findings = {}
        for item in json.loads(r.stdout or "[]"):
            rel = str(Path(item["file"]))
            cls.findings.setdefault(rel, set()).add(item["ruleId"])
        cls.dir = d

    def rel(self, path: Path) -> str:
        return str(path.relative_to(CASES / "ast-grep"))

    def test_every_bad_sample_fires_its_rule(self) -> None:
        bad, _ = case_files("ast-grep")
        for path in bad:
            with self.subTest(sample=self.rel(path)):
                self.assertIn(case_target(path, "bad_"), self.findings.get(self.rel(path), set()))

    def test_every_line_of_a_multi_case_sample_fires(self) -> None:
        """One firing line would otherwise hide the rest of the sample."""
        expected = {
            "bad_comment-ticket-id--each.py": 9,
            "bad_comment-banner--each.py": 2,
            "bad_ignore-needs-reason--each.py": 25,
            "bad_except-swallowed--each.py": 7,
            "bad_cast-any--each.py": 7,
            "bad_mypy-inline-config--each.py": 4,
            "bad_nested-ternary--each.py": 3,
            "bad_suppress-blind--each.py": 5,
            "tests/bad_hypothesis-settings-in-profiles--each.py": 2,
            "tests/bad_pytest-skip-banned--each.py": 23,
            "tests/bad_test-sleep--each.py": 9,
            "tests/bad_test-unseeded-random--each.py": 13,
            "tests/bad_test-wall-clock--each.py": 11,
            "tests/bad_test-without-assert--each.py": 5,
        }
        shipped = {self.rel(p) for p in case_files("ast-grep")[0] if p.stem.endswith("--each")}
        self.assertEqual(shipped, set(expected))
        for name, count in expected.items():
            rule = case_target(CASES / "ast-grep" / name, "bad_")
            with self.subTest(sample=name):
                r = sh([tool("ast-grep"), "scan", "--json=compact", name], self.dir)
                lines = {
                    i["range"]["start"]["line"]
                    for i in json.loads(r.stdout or "[]")
                    if i["ruleId"] == rule
                }
                self.assertEqual(len(lines), count, sorted(lines))

    def test_the_comment_rules_match_the_go_definitions(self) -> None:
        for name in ("comment-banner", "comment-ticket-id"):
            with self.subTest(rule=name):
                rules = [
                    (LINT / "ast-grep" / lang / "rules" / f"{name}.yml")
                    .read_text(encoding="utf-8")
                    .split("\nrule:\n", 1)[1]
                    for lang in ("go", "python")
                ]
                self.assertEqual(*rules)

    def test_every_good_sample_does_not_fire_its_rule(self) -> None:
        _, good = case_files("ast-grep")
        for path in good:
            with self.subTest(sample=self.rel(path)):
                self.assertNotIn(
                    case_target(path, "good_"), self.findings.get(self.rel(path), set())
                )

    def test_the_good_samples_pass_ruff_too(self) -> None:
        """What one tool asks for, the other must not refuse."""
        d = stage("ast-good", CASES / "ast-grep")
        for path in [*d.rglob("bad_*.py")]:
            path.unlink()
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        argv = [tool("ruff"), "check", "--no-cache", "--output-format", "json", "."]
        found = [
            (Path(i["filename"]).name, i["code"], i["location"]["row"])
            for i in json.loads(sh(argv, d).stdout)
            # The catalogue of marker forms silences nothing real, so its markers are unused.
            if (Path(i["filename"]).name, i["code"])
            != ("good_ignore-needs-reason--forms.py", "RUF100")
        ]
        self.assertEqual(found, [])

    def test_every_good_sample_passes_strict_mypy_and_an_override_works(self) -> None:
        d = TMP / "mypy-good"
        shutil.rmtree(d, ignore_errors=True)
        d.mkdir()
        write_pyproject(d / "pyproject.toml")
        with (d / "pyproject.toml").open("a", encoding="utf-8") as handle:
            handle.write(
                "\n# reason: generated\n[[tool.mypy.overrides]]\n"
                'module = "generated"\nignore_errors = true\n'
            )
        names = ["generated.py"]
        (d / "generated.py").write_text('x: int = "a"\n', encoding="utf-8")
        for path in case_files("ast-grep")[1]:
            names.append(path.name.replace("-", "_"))
            shutil.copy(path, d / names[-1])
        argv = [tool("mypy"), "--cache-dir=/dev/null"]
        r = sh([*argv, *names], d)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn(f"{len(names)} source files", r.stdout)
        shutil.copy(CASES / "ast-grep" / "bad_mypy-inline-config.py", d / "inline.py")
        r = sh([*argv, "inline.py"], d)
        self.assertIn("Unrecognized option", r.stdout, "mypy now takes a reason: lift the ban")

    def test_ruff_rewrites_a_blind_handler_into_what_suppress_blind_bans(self) -> None:
        d = stage("blind", LINT / "ast-grep" / "python")
        shutil.copy(STD / "ruff.toml", d / "ruff.toml")
        code = d / "a.py"
        code.write_text(
            'try:\n    int("x")\nexcept Exception:\n    pass\n', encoding="utf-8"
        )
        sh([tool("ruff"), "check", "--no-cache", "--fix", "--unsafe-fixes", "a.py"], d)
        self.assertIn("suppress(Exception)", code.read_text(encoding="utf-8"))
        r = sh([tool("ast-grep"), "scan", "--json=compact", "a.py"], d)
        self.assertIn("suppress-blind", {i["ruleId"] for i in json.loads(r.stdout)})

    def test_every_rule_has_a_bad_and_a_good_sample(self) -> None:
        ids = {p.stem for p in (LINT / "ast-grep" / "python" / "rules").glob("*.yml")}
        bad, good = case_files("ast-grep")
        for rid in ids:
            with self.subTest(rule=rid):
                self.assertIn(rid, {case_target(p, "bad_") for p in bad})
                self.assertIn(rid, {case_target(p, "good_") for p in good})

    def test_rule_file_name_is_the_rule_id_and_language_is_python(self) -> None:
        for path in (LINT / "ast-grep" / "python" / "rules").glob("*.yml"):
            text = path.read_text(encoding="utf-8")
            with self.subTest(rule=path.name):
                self.assertRegex(text, rf"(?m)^id: {re.escape(path.stem)}$")
                self.assertRegex(text, r"(?m)^language: python$")
                self.assertRegex(text, r"(?m)^severity: error$")

    def test_test_rules_do_not_touch_source_files(self) -> None:
        d = TMP / "ast-scope"
        (d / "src").mkdir(parents=True, exist_ok=True)
        shutil.copytree(LINT / "ast-grep" / "python" / "rules", d / "rules", dirs_exist_ok=True)
        shutil.copy(LINT / "ast-grep" / "python" / "sgconfig.yml", d / "sgconfig.yml")
        (d / "src" / "retry.py").write_text(
            "import time\n\n\ndef wait() -> None:\n    time.sleep(1)\n", encoding="utf-8"
        )
        r = sh([tool("ast-grep"), "scan", "--json=compact", "src"], d)
        self.assertEqual(json.loads(r.stdout or "[]"), [])


class ImportContracts(unittest.TestCase):
    def project(self, name: str, files: dict[str, str]) -> Path:
        d = TMP / name
        if d.exists():
            shutil.rmtree(d)
        base = {
            "src/demo/__init__.py": "",
            "src/demo/api/__init__.py": "",
            "src/demo/service/__init__.py": "",
            "src/demo/domain/__init__.py": "",
            "src/demo/domain/rules.py": "def double(x: int) -> int:\n    return x * 2\n",
            "src/demo/service/use.py": "from demo.domain.rules import double\n\n\ndef run(x: int) -> int:\n    return double(x)\n",
            "src/demo/api/view.py": "from demo.service.use import run\n\n\ndef show(x: int) -> int:\n    return run(x)\n",
        }
        base.update(files)
        for rel, text in base.items():
            p = d / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
        write_pyproject(d / "pyproject.toml")
        text = (d / "pyproject.toml").read_text(encoding="utf-8").replace("your_package", "demo")
        (d / "pyproject.toml").write_text(text, encoding="utf-8")
        return d

    def check(self, d: Path) -> subprocess.CompletedProcess[str]:
        return sh([tool("lint-imports")], d, {"PYTHONPATH": "src"})

    def test_a_clean_layered_project_keeps_every_contract(self) -> None:
        r = self.check(self.project("il-good", {}))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("0 broken", r.stdout)

    def test_a_lower_layer_importing_a_higher_one_breaks_the_layers_contract(self) -> None:
        d = self.project(
            "il-layers",
            {
                "src/demo/domain/rules.py": "from demo.api.view import show\n\n\ndef double(x: int) -> int:\n    return show(x)\n"
            },
        )
        r = self.check(d)
        self.assertEqual(r.returncode, 1)
        self.assertIn("Layers", r.stdout)

    def test_the_domain_importing_a_framework_breaks_the_forbidden_contract(self) -> None:
        d = self.project(
            "il-forbidden",
            {
                "src/demo/domain/rules.py": "import requests\n\n\ndef double(x: int) -> int:\n    return x * len(str(requests))\n"
            },
        )
        r = self.check(d)
        self.assertEqual(r.returncode, 1)
        self.assertIn("framework", r.stdout)

    def test_a_deep_import_of_a_private_module_breaks_the_private_modules_contract(self) -> None:
        files = {
            "src/demo/domain/_impl.py": "def secret() -> int:\n    return 1\n",
            "src/demo/api/view.py": "from demo.domain._impl import secret\n\n\ndef show() -> int:\n    return secret()\n",
        }
        r = self.check(self.project("il-private", files))
        self.assertEqual(r.returncode, 1)
        self.assertIn("No deep imports", r.stdout)

    def test_importing_through_the_package_public_api_is_allowed(self) -> None:
        files = {
            "src/demo/domain/_impl.py": "def secret() -> int:\n    return 1\n",
            "src/demo/domain/__init__.py": "from demo.domain._impl import secret\n\n__all__ = ['secret']\n",
            "src/demo/api/view.py": "from demo.domain import secret\n\n\ndef show() -> int:\n    return secret()\n",
        }
        r = self.check(self.project("il-public", files))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_sibling_packages_in_a_cycle_break_the_acyclic_contract(self) -> None:
        files = {
            "src/demo/a/__init__.py": "",
            "src/demo/b/__init__.py": "",
            "src/demo/a/x.py": "from demo.b.y import g\n\n\ndef f() -> int:\n    return g()\n",
            "src/demo/b/y.py": "def g() -> int:\n    from demo.a.x import f\n\n    return f()\n",
        }
        r = self.check(self.project("il-cycle", files))
        self.assertEqual(r.returncode, 1)
        self.assertIn("Sibling", r.stdout)


class DeadCode(unittest.TestCase):
    def project(self, name: str, source: str, tests: str) -> Path:
        d = TMP / name
        if d.exists():
            shutil.rmtree(d)
        (d / "src").mkdir(parents=True)
        (d / "tests").mkdir()
        (d / "src" / "mod.py").write_text(source, encoding="utf-8")
        (d / "tests" / "test_mod.py").write_text(tests, encoding="utf-8")
        write_pyproject(d / "pyproject.toml")
        return d

    def test_an_unused_function_is_found(self) -> None:
        d = self.project(
            "dead-bad",
            "def used() -> int:\n    return 1\n\n\ndef forgotten() -> int:\n    return 2\n",
            "from mod import used\n\n\ndef test_used() -> None:\n    assert used() == 1\n",
        )
        r = sh([tool("vulture")], d)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("forgotten", r.stdout)

    def test_code_a_test_reaches_is_not_dead(self) -> None:
        d = self.project(
            "dead-good",
            "def used() -> int:\n    return 1\n",
            "from mod import used\n\n\ndef test_used() -> None:\n    assert used() == 1\n",
        )
        r = sh([tool("vulture")], d)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


class DogfoodOnShippedFiles(unittest.TestCase):
    def test_the_shipped_python_files_pass_the_shipped_rules(self) -> None:
        d = TMP / "dogfood"
        if d.exists():
            shutil.rmtree(d)
        d.mkdir()
        shutil.copy(NEW_STD / "ruff.toml", d / "ruff.toml")
        files = [
            NEW_STD / "mutmut-diff.py",
            NEW_STD / "hypothesis_example_test.py",
            NEW_STD / "hypothesis_conftest.py",
            LINT / "ratchet.py",
        ]
        for f in files:
            shutil.copy(f, d / f.name)
        r = sh([tool("ruff"), "check", "--no-cache", "--output-format", "concise", "."], d)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        sg = LINT / "ast-grep" / "python"
        shutil.copytree(sg / "rules", d / "rules")
        shutil.copy(sg / "sgconfig.yml", d / "sgconfig.yml")
        r = sh([tool("ast-grep"), "scan", "--json=compact", "."], d)
        found = [
            (i["file"], i["ruleId"])
            for i in json.loads(r.stdout or "[]")
            if not i["file"].startswith("rules")
        ]
        self.assertEqual(found, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
