"""Tests for .github/actions/verification/verify.py.

Each test builds a real git repository, makes a base commit and a head commit,
and runs the script as the action does. Every rule is shown both catching what
it is for and staying quiet on a change it should allow, so no assertion here
can pass by accident:

    python3 -m unittest discover -s tests/verification -v

Standard library only.
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SCRIPT = os.path.join(ROOT, ".github", "actions", "verification", "verify.py")


class Repo:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "t")
        self.git("config", "commit.gpgsign", "false")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.dir, check=True, capture_output=True, text=True).stdout.strip()

    def write(self, path, text):
        full = os.path.join(self.dir, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w", encoding="utf-8") as f:
            f.write(text)

    def remove(self, path):
        self.git("rm", "-q", path)

    def commit(self, message="c"):
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def run(self, check, base, head, *extra):
        env = {k: v for k, v in os.environ.items() if k not in ("GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY")}
        out_file = os.path.join(self.dir, ".gh_output")
        env["GITHUB_OUTPUT"] = out_file
        p = subprocess.run([sys.executable, SCRIPT, check, "--base", base, "--head", head, *extra],
                           cwd=self.dir, capture_output=True, text=True, env=env)
        outputs = {}
        if os.path.exists(out_file):
            with open(out_file, encoding="utf-8") as f:
                for line in f:
                    k, _, v = line.strip().partition("=")
                    outputs[k] = v
            os.remove(out_file)
        return p.returncode, p.stdout + p.stderr, outputs

    def close(self):
        self.tmp.cleanup()


class Base(unittest.TestCase):
    def setUp(self):
        self.r = Repo()
        self.r.write("src/app.js", "export const add = (a, b) => a + b;\n")
        self.r.write("test/app.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n});\n")
        self.r.write("test/__snapshots__/app.snap", "exports[`render`] = `<p>ok</p>`;\n")
        self.r.write("README.md", "# app\n")
        self.base = self.r.commit("base")

    def tearDown(self):
        self.r.close()

    def tier(self, *extra):
        head = self.r.commit("head")
        code, out, o = self.r.run("risk-tier", self.base, head, *extra)
        self.assertEqual(code, 0, out)
        return o["tier"], out

    def integrity(self, *extra):
        head = self.r.commit("head")
        return self.r.run("test-integrity", self.base, head, *extra)


class RiskTier(Base):
    def test_ordinary_code_and_docs_are_low(self):
        self.r.write("src/app.js", "export const add = (a, b) => b + a;\n")
        self.r.write("README.md", "# app\n\nMore.\n")
        tier, out = self.tier()
        self.assertEqual(tier, "low", out)

    def test_a_new_test_file_is_low(self):
        self.r.write("test/new.test.js", "test('x', () => { assert.ok(true); });\n")
        tier, out = self.tier()
        self.assertEqual(tier, "low", out)

    def test_editing_an_existing_test_is_high_and_names_the_file(self):
        self.r.write("test/app.test.js", "test('adds', () => {});\n")
        tier, out = self.tier()
        self.assertEqual(tier, "high")
        self.assertIn("test/app.test.js", out)
        self.assertIn("changes an existing test", out)

    def test_each_core_rule_makes_it_high(self):
        cases = {
            ".github/workflows/ci.yml": "CI configuration",
            "CLAUDE.md": "agent configuration",
            "package.json": "dependencies",
            "worker/wrangler.jsonc": "deployment and infrastructure",
            "db/migrations/0002_users.sql": "database migrations and schemas",
            "docs/adr/0001-x.md": "architecture decisions",
            "src/auth/login.ts": "authentication, permissions or secrets",
        }
        for path, label in cases.items():
            with self.subTest(path=path):
                r = Repo()
                try:
                    r.write("README.md", "x\n")
                    base = r.commit()
                    r.write(path, "x\n")
                    head = r.commit()
                    code, out, o = r.run("risk-tier", base, head)
                    self.assertEqual((code, o["tier"]), (0, "high"), out)
                    self.assertIn(label, out)
                finally:
                    r.close()

    def test_policy_adds_paths_but_cannot_exempt_core_rules(self):
        self.r.write(".github/verification.json", json.dumps({"high": ["src/billing/*"], "not_high": ["*"]}))
        self.base = self.r.commit("policy")
        self.r.write("src/billing/charge.js", "x\n")
        tier, out = self.tier()
        self.assertEqual(tier, "high")
        self.assertIn("the repository's policy", out)
        # not_high "*" exempts the name rule only: a test edit stays high.
        self.r.write("test/app.test.js", "test('adds', () => {});\n")
        tier, out = self.tier()
        self.assertEqual(tier, "high")

    def test_policy_can_exempt_a_false_name_match(self):
        self.r.write(".github/verification.json", json.dumps({"not_high": ["docs/*"]}))
        self.base = self.r.commit("policy")
        self.r.write("docs/auth.md", "How to sign in.\n")
        tier, out = self.tier()
        self.assertEqual(tier, "low", out)

    def test_a_bad_policy_file_is_refused_not_ignored(self):
        self.r.write(".github/verification.json", json.dumps({"low": ["*"]}))
        head = self.r.commit("bad policy")
        code, out, _ = self.r.run("risk-tier", self.base, head)
        self.assertNotEqual(code, 0)
        self.assertIn("unknown keys", out)

    def test_a_reviewer_can_raise_but_there_is_no_way_to_lower(self):
        self.r.write("README.md", "# app\n\nMore.\n")
        tier, out = self.tier("--raise-to", "high")
        self.assertEqual(tier, "high")
        self.assertIn("raised to high by a reviewer", out)
        head = self.r.commit("again")
        code, out, _ = self.r.run("risk-tier", self.base, head, "--raise-to", "low")
        self.assertNotEqual(code, 0, "there is no --raise-to low")

    def test_renaming_a_test_away_is_high(self):
        self.r.git("mv", "test/app.test.js", "src/app.notatest.js")
        tier, out = self.tier()
        self.assertEqual(tier, "high", out)


class TestIntegrity(Base):
    def test_a_clean_change_has_no_findings(self):
        self.r.write("src/app.js", "export const add = (a, b) => b + a;\n")
        self.r.write("test/app.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n  assert.equal(add(2, 2), 4);\n});\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_skip_and_only_are_found_in_each_language(self):
        lines = {
            "test/a.test.js": "test.skip('adds', () => {});\n",
            "test/b.test.js": "it.only('x', () => {});\n",
            "test/c.test.js": "xit('x', () => {});\n",
            "test/d.test.js": "test('x', { skip: true }, () => {});\n",
            "tests/test_e.py": "@pytest.mark.skip(reason='later')\ndef test_e():\n    pass\n",
            "tests/test_f.py": "@unittest.expectedFailure\ndef test_f(self):\n    pass\n",
            "src/lib_test.go": "func TestX(t *testing.T) { t.Skip(\"later\") }\n",
            "tests/g.rs": "#[test]\n#[ignore]\nfn g() {}\n",
        }
        for path, text in lines.items():
            with self.subTest(path=path):
                self.r.write(path, text)
                code, out, o = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn(path, out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_removed_assertions_are_counted(self):
        self.r.write("test/app.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed and not replaced", out)

    def test_a_deleted_test_file_is_found(self):
        self.r.remove("test/app.test.js")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("an existing test file was deleted", out)

    def test_a_changed_snapshot_is_found_but_a_new_one_is_not(self):
        self.r.write("test/__snapshots__/app.snap", "exports[`render`] = `<p>broken</p>`;\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("snapshot or fixture was changed", out)
        self.base = self.r.git("rev-parse", "HEAD")
        self.r.write("test/__snapshots__/other.snap", "exports[`x`] = `y`;\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_skip_in_a_non_test_file_is_not_a_finding(self):
        self.r.write("src/app.js", "export const opts = { skip: true };\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_shadow_mode_reports_but_passes(self):
        self.r.write("test/app.test.js", "test.skip('adds', () => {});\n")
        code, out, o = self.integrity()
        self.assertEqual(code, 0)
        self.assertNotEqual(o["findings"], "0")
        self.assertIn("::warning", out)
        self.assertIn("shadow", out)


if __name__ == "__main__":
    unittest.main()
