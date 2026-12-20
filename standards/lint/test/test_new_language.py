#!/usr/bin/env python3
"""Proves every language under standards/ satisfies every step of the recipe.

    python3 standards/lint/test/test_new_language.py

A language is a standards/<lang>/ directory with a language.toml. Standard
library only.
"""

from __future__ import annotations

import shutil
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path

STANDARDS = Path(__file__).resolve().parents[2]
RECIPE = STANDARDS / "lint" / "new-language.toml"


def steps(recipe: Path = RECIPE) -> list[dict[str, object]]:
    return tomllib.loads(recipe.read_text(encoding="utf-8"))["step"]  # type: ignore[no-any-return]


def languages(root: Path = STANDARDS) -> list[Path]:
    return sorted(p.parent for p in root.glob("*/language.toml"))


def problems(language: Path, root: Path = STANDARDS) -> list[str]:
    """What stops a language from satisfying the recipe; empty when it does."""
    found: list[str] = []
    mapping = tomllib.loads((language / "language.toml").read_text(encoding="utf-8"))
    ids = [str(step["id"]) for step in steps(root / "lint" / "new-language.toml")]
    for step_id in ids:
        if step_id not in mapping:
            found.append(f"step {step_id} is not mapped")
            continue
        value = mapping[step_id]
        if isinstance(value, dict):
            if not str(value.get("na", "")).strip():
                found.append(f"step {step_id} is not applicable but gives no reason")
            continue
        if not value:
            found.append(f"step {step_id} maps to no file")
        for item in value:
            base = root.parent if str(item).startswith("repo:") else language
            path = base / str(item).removeprefix("repo:")
            if not path.exists():
                found.append(f"step {step_id}: {item} does not exist")
    found += [f"{key} is not a step of the recipe" for key in mapping if key not in ids]
    return found


class Recipe(unittest.TestCase):
    def test_the_recipe_names_every_step_once_with_a_sentence(self) -> None:
        listed = steps()
        ids = [str(s["id"]) for s in listed]
        self.assertEqual(len(ids), len(set(ids)))
        for step in listed:
            self.assertTrue(str(step.get("what", "")).strip().endswith("."), step["id"])

    def test_the_recipe_covers_the_required_checklist(self) -> None:
        wanted = {
            "formatter", "linter", "typecheck", "tests", "property-tests", "mutation", "import-rules",
            "commands-file", "versions-file", "ast-grep-rules", "template-stub", "sync-manifest",
        }  # fmt: skip
        self.assertEqual(sorted(wanted - {str(s["id"]) for s in steps()}), [])

    def test_there_is_at_least_one_language(self) -> None:
        self.assertTrue(languages())

    def test_every_language_satisfies_every_step(self) -> None:
        for language in languages():
            with self.subTest(language.name):
                self.assertEqual(problems(language), [])

    def test_the_commands_file_of_every_language_is_a_flat_commands_table(self) -> None:
        for language in languages():
            with self.subTest(language.name):
                table = tomllib.loads((language / "commands.toml").read_text(encoding="utf-8"))
                self.assertEqual(list(table), ["commands"])
                self.assertTrue(all(isinstance(v, str) for v in table["commands"].values()))

    def test_every_language_has_ast_grep_rules_under_the_shared_directory(self) -> None:
        for language in languages():
            with self.subTest(language.name):
                self.assertTrue((STANDARDS / "lint" / "ast-grep" / language.name / "sgconfig.yml").exists())

    def test_a_language_that_skips_a_step_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "standards"
            shutil.copytree(STANDARDS, root, ignore=shutil.ignore_patterns("lint-cases", "__pycache__", "test"))
            lang = root / "go"
            text = (lang / "language.toml").read_text(encoding="utf-8")
            (lang / "language.toml").write_text(text.replace("mutation = [\".gremlins.yaml\"]\n", ""), encoding="utf-8")
            self.assertIn("step mutation is not mapped", problems(lang, root))

    def test_a_mapped_file_that_does_not_exist_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "standards"
            shutil.copytree(STANDARDS, root, ignore=shutil.ignore_patterns("lint-cases", "__pycache__", "test"))
            lang = root / "go"
            (lang / ".gremlins.yaml").unlink()
            self.assertTrue(any("does not exist" in p for p in problems(lang, root)))

    def test_a_step_marked_not_applicable_needs_a_reason(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "standards"
            shutil.copytree(STANDARDS, root, ignore=shutil.ignore_patterns("lint-cases", "__pycache__", "test"))
            lang = root / "go"
            text = (lang / "language.toml").read_text(encoding="utf-8")
            (lang / "language.toml").write_text(text.replace('{ na = "lands with the sync change" }', '{ na = "" }'), encoding="utf-8")
            self.assertIn("step sync-manifest is not applicable but gives no reason", problems(lang, root))


if __name__ == "__main__":
    sys.exit(0 if unittest.main(exit=False).result.wasSuccessful() else 1)
