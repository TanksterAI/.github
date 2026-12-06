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
NAME = "authentication, permissions or secrets"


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
                           cwd=self.dir, capture_output=True, text=True, env=env, check=False)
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

    def test_policy_adds_paths(self):
        self.r.write(".github/verification.json", json.dumps({"high": ["src/billing/*"]}))
        self.base = self.r.commit("policy")
        self.r.write("src/billing/charge.js", "x\n")
        tier, out = self.tier()
        self.assertEqual(tier, "high")
        self.assertIn("the repository's policy", out)

    def test_not_high_exempts_the_name_rule_but_never_a_core_rule(self):
        self.r.write(".github/verification.json", json.dumps({"not_high": ["*"]}))
        self.base = self.r.commit("policy")
        # The exemption works where it is meant to: a name-rule path goes low.
        self.r.write("src/tokens/format.js", "x\n")
        tier, out = self.tier()
        self.assertEqual(tier, "low", out)
        # It cannot reach a core rule: each of these stays high for its own reason.
        for path, label in {".env.production": "secrets", "vitest.config.ts": "test-runner configuration",
                            "Dockerfile": "deployment and infrastructure"}.items():
            with self.subTest(path=path):
                self.r.write(path, "x\n")
                tier, out = self.tier()
                self.assertEqual(tier, "high", out)
                self.assertIn(f"`{path}`: {label}", out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_policy_can_exempt_a_false_name_match(self):
        self.r.write(".github/verification.json", json.dumps({"not_high": ["docs/*"]}))
        self.base = self.r.commit("policy")
        self.r.write("docs/auth.md", "How to sign in.\n")
        tier, out = self.tier()
        self.assertEqual(tier, "low", out)

    def test_a_bad_policy_file_in_the_base_is_refused_not_ignored(self):
        self.r.write(".github/verification.json", json.dumps({"low": ["*"]}))
        self.base = self.r.commit("bad policy")
        self.r.write("README.md", "# app\n\nMore.\n")
        head = self.r.commit("head")
        code, out, _ = self.r.run("risk-tier", self.base, head)
        self.assertNotEqual(code, 0)
        self.assertIn("unknown keys", out)

    def test_the_policy_is_read_from_the_base_so_a_pull_request_cannot_exempt_itself(self):
        # The head adds a policy exempting its own auth change: ignored, and the
        # policy file itself is high.
        self.r.write(".github/verification.json", json.dumps({"not_high": ["src/*"]}))
        self.r.write("src/auth/session.ts", "export const ok = true;\n")
        tier, out = self.tier()
        self.assertEqual(tier, "high", out)
        self.assertIn("the verification policy", out)
        self.assertIn("authentication, permissions or secrets", out)

    def test_a_pull_request_that_deletes_the_policy_is_high(self):
        self.r.write(".github/verification.json", json.dumps({"high": ["src/billing/*"]}))
        self.base = self.r.commit("policy")
        self.r.remove(".github/verification.json")
        tier, out = self.tier()
        self.assertEqual(tier, "high", out)
        self.assertIn("the verification policy", out)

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
        self.assertIn("changes an existing test", out)

    def test_names_that_decide_access_are_high(self):
        for path in ["src/authentication.ts", "src/AuthService.ts", "src/hooks/useAuth.ts", "src/oauth2.ts",
                     "src/tokens.ts", "src/password.ts", "src/jwt.ts", "src/rbac.ts",
                     "src/permissions/check.ts"]:
            with self.subTest(path=path):
                self.r.write(path, "x\n")
                tier, out = self.tier()
                self.assertEqual(tier, "high", out)
                self.assertIn(NAME, out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_words_that_only_contain_a_risky_word_stay_low(self):
        for path in ["src/session_timeline.ts", "src/tokenizer.ts", "src/author_card.tsx", "docs/spec/notes.md"]:
            with self.subTest(path=path):
                self.r.write(path, "x\n")
                tier, out = self.tier()
                # tokenizer and session are not names that decide access; author is.
                expected = "high" if "author" in path else "low"
                self.assertEqual(tier, expected, out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_test_runner_and_agent_and_nested_dependency_files_are_high(self):
        cases = {
            "vitest.config.ts": "test-runner configuration",
            "worker/jest.config.js": "test-runner configuration",
            "pytest.ini": "test-runner configuration",
            "setup.cfg": "test-runner configuration",
            "playwright.config.ts": "test-runner configuration",
            "tests/conftest.py": "conftest",
            ".mcp.json": "agent configuration",
            "renovate.json5": "agent configuration",
            ".npmrc": "dependencies",
            "worker/package.json": "dependencies",
            "services/api/requirements-dev.txt": "dependencies",
            ".husky/pre-commit": "CI configuration",
            "tools/release/action.yml": "CI configuration",
            ".env.production": "secrets",
        }
        for path, label in cases.items():
            with self.subTest(path=path):
                self.r.write(path, "x\n")
                tier, out = self.tier()
                self.assertEqual(tier, "high", out)
                self.assertIn(label, out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_a_path_with_glob_characters_is_read_literally(self):
        self.r.write("test/[ab].test.js", "test('x', () => { assert.equal(1, 1); });\n")
        self.r.write("test/a.test.js", "test('a', () => {\n  assert.equal(1, 1);\n  assert.equal(2, 2);\n});\n")
        self.base = self.r.commit("odd names")
        self.r.write("test/[ab].test.js", "test('x', () => { assert.equal(1, 1); });\ntest.skip('y', () => {});\n")
        self.r.write("test/a.test.js", "test('a', () => {\n  assert.equal(1, 1);\n});\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        # Read as a glob, "[ab]" would also match test/a.test.js and pin its lost
        # assertion on the wrong file.
        self.assertIn("- `test/[ab].test.js`: a test switched off", out)
        self.assertIn("- `test/a.test.js`: 1 assertion removed", out)
        self.assertNotIn("- `test/[ab].test.js`: 1 assertion removed", out)
        self.assertEqual(o["findings"], "2", out)

    def test_a_missing_base_is_an_error_not_a_low_tier(self):
        head = self.r.commit("head")
        code, out, o = self.r.run("risk-tier", "0" * 40, head)
        self.assertEqual(code, 2, out)
        self.assertIn("::error", out)
        self.assertNotIn("tier", o)
        self.assertNotIn("Traceback", out)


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
                code, out, _ = self.integrity("--enforce")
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

    def test_more_ways_to_switch_a_test_off_are_found(self):
        lines = {
            "test/a.test.js": "test.skipIf(process.env.CI)('x', () => {});\n",
            "test/b.test.js": "it.runIf(false)('x', () => {});\n",
            "test/c.test.js": "test.concurrent.skip('x', () => {});\n",
            "test/d.test.js": "xit.each([1])('x %i', () => {});\n",
            "test/e.test.js": "test('x', { skip: process.env.CI }, () => {});\n",
            "test/f.test.js": "test\n  .skip('x', () => {});\n",
            "tests/test_g.py": "pytestmark = pytest.mark.slow\n",
            "tests/test_h.py": "from pytest import mark\n@mark.skip\ndef test_h():\n    pass\n",
            "tests/test_i.py": "@pytest.mark.parametrize('x', [pytest.param(1, marks=pytest.mark.xfail)])\ndef test_i(x):\n    pass\n",
            "tests/test_j.py": "def test_j():\n    raise unittest.SkipTest('later')\n",
            "tests/k.rs": "#[test]\n#[cfg_attr(not(feature = \"slow\"), ignore)]\nfn k() {}\n",
            "src/test/java/LTest.java": "@Disabled\nvoid l() {}\n",
        }
        for path, text in lines.items():
            with self.subTest(path=path):
                self.r.write(path, text)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn(path, out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_assertions_that_cannot_fail_are_found(self):
        for text in ["assert True\n", "expect(true).toBe(true);\n", "assert.ok(true);\n", "self.assertTrue(True)\n"]:
            with self.subTest(text=text):
                path = "tests/test_x.py" if "True" in text else "test/x.test.js"
                self.r.write(path, text)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("an assertion that cannot fail", out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_an_early_return_or_block_comment_in_an_existing_test_is_found(self):
        for inserted, what in [("  return;\n", "an early return"), ("/*\n", "a block comment")]:
            with self.subTest(what=what):
                self.r.write("test/app.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n" + inserted +
                             "  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n});\n")
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn(what, out)
                self.r.git("checkout", "-q", self.base, "--", "test/app.test.js")
                self.base = self.r.commit("restore")

    def test_a_removed_test_definition_is_counted_even_with_assertions_kept(self):
        self.r.write("test/two.test.js", "test('a', () => {\n  assert.equal(1, 1);\n});\ntest('b', () => {\n  assert.equal(2, 2);\n});\n")
        self.base = self.r.commit("two tests")
        self.r.write("test/two.test.js", "test('a', () => {\n  assert.equal(1, 1);\n  assert.equal(2, 2);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 test removed or no longer collected", out)

    def test_a_commented_out_assertion_counts_as_removed(self):
        self.r.write("test/app.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n  // assert.equal(add(0, 0), 0);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed", out)

    def test_a_test_moved_where_it_no_longer_runs_is_found(self):
        self.r.git("mv", "test/app.test.js", "src/app.notatest.js")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("no longer run as one", out)

    def test_a_pure_rename_between_test_paths_is_clean(self):
        self.r.git("mv", "test/app.test.js", "test/adding.test.js")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_a_rename_that_also_weakens_the_test_is_found(self):
        self.r.git("mv", "test/app.test.js", "test/adding.test.js")
        self.r.write("test/adding.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n});\ntest.skip('later', () => {});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("test/adding.test.js", out)

    def test_a_rename_that_drops_an_assertion_is_found(self):
        self.r.git("mv", "test/app.test.js", "test/adding.test.js")
        self.r.write("test/adding.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed", out)

    def test_a_removed_line_whose_content_starts_with_a_minus_is_kept(self):
        # Diffed, the removed line reads "--expect(...)": a parser that skips
        # "--" or "---" lines as file headers would lose the assertion.
        self.r.write("test/m.test.js", "test('m', () => {\n-expect(neg(1)).toBe(-1);\n  expect(neg(0)).toBe(0);\n});\n")
        self.base = self.r.commit("minus")
        self.r.write("test/m.test.js", "test('m', () => {\n  expect(neg(0)).toBe(0);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed", out)

    def test_more_test_paths_are_recognised_and_spec_docs_are_not(self):
        for path in ["app/tests.py", "e2e/login.e2e-spec.ts", "src/cart.cy.ts"]:
            with self.subTest(path=path):
                self.r.write(path, "x = 1\n")
                self.base = self.r.commit("add")
                self.r.remove(path)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("an existing test file was deleted", out)
                self.base = self.r.git("rev-parse", "HEAD")
        self.r.write("docs/spec/design.md", "should. do things.\n")
        self.base = self.r.commit("spec doc")
        self.r.write("docs/spec/design.md", "rewritten.\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_annotation_properties_and_summary_are_escaped(self):
        path = "test/a,b:c.test.js"
        self.r.write(path, "test.skip('x', () => {});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("file=test/a%2Cb%3Ac.test.js,", out)

    def test_shadow_mode_reports_but_passes(self):
        self.r.write("test/app.test.js", "test.skip('adds', () => {});\n")
        code, out, o = self.integrity()
        self.assertEqual(code, 0)
        self.assertNotEqual(o["findings"], "0")
        self.assertIn("::warning", out)
        self.assertIn("shadow", out)


if __name__ == "__main__":
    unittest.main()
