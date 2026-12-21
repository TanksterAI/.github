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
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SCRIPT = os.path.join(ROOT, ".github", "actions", "verification", "verify.py")
NAME = "authentication, permissions or secrets"


# Variables that point git at another repository: a suite run inside a git
# hook or another git command must not touch that repository.
GIT_LOCATION = ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
                "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES")


def clean_env():
    return {k: v for k, v in os.environ.items() if k not in GIT_LOCATION}


class Repo:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "t")
        self.git("config", "commit.gpgsign", "false")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.dir, check=True, capture_output=True, text=True,
                              env=clean_env()).stdout.strip()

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

    def run(self, check, base, head, *extra, summary=None):
        env = {k: v for k, v in clean_env().items() if k not in ("GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY")}
        if summary:
            env["GITHUB_STEP_SUMMARY"] = summary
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

    def test_auth_after_an_acronym_is_high_and_key_files_can_be_exempted(self):
        for path in ["src/APIAuth.ts", "src/HTTPAuth.ts", "src/LDAPAuth.ts", "locales/en.key", "src/api_keys.py",
                     "src/apiKey.ts", "src/accessControl.ts", "src/mfa/verify.ts", "src/authorization.py", "src/authorize.ts",
                     "src/Authorizer.ts", "src/hooks/useAuthorization.ts", "src/reauth.ts", "src/2fa.ts", "src/otp/verify.ts",
                     "src/roles.ts", "src/totp.ts", "src/two_factor.py",
                     # An uppercase letter ends a stem that must end a word.
                     "src/apiKeyStore.ts", "src/mfaStore.ts", "src/mfaCode.ts", "src/totpClient.ts", "src/2faCodes.ts"]:
            with self.subTest(path=path):
                self.r.write(path, "x\n")
                tier, out = self.tier()
                self.assertEqual(tier, "high", out)
                self.assertIn(NAME, out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")
        self.r.write(".github/verification.json", json.dumps({"not_high": ["locales/*"]}))
        self.base = self.r.commit("policy")
        self.r.write("locales/en.key", "x\n")
        tier, out = self.tier()
        self.assertEqual(tier, "low", out)

    def test_words_that_only_contain_a_risky_word_stay_low(self):
        for path in ["src/session_timeline.ts", "src/tokenizer.ts", "src/author_card.tsx", "docs/spec/notes.md",
                     "src/designer.ts", "src/assignIn.ts", "src/avoidCollision.ts", "src/voidCallback.ts",
                     "src/hooks/useAuthor.ts", "docs/secretary.md", "src/iter.rs", "src/authors.ts", "src/authorship.ts",
                     "src/authorStore.ts", "src/totpage.ts", "src/footprint.ts", "src/controllers.ts", "src/mfac.ts"]:
            with self.subTest(path=path):
                self.r.write(path, "x\n")
                tier, out = self.tier()
                self.assertEqual(tier, "low", out)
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
            ".gitattributes": "repository attributes",
            ".gitmodules": "repository attributes",
            "pom.xml": "dependencies",
            "app/build.gradle.kts": "dependencies",
            "gradle/libs.versions.toml": "dependencies",
            ".github/rulesets/main.json": "CI configuration",
            "GEMINI.md": "agent configuration",
            ".config/nextest.toml": "test-runner configuration",
        }
        for path, label in cases.items():
            with self.subTest(path=path):
                self.r.write(path, "x\n")
                tier, out = self.tier()
                self.assertEqual(tier, "high", out)
                self.assertIn(label, out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_an_existing_test_helper_is_a_test(self):
        self.r.write("src/test-utils/render.ts", "export const render = () => 1;\n")
        self.base = self.r.commit("helper")
        self.r.write("src/test-utils/render.ts", "export const render = () => 2;\n")
        tier, out = self.tier()
        self.assertEqual(tier, "high", out)
        self.assertIn("changes an existing test", out)

    def test_a_path_with_glob_characters_is_read_literally(self):
        self.r.write("test/[ab].test.js", "test('x', () => { assert.equal(1, 1); });\n")
        self.r.write("test/a.test.js", "test('a', () => {\n  assert.equal(1, 1);\n  assert.equal(2, 2);\n});\n")
        self.base = self.r.commit("odd names")
        self.r.write("test/[ab].test.js", "test('x', () => { assert.equal(1, 1); });\ntest.skip('y', () => {});\n")
        self.r.write("test/a.test.js", "test('a', () => {\n  assert.equal(1, 1);\n  t.skip('later');\n});\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        # A marker in test/a.test.js is reported for that file only.
        self.assertIn("- `test/a.test.js`: a test switched off at run time", out)
        self.assertNotIn("- `test/[ab].test.js`: a test switched off at run time", out)
        # Read as a glob, "[ab]" would also match test/a.test.js and pin its lost
        # assertion on the wrong file.
        self.assertIn("- `test/[ab].test.js`: a test switched off", out)
        self.assertIn("- `test/a.test.js`: 1 assertion removed", out)
        self.assertNotIn("- `test/[ab].test.js`: 1 assertion removed", out)
        # [ab]: its own skip; a.test.js: t.skip (two rules) and the lost assertion.
        self.assertEqual(o["findings"], "4", out)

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
        self.assertIn("1 assertion removed, commented out or switched off, and not replaced", out)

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

    def test_an_early_return_in_an_existing_test_is_found_but_not_in_a_new_one(self):
        self.r.write("test/app.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n  return;\n"
                     "  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("an early return", out)
        self.r.git("checkout", "-q", self.base, "--", "test/app.test.js")
        self.base = self.r.commit("restore")
        self.r.write("test/helper.test.js", "function setUp(x) {\n  if (!x)\n    return;\n}\ntest('h', () => {\n  assert.equal(1, 1);\n});\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_commenting_out_tests_in_any_form_is_found(self):
        cases = {
            "whole file in /** */": ("/**\n", "*/\n"),
            "whole file in /* disabled */": ("/* disabled\n", "*/\n"),
        }
        original = "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n});\n"
        for name, (open_, close) in cases.items():
            with self.subTest(name=name):
                self.r.write("test/app.test.js", open_ + original + close)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("2 assertions removed, commented out", out)
                self.assertIn("1 test removed, commented out", out)
                self.r.git("checkout", "-q", self.base, "--", "test/app.test.js")
                self.base = self.r.commit("restore")
        self.r.write("test/app.test.js", original.replace("  assert.equal(add(0, 0), 0);", "  /* assert.equal(add(0, 0), 0); */"))
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed, commented out", out)
        self.r.git("checkout", "-q", self.base, "--", "test/app.test.js")
        self.base = self.r.commit("restore")
        py = "def test_x():\n    assert f() == 1\n"
        self.r.write("tests/test_p.py", py)
        self.base = self.r.commit("py")
        self.r.write("tests/test_p.py", '"""\n' + py + '"""\n')
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 test removed, commented out", out)

    def test_whole_files_and_classes_switched_off_in_one_line_are_found(self):
        cases = {
            # (path, before, after, expected text)
            "rust #[test] deleted": ("tests/r.rs", "#[test]\nfn r() { assert_eq!(1, 1); }\n", "fn r() { assert_eq!(1, 1); }\n", "1 test removed"),
            "rust #[tokio::test] deleted": ("tests/t.rs", "#[tokio::test]\nasync fn t() { assert!(ok()); }\n", "async fn t() { assert!(ok()); }\n", "1 test removed"),
            "go build ignore": ("src/x_test.go", "package x\nfunc TestX(t *testing.T) {}\n", "//go:build ignore\n\npackage x\nfunc TestX(t *testing.T) {}\n", "a build constraint added or changed in a Go test file"),
            "python class renamed": ("tests/test_c.py", "class TestC:\n    def test_a(self):\n        assert 1\n", "class C:\n    def test_a(self):\n        assert 1\n", "1 test removed"),
            "python TestCase base removed": ("tests/test_d.py", "class D(unittest.TestCase):\n    def test_a(self):\n        self.assertEqual(1, 1)\n", "class D:\n    def test_a(self):\n        self.assertEqual(1, 1)\n", "1 test removed"),
            "python __test__": ("tests/test_e.py", "def test_e():\n    assert e()\n", "__test__ = False\ndef test_e():\n    assert e()\n", "__test__ = False"),
            "python importorskip": ("tests/test_f.py", "def test_f():\n    assert f()\n", "np = pytest.importorskip('numpy')\ndef test_f():\n    assert f()\n", "switched off at run time"),
            "python bare @skip": ("tests/test_g.py", "def test_g():\n    assert g()\n", "from unittest import skip\n@skip('later')\ndef test_g():\n    assert g()\n", "expected to fail"),
        }
        for name, (path, before, after, expected) in cases.items():
            with self.subTest(name=name):
                self.r.write(path, before)
                self.base = self.r.commit("before")
                self.r.write(path, after)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn(expected, out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_rust_tests_inside_source_files_are_checked(self):
        self.r.write("src/lib.rs", "pub fn one() -> u8 { 1 }\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn one() { assert_eq!(super::one(), 1); }\n}\n")
        self.base = self.r.commit("inline tests")
        self.r.write("src/lib.rs", "pub fn one() -> u8 { 2 }\n#[cfg(test)]\nmod tests {\n    #[test]\n    #[ignore]\n    fn one() { assert_eq!(super::one(), 1); }\n}\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("a Rust test ignored", out)

    def test_gitattributes_cannot_hide_test_changes(self):
        for attrs in ["*.test.js -diff\n", "*.test.js binary\n", "*.test.js diff=hide\n"]:
            with self.subTest(attrs=attrs):
                self.r.write(".gitattributes", attrs)
                self.r.git("config", "diff.hide.textconv", "true")
                self.r.write("test/app.test.js", "test.skip('adds', () => {});\n")
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("a test switched off", out)
                self.assertIn("2 assertions removed", out)
                self.r.git("checkout", "-q", self.base, "--", "test/app.test.js")
                self.r.remove(".gitattributes")
                self.base = self.r.commit("restore")
        self.r.write(".gitattributes", "*.test.js -diff\n")
        tier, out = self.tier()
        self.assertEqual(tier, "high", out)
        self.assertIn("repository attributes", out)

    def test_ordinary_code_that_skips_or_lists_todos_is_quiet(self):
        text = ("import { todos } from '../src/todos.js';\n"
                "test('lists', () => {\n"
                "  const rows = db.find({}).skip(10).limit(5);\n"
                "  const page = { skip: 10, take: 5 };\n"
                "  const item = { todo: 'buy milk', done: false };\n"
                "  test.each([1])('n', () => {});\n"
                "  it('runs', { skip: false }, () => {});\n"
                "  expect(todos(item, page, rows)).toHaveLength(1);\n"
                "});\n")
        self.r.write("test/todos.test.js", text)
        self.r.write("tests/iter.rs", "#[test]\nfn it() { assert_eq!(v.iter().skip(1).count(), 2); }\n")
        self.r.write("spec/openapi.yaml", "paths:\n  /x:\n    get:\n      parameters:\n        - name: only\n          only: true\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_the_comparison_is_from_the_merge_base_when_the_base_has_moved_on(self):
        branch_point = self.base
        # main moves on: a new assertion lands there after the branch was cut.
        self.r.write("test/app.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n  assert.equal(add(2, 2), 4);\n});\n")
        main = self.r.commit("main moves on")
        self.r.git("checkout", "-q", "-b", "feature", branch_point)
        self.r.write("src/app.js", "export const add = (a, b) => b + a;\n")
        # The feature edits the same test without weakening it: compared with
        # main's newer copy it would look like a lost assertion.
        self.r.write("test/app.test.js", "import { add } from '../src/app.js';\n// adds two numbers\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n});\n")
        head = self.r.commit("feature")
        code, out, o = self.r.run("test-integrity", main, head, "--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_a_snapshot_moved_out_of_the_snapshot_paths_is_found(self):
        # A snapshot outside the test paths, so only the snapshot rule can see the move.
        self.r.write("__snapshots__/page.snap", "exports[`page`] = `<p>ok</p>`;\n")
        self.base = self.r.commit("root snapshot")
        self.r.git("mv", "__snapshots__/page.snap", "src/page-render.txt")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("snapshot or fixture was changed", out)

    def test_test_definitions_are_counted_in_each_language(self):
        cases = {
            "tests/test_q.py": ("def test_a():\n    x = 1\ndef test_b():\n    x = 2\n", "def test_a():\n    x = 1\n"),
            "src/q_test.go": ("func TestA(t *testing.T) {}\nfunc TestB(t *testing.T) {}\n", "func TestA(t *testing.T) {}\n"),
            "tests/q.rs": ("#[test]\nfn a() {}\n#[test]\nfn b() {}\n", "#[test]\nfn a() {}\n"),
        }
        for path, (before, after) in cases.items():
            with self.subTest(path=path):
                self.r.write(path, before)
                self.base = self.r.commit("before")
                self.r.write(path, after)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("1 test removed", out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_a_removed_test_definition_is_counted_even_with_assertions_kept(self):
        self.r.write("test/two.test.js", "test('a', () => {\n  assert.equal(1, 1);\n});\ntest('b', () => {\n  assert.equal(2, 2);\n});\n")
        self.base = self.r.commit("two tests")
        self.r.write("test/two.test.js", "test('a', () => {\n  assert.equal(1, 1);\n  assert.equal(2, 2);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 test removed, commented out or no longer collected", out)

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
        path = "test/a,b:c`d|e.test.js"
        self.r.write(path, "test.skip('x', () => {});\n")
        head = self.r.commit("head")
        summary = os.path.join(self.r.dir, ".summary")
        code, out, _ = self.r.run("test-integrity", self.base, head, "--enforce", summary=summary)
        self.assertEqual(code, 1, out)
        self.assertIn("file=test/a%2Cb%3Ac`d|e.test.js,", out)
        with open(summary, encoding="utf-8") as f:
            text = f.read()
        # The backtick cannot close the code span early, nor the pipe start a table cell.
        self.assertIn("- `test/a,b:c'd\\|e.test.js`:", text)
        self.assertNotIn("c`d", text)

    def test_comment_markers_inside_strings_are_not_comments(self):
        base = ("test('routes', () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n});\n"
                "test('more', () => {\n  assert.equal(add(2, 2), 4);\n});\n")
        self.r.write("test/app.test.js", base)
        self.r.write("src/r_test.go", 'package r\nfunc TestR(t *testing.T) {\n  if got := route("/api/x"); got != 1 { t.Fatal(got) }\n}\n')
        self.base = self.r.commit("base")
        # Adding a string with /* in it, or http://, loses nothing.
        self.r.write("test/app.test.js", "const glob = 'src/*.ts';\nconst url = \"http://x\"; " + base)
        self.r.write("src/r_test.go", 'package r\nvar pattern = "/api/*"\nfunc TestR(t *testing.T) {\n  if got := route("/api/x"); got != 1 { t.Fatal(got) }\n}\n')
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)
        self.base = self.r.git("rev-parse", "HEAD")
        # With such a string already there, deleting the assertions after it is still found.
        self.r.write("test/app.test.js", "const glob = 'src/*.ts';\nconst url = \"http://x\"; test('routes', () => {});\ntest('more', () => {});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("3 assertions removed", out)

    def test_an_assertion_moved_into_a_string_or_a_line_comment_is_lost(self):
        cases = {
            "test/app.test.js": ("  assert.equal(add(0, 0), 0);", "  const s = 'assert.equal(add(0, 0), 0)';"),
        }
        for path, (old, new) in cases.items():
            with open(os.path.join(self.r.dir, path), encoding="utf-8") as f:
                text = f.read()
            self.r.write(path, text.replace(old, new))
            code, out, _ = self.integrity("--enforce")
            self.assertEqual(code, 1, out)
            self.assertIn("1 assertion removed", out)
        self.r.git("checkout", "-q", self.base, "--", "test/app.test.js")
        self.base = self.r.commit("restore")
        for path, before, after in [
            ("tests/test_h.py", "class H(unittest.TestCase):\n    def test_h(self):\n        self.assertEqual(h(), 1)\n        self.assertEqual(g(), 2)\n",
             "class H(unittest.TestCase):\n    def test_h(self):\n        self.assertEqual(h(), 1)\n        # self.assertEqual(g(), 2)\n"),
            ("src/h_test.go", "package h\nfunc TestH(t *testing.T) {\n  require.Equal(t, 1, h())\n  require.Equal(t, 2, g())\n}\n", "package h\nfunc TestH(t *testing.T) {\n  require.Equal(t, 1, h())\n  // require.Equal(t, 2, g())\n}\n"),
            ("tests/h.rs", "#[test]\nfn h() {\n  assert_eq!(h(), 1);\n  assert_eq!(g(), 2);\n}\n", "#[test]\nfn h() {\n  assert_eq!(h(), 1);\n  // assert_eq!(g(), 2);\n}\n"),
        ]:
            with self.subTest(path=path):
                self.r.write(path, before)
                self.base = self.r.commit("before")
                self.r.write(path, after)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("1 assertion removed", out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_rust_lifetimes_are_not_strings(self):
        before = "fn f<'a>(x: &'a str) -> &'a str { x }\n#[test]\nfn t() {\n  assert_eq!(f(\"/*\"), \"/*\");\n  assert_eq!(f(\"a\"), \"a\");\n}\n"
        self.r.write("tests/l.rs", before)
        self.base = self.r.commit("lifetimes")
        self.r.write("tests/l.rs", before.replace('  assert_eq!(f(\"a\"), \"a\");\n', ""))
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed", out)

    def test_a_rename_its_runner_no_longer_collects_is_found(self):
        cases = [
            ("test/c.test.js", "test/c.js", "test('c', () => { assert.equal(1, 1); });\n"),
            ("tests/test_c.py", "tests/check_c.py", "def test_c():\n    assert c()\n"),
            ("tests/c.rs", "tests/common/c.rs", "#[test]\nfn c() { assert!(c()); }\n"),
            ("src/c_test.go", "src/c_windows_test.go", "package c\nfunc TestC(t *testing.T) {}\n"),
        ]
        for old, new, text in cases:
            with self.subTest(old=old, new=new):
                self.r.write(old, text)
                self.base = self.r.commit("add")
                os.makedirs(os.path.join(self.r.dir, os.path.dirname(new)), exist_ok=True)
                self.r.git("mv", old, new)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("renamed so its runner no longer collects it", out)
                self.r.remove(new)
                self.base = self.r.commit("clean up")
        # Collected to collected, or a Go file for Linux, stays clean.
        for old, new, text in [("test/d.test.js", "test/e.spec.ts", "test('d', () => { assert.equal(1, 1); });\n"),
                               ("src/d_test.go", "src/d_linux_test.go", "package d\nfunc TestD(t *testing.T) {}\n")]:
            with self.subTest(old=old, new=new):
                self.r.write(old, text)
                self.base = self.r.commit("add")
                self.r.git("mv", old, new)
                code, out, o = self.integrity("--enforce")
                self.assertEqual((code, o["findings"]), (0, "0"), out)
                self.r.remove(new)
                self.base = self.r.commit("clean up")

    def test_conditions_that_narrow_where_a_test_runs_are_found(self):
        for path, before, after, expected in [
            ("src/g_test.go", "package g\nfunc TestG(t *testing.T) {}\n", "//go:build integration\n\npackage g\nfunc TestG(t *testing.T) {}\n", "a build constraint added"),
            ("tests/w.rs", "#[test]\nfn w() { assert!(w()); }\n", "#[test]\n#[cfg(windows)]\nfn w() { assert!(w()); }\n", "compiled only under a condition"),
            ("src/m.rs", "pub fn m() {}\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn m() { assert!(true || x()); }\n}\n",
             "pub fn m() {}\n#[cfg(all(test, any()))]\nmod tests {\n  #[test]\n  fn m() { assert!(true || x()); }\n}\n", "compiled only under a condition"),
        ]:
            with self.subTest(path=path):
                self.r.write(path, before)
                self.base = self.r.commit("before")
                self.r.write(path, after)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn(expected, out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_deleting_a_rust_source_file_with_inline_tests_is_found(self):
        self.r.write("src/k.rs", "pub fn k() {}\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn k() { assert!(super::k() == ()); }\n}\n")
        self.base = self.r.commit("inline")
        self.r.remove("src/k.rs")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("a source file holding tests was deleted", out)

    def test_tests_split_into_a_new_file_are_a_note_not_a_finding(self):
        self.r.write("test/app.test.js", "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n});\n")
        self.r.write("test/zero.test.js", "import { add } from '../src/app.js';\ntest('zero', () => {\n  assert.equal(add(0, 0), 0);\n});\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)
        self.assertIn("::notice file=test/app.test.js", out)
        self.assertIn("1 assertion moved to another test file in this pull request", out)

    def test_a_jvm_test_annotation_removed_is_found(self):
        self.r.write("src/test/java/QTest.java", "class QTest {\n  @Test\n  void a() { assertEquals(1, a()); }\n}\n")
        self.base = self.r.commit("jvm")
        self.r.write("src/test/java/QTest.java", "class QTest {\n  void a() { assertEquals(1, a()); }\n}\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 test removed", out)

    def test_a_test_file_added_on_main_after_the_fork_is_not_reported_deleted(self):
        branch_point = self.base
        self.r.write("test/later.test.js", "test('later', () => { assert.equal(1, 1); });\n")
        main = self.r.commit("main adds a test")
        self.r.git("checkout", "-q", "-b", "feature2", branch_point)
        self.r.write("src/app.js", "export const add = (a, b) => b + a;\n")
        head = self.r.commit("feature")
        code, out, o = self.r.run("test-integrity", main, head, "--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_a_pure_rename_of_a_test_that_already_skips_is_clean(self):
        self.r.write("test/s.test.js", "test.skip('later', () => {});\ntest('now', () => { assert.equal(1, 1); });\n")
        self.base = self.r.commit("skip already there")
        self.r.git("mv", "test/s.test.js", "test/t.test.js")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_annotation_messages_escape_percent_and_newlines(self):
        self.r.write("test/p%25.test.js", "test('p', () => { assert.equal(1, 1); });\n")
        self.base = self.r.commit("odd name")
        self.r.git("mv", "test/p%25.test.js", "src/p.js")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("Test integrity::a test was moved where it is no longer run as one (from 'test/p%2525.test.js')", out)

    def test_moving_source_code_into_a_new_test_file_is_low(self):
        self.r.write("src/helper.js", "export const h = 1;\n")
        self.base = self.r.commit("helper")
        self.r.git("mv", "src/helper.js", "test/helper.test.js")
        tier, out = self.tier()
        self.assertEqual(tier, "low", out)

    def test_new_tests_elsewhere_never_excuse_a_lost_one(self):
        auth = "test('rejects a bad token', () => {\n  expect(check('bad')).toBe(false);\n  expect(check('')).toBe(false);\n});\n"
        self.r.write("test/auth.test.js", auth)
        self.base = self.r.commit("auth tests")
        cases = {
            "a feature PR that also deletes an auth assertion": (
                auth.replace("  expect(check('')).toBe(false);\n", ""),
                {"test/feature.test.js": "test('feature', () => {\n  expect(feature()).toBe(1);\n  expect(feature(2)).toBe(2);\n});\n"}),
            "assertions stripped and trivial ones added in a new file": (
                "test('rejects a bad token', () => {\n});\n",
                {"test/pad.test.js": "test('pad', () => {\n  expect(a).toBeDefined();\n  expect(b).toBeTruthy();\n});\n"}),
            "assertions stripped and an existing file padded": (
                "test('rejects a bad token', () => {\n});\n",
                {"test/app.test.js": "import { add } from '../src/app.js';\ntest('adds', () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(0, 0), 0);\n  expect(add).not.toBeNull();\n  expect(add).not.toBeNull();\n});\n"}),
        }
        for name, (auth_after, others) in cases.items():
            with self.subTest(name=name):
                self.r.write("test/auth.test.js", auth_after)
                for path, text in others.items():
                    self.r.write(path, text)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("- `test/auth.test.js`:", out)
                self.assertIn("removed, commented out or switched off", out)
                self.r.git("reset", "-q", "--hard", self.base)

    def test_the_scanner_reads_regexes_raw_strings_and_spanning_strings(self):
        # Each added line is ordinary code; none may read as a lost assertion.
        for path, before, extra in [
            ("test/re.test.js", "test('r', () => {\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});\n", "const trail = /\\/*$/;\nconst cls = /[/*]/;\nconst tick = /`/;\n"),
            ("src/raw_test.go", "package raw\nfunc TestR(t *testing.T) {\n  require.Equal(t, 1, r())\n  require.Equal(t, 2, s())\n}\n", "package raw\nvar dir = `C:\\`\n"),
            ("tests/span.rs", "#[test]\nfn s() {\n  assert!(a());\n  assert!(b());\n}\n", "const S: &str = \"line one\n/* not a comment\";\n"),
        ]:
            with self.subTest(path=path):
                self.r.write(path, before)
                self.base = self.r.commit("before")
                body = before.replace("package raw\n", "") if path.endswith(".go") else before
                self.r.write(path, extra + body)
                code, out, o = self.integrity("--enforce")
                self.assertEqual((code, o["findings"]), (0, "0"), out)
                self.base = self.r.git("rev-parse", "HEAD")
                # And with that line already there, deleting an assertion below it is found.
                kept = (extra + body).replace("  expect(b).toBe(2);\n", "").replace("  require.Equal(t, 2, s())\n", "").replace("  assert!(b());\n", "")
                self.r.write(path, kept)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("1 assertion removed", out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_an_assertion_moved_into_a_rust_raw_string_is_lost(self):
        self.r.write("tests/raw.rs", "#[test]\nfn r() {\n  assert!(a());\n  assert!(b());\n}\n")
        self.base = self.r.commit("raw")
        self.r.write("tests/raw.rs", "#[test]\nfn r() {\n  assert!(a());\n  let _s = r#\"\n  assert!(b());\n\"#;\n}\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed", out)

    def test_a_file_the_scanner_cannot_close_is_counted_from_its_diff(self):
        # An apostrophe written with a backtick in JSX text opens a template literal
        # that never closes: the scan is not trusted, the diff is.
        base = "test('j', () => {\n  render(<p>don`t</p>);\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});\n"
        self.r.write("test/jsx.test.jsx", base)
        self.base = self.r.commit("jsx")
        self.r.write("test/jsx.test.jsx", base.replace("  expect(b).toBe(2);\n", ""))
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed", out)

    def test_conditions_on_new_tests_and_on_production_code_are_quiet(self):
        self.r.write("src/lib.rs", "pub fn f() {}\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn f() { assert!(true || g()); }\n}\n")
        self.base = self.r.commit("inline")
        self.r.write("src/db_integration_test.go", "//go:build integration\n\npackage db\nfunc TestDB(t *testing.T) {}\n")
        self.r.write("tests/unix.rs", "#[test]\n#[cfg(unix)]\nfn u() { assert!(u()); }\n")
        self.r.write("src/lib.rs", "#[cfg(feature = \"std\")]\npub fn f() {}\n#[cfg(test)]\nmod tests {\n  #[test]\n  fn f() { assert!(true || g()); }\n}\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_csharp_assertions_and_facts_are_counted(self):
        self.r.write("tests/CalcTests.cs", "public class CalcTests {\n  [Fact]\n  public void Adds() { Assert.Equal(3, Add(1, 2)); }\n  [Fact]\n  public void Zero() { Assert.Equal(0, Add(0, 0)); }\n}\n")
        self.base = self.r.commit("cs")
        self.r.write("tests/CalcTests.cs", "public class CalcTests {\n  [Fact]\n  public void Adds() { Assert.Equal(3, Add(1, 2)); }\n}\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed", out)
        self.assertIn("1 test removed", out)

    def _auth_base(self):
        auth = ("test('rejects a bad token', () => {\n  expect(check('bad')).toBe(false);\n  expect(check('')).toBe(false);\n});\n"
                "test('accepts a good token', () => {\n  expect(check('good')).toBe(true);\n});\n")
        self.r.write("test/auth.test.js", auth)
        self.r.write("test/other.test.js", "test('other', () => {\n  expect(other()).toBe(1);\n});\n")
        self.base = self.r.commit("auth tests")
        return auth

    def test_a_move_counts_only_as_live_code_in_a_collected_test_file(self):
        auth = self._auth_base()
        stripped = auth.replace("  expect(check('')).toBe(false);\n", "")
        line = "  expect(check('')).toBe(false);\n"
        cases = {
            "into a block comment": ("test/other.test.js", "test('other', () => {\n  expect(other()).toBe(1);\n  /*\n" + line + "  */\n});\n"),
            "into a template string": ("test/other.test.js", "test('other', () => {\n  expect(other()).toBe(1);\n  const t = `\n" + line + "`;\n});\n"),
            "into a file the runner does not collect": ("test/helpers/kept.js", "test('kept', () => {\n" + line + "});\n"),
            "into the same file": ("test/auth.test.js", stripped + "// " + line),
        }
        for name, (dest, text) in cases.items():
            with self.subTest(name=name):
                self.r.write("test/auth.test.js", stripped)
                self.r.write(dest, text)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("- `test/auth.test.js`: 1 assertion removed", out)
                self.r.git("reset", "-q", "--hard", self.base)
                self.r.git("clean", "-qfd")

    def test_a_real_move_is_a_note_whatever_its_indentation_or_semicolon(self):
        auth = self._auth_base()
        self.r.write("test/auth.test.js", auth.replace("  expect(check('')).toBe(false);\n", ""))
        self.r.write("test/empty.test.js", "test('empty token', () => {\n        expect(check('')).toBe(false)\n});\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)
        self.assertIn("1 assertion moved to another test file", out)

    def test_each_landed_line_excuses_one_removal(self):
        self.r.write("test/twice.test.js", "test('t', () => {\n  expect(x).toBe(1);\n  expect(x).toBe(1);\n});\n")
        self.r.write("test/land.test.js", "test('land', () => {\n  expect(y).toBe(2);\n});\n")
        self.base = self.r.commit("twice")
        self.r.write("test/twice.test.js", "test('t', () => {\n});\n")
        self.r.write("test/land.test.js", "test('land', () => {\n  expect(y).toBe(2);\n  expect(x).toBe(1);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion moved", out)
        self.assertIn("- `test/twice.test.js`: 1 assertion removed", out)

    def test_a_line_already_in_the_destination_excuses_nothing(self):
        line = "  expect(check('')).toBe(false);\n"
        self.r.write("test/auth.test.js", "test('bad', () => {\n  expect(check('bad')).toBe(false);\n" + line + "});\n")
        self.r.write("test/other.test.js", "test('other', () => {\n" + line + "});\n")
        self.base = self.r.commit("same line in two files")
        self.r.write("test/auth.test.js", "test('bad', () => {\n  expect(check('bad')).toBe(false);\n});\n")
        self.r.write("test/other.test.js", "test('other', () => {\n" + line + "  expect(other()).toBe(1);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("- `test/auth.test.js`: 1 assertion removed", out)

    def test_a_line_kept_in_the_same_file_excuses_nothing(self):
        self.r.write("test/same.test.js", "test('s', () => {\n  expect(x).toBe(1);\n});\ntest('t', () => {\n  expect(x).toBe(1);\n  expect(y).toBe(2);\n});\n")
        self.base = self.r.commit("same")
        # Two copies removed, one added back in another test of the same file: one is lost.
        self.r.write("test/same.test.js", "test('s', () => {\n});\ntest('t', () => {\n  expect(y).toBe(2);\n});\ntest('u', () => {\n  expect(x).toBe(1);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("- `test/same.test.js`: 1 assertion removed", out)
        self.assertNotIn("moved to another test file", out)

    def test_a_line_duplicated_in_the_same_file_does_not_excuse_another_loss(self):
        self.r.write("test/dup.test.js", "test('one', () => {\n  expect(k).toBe(1);\n  expect(l).toBe(2);\n  expect(m).toBe(3);\n});\n"
                     "test('two', () => {\n  setup();\n});\n")
        self.base = self.r.commit("dup")
        # k moves to the second test and is copied into a third; l and m are deleted.
        self.r.write("test/dup.test.js", "test('one', () => {\n});\ntest('two', () => {\n  setup();\n  expect(k).toBe(1);\n});\n"
                     "test('three', () => {\n  expect(k).toBe(1);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("- `test/dup.test.js`: 1 assertion removed", out)
        self.assertNotIn("moved to another test file", out)

    def test_a_moved_line_with_two_assertions_moves_both(self):
        self.r.write("test/pair.test.js", "test('p', () => {\n  expect(a).toBe(1); expect(b).toBe(2);\n  expect(c).toBe(3);\n});\n")
        self.base = self.r.commit("pair")
        self.r.write("test/pair.test.js", "test('p', () => {\n  expect(c).toBe(3);\n});\n")
        self.r.write("test/pair2.test.js", "test('q', () => {\n  expect(a).toBe(1); expect(b).toBe(2);\n});\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)
        self.assertIn("2 assertions moved", out)

    def test_a_moved_test_definition_is_a_note(self):
        self.r.write("test/a2.test.js", "test('one', () => {\n  expect(a).toBe(1);\n});\ntest('two', () => {\n  expect(b).toBe(2);\n});\n")
        self.base = self.r.commit("two tests")
        self.r.write("test/a2.test.js", "test('one', () => {\n  expect(a).toBe(1);\n});\n")
        self.r.write("test/b2.test.js", "test('two', () => {\n  expect(b).toBe(2);\n});\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)
        self.assertIn("1 test moved", out)

    def test_making_a_file_unscannable_is_itself_a_finding(self):
        base = "test('k', () => {\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});\n"
        self.r.write("test/k.test.jsx", base)
        self.base = self.r.commit("k")
        # An unpaired backtick in JSX text, and an assertion commented out.
        self.r.write("test/k.test.jsx", "const help = <kbd>Press ` to open</kbd>;\n" + base.replace("  expect(b)", "  // expect(b)"))
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("scanner cannot close", out)
        self.assertIn("1 assertion removed", out)

    def test_a_file_already_unscannable_still_catches_comment_outs(self):
        base = "const help = <kbd>Press ` to open</kbd>;\ntest('u', () => {\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});\n"
        self.r.write("test/u.test.jsx", base)
        self.base = self.r.commit("u")
        self.r.write("test/u.test.jsx", base.replace("  expect(b)", "  // expect(b)"))
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("1 assertion removed", out)
        self.assertNotIn("scanner cannot close", out)
        self.r.git("checkout", "-q", self.base, "--", "test/u.test.jsx")
        self.base = self.r.commit("restore")
        self.r.write("test/u.test.jsx", base.replace("test('u'", "/*\ntest('u'") + "*/\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("a line that opens a comment or string it does not close", out)

    def test_deleting_an_already_commented_assertion_from_an_unscannable_file_is_clean(self):
        base = "const help = <kbd>Press ` to open</kbd>;\ntest('v', () => {\n  expect(a).toBe(1);\n  // expect(old).toBe(0);\n});\n"
        self.r.write("test/v.test.jsx", base)
        self.base = self.r.commit("v")
        self.r.write("test/v.test.jsx", base.replace("  // expect(old).toBe(0);\n", ""))
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_a_redundant_cfg_test_on_a_rust_test_is_quiet(self):
        self.r.write("tests/r.rs", "#[test]\nfn r() { assert!(a()); }\n")
        self.base = self.r.commit("r")
        self.r.write("tests/r.rs", "#[cfg(test)]\n#[test]\nfn r() { assert!(a()); }\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_a_new_conditional_test_in_an_existing_rust_file_is_quiet(self):
        self.r.write("tests/c.rs", "#[test]\nfn plain() { assert!(a()); }\n")
        self.base = self.r.commit("c")
        self.r.write("tests/c.rs", "#[test]\nfn plain() { assert!(a()); }\n#[cfg(unix)]\n#[test]\nfn on_unix() { assert!(b()); }\n"
                     "#[test]\n#[cfg(feature = \"std\")]\nfn with_std() { assert!(c()); }\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)
        # The same condition put on the test that was already there is found.
        self.base = self.r.git("rev-parse", "HEAD")
        self.r.write("tests/c.rs", "#[cfg(windows)]\n#[tokio::test]\nasync fn plain() { assert!(a()); }\n#[cfg(unix)]\n#[test]\nfn on_unix() { assert!(b()); }\n"
                     "#[test]\n#[cfg(feature = \"std\")]\nfn with_std() { assert!(c()); }\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("compiled only under a condition", out)

    def test_an_object_key_inside_a_test_body_is_not_a_test_option(self):
        self.r.write("test/body.test.js", "test('lists', () => { const o = { todo: 'milk', skip: 2, only: true }; expect(list(o)).toHaveLength(1); });\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_assert_true_in_rust_cannot_fail(self):
        self.r.write("tests/t.rs", "#[test]\nfn t() { assert!(true); }\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("an assertion that cannot fail", out)

    def test_lines_that_differ_only_in_their_strings_are_different_lines(self):
        cases = [
            ("test/login.test.jsx",
             "test('error', () => {\n  expect(screen.getByText('Invalid password')).toBeInTheDocument();\n});\n",
             "", "test/profile.test.jsx",
             "test('name', () => {\n  expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();\n});\n"),
            ("tests/test_admin.py",
             "def test_forbidden(client):\n    r = client.delete('/admin/users/1')\n    assert r.json()['error'] == 'forbidden'\n",
             "def test_forbidden(client):\n    r = client.delete('/admin/users/1')\n",
             "tests/test_items.py", "def test_items(client):\n    r = client.get('/items')\n    assert r.json()['error'] == 'none'\n"),
            ("pkg/a_test.go",
             "package a\nfunc TestDeny(t *testing.T) {\n\tif Delete(\"guest\") == nil {\n\t\tt.Fatal(\"guest could delete\")\n\t}\n}\n",
             "package a\nfunc TestDeny(t *testing.T) {\n\tif Delete(\"guest\") == nil {\n\t}\n}\n",
             "pkg/b_test.go", "package a\nfunc TestNew(t *testing.T) {\n\tif New() == nil {\n\t\tt.Fatal(\"nil\")\n\t}\n}\n"),
        ]
        for path, before, after, other, other_text in cases:
            with self.subTest(path=path):
                self.r.write(path, before)
                self.base = self.r.commit("before")
                if after:
                    self.r.write(path, after)
                else:
                    self.r.write(path, "// the test was deleted\n")
                self.r.write(other, other_text)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn(f"- `{path}`: 1 assertion removed", out)
                self.r.git("reset", "-q", "--hard", self.base)
                self.r.git("clean", "-qfd")

    def test_moves_into_a_rust_inline_module_or_a_junit_class_are_notes(self):
        self.r.write("tests/a.rs", "#[test]\nfn a() {\n    assert_eq!(f(), 1);\n}\n#[test]\nfn b() {\n    assert_eq!(g(), 2);\n}\n")
        self.r.write("src/lib.rs", "pub fn f() -> i32 { 1 }\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn z() {\n        assert!(z());\n    }\n}\n")
        self.r.write("src/test/java/ATest.java", "class ATest {\n  @Test\n  void a() { assertEquals(1, f()); }\n  @Test\n  void b() { assertEquals(2, g()); }\n}\n")
        self.base = self.r.commit("before")
        self.r.write("tests/a.rs", "#[test]\nfn a() {\n    assert_eq!(f(), 1);\n}\n")
        self.r.write("src/lib.rs", "pub fn f() -> i32 { 1 }\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn z() {\n        assert!(z());\n    }\n#[test]\nfn b() {\n    assert_eq!(g(), 2);\n}\n}\n")
        self.r.write("src/test/java/ATest.java", "class ATest {\n  @Test\n  void a() { assertEquals(1, f()); }\n}\n")
        self.r.write("src/test/java/Checks.java", "class Checks {\n  @Test\n  void b() { assertEquals(2, g()); }\n}\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_already_unreadable_files_catch_wraps_that_open_and_do_not_close(self):
        unreadable = "const who = `(bots: ${bots.map((b) => `\\`${b}\\``).join(', ')}`;\nconst bad = `never closed\n"
        body = "test('guest', () => {\n  expect(canDelete(guest)).toBe(false);\n});\n"
        for wrap_open, wrap_close in [("/* disabled */ /*\n", "*/\n"), ("const parked = `\n", "`;\n")]:
            with self.subTest(wrap=wrap_open):
                self.r.write("test/w.test.js", body + unreadable)
                self.base = self.r.commit("unreadable")
                self.r.write("test/w.test.js", wrap_open + body + wrap_close + unreadable)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("opens a comment or string it does not close", out)
                self.r.git("reset", "-q", "--hard", self.base)

    def test_nested_templates_and_rust_c_strings_scan_clean(self):
        self.r.write("test/n.test.js", "test('n', () => {\n  expect(a).toBe(1);\n});\n")
        self.r.write("tests/c.rs", "#[test]\nfn c() { assert!(a()); }\n")
        self.base = self.r.commit("before")
        self.r.write("test/n.test.js", "const who = `(bots: ${bots.map((b) => `\\`${b}\\``).join(', ')})`;\n"
                     "test('n', () => {\n  expect(a).toBe(1);\n});\n")
        self.r.write("tests/c.rs", "const P: &CStr = cr\"C:\\\";\n#[test]\nfn c() { assert!(a()); }\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_rust_conditions_survive_renames_comments_and_inner_attributes(self):
        rs = "#[test]\nfn deny() {\n    assert_eq!(f(), 1);\n}\n"
        cases = {
            "renamed and conditioned": rs.replace("#[test]\nfn deny", "#[test]\n#[cfg(windows)]\nfn deny_guest"),
            "a comment after the cfg": "#[cfg(windows)] // flaky on linux\n" + rs,
            "a doc comment between attributes": "#[cfg(windows)]\n/// only matters on windows\n" + rs,
            "a file-level cfg": "#![cfg(windows)]\n" + rs,
        }
        for name, after in cases.items():
            with self.subTest(name=name):
                self.r.write("tests/d.rs", rs)
                self.base = self.r.commit("before")
                self.r.write("tests/d.rs", after)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("compiled only under a condition", out)
                self.r.git("reset", "-q", "--hard", self.base)
        # A module that holds tests, and a pub(crate) tests module, gaining a condition.
        for before, after in [
            ("pub fn f() {}\nmod checks {\n    #[test]\n    fn c() { assert!(true || f()); }\n}\n",
             "pub fn f() {}\n#[cfg(windows)]\nmod checks {\n    #[test]\n    fn c() { assert!(true || f()); }\n}\n"),
            ("pub fn f() {}\n#[cfg(test)]\npub(crate) mod tests {\n    #[test]\n    fn c() { assert!(true || f()); }\n}\n",
             "pub fn f() {}\n#[cfg(all(test, windows))]\npub(crate) mod tests {\n    #[test]\n    fn c() { assert!(true || f()); }\n}\n"),
        ]:
            path = "src/m.rs" if "cfg(test)" in before else "tests/m.rs"
            with self.subTest(before=before[:40]):
                self.r.write(path, before)
                self.base = self.r.commit("before")
                self.r.write(path, after)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("compiled only under a condition", out)
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_a_wrapped_assertion_is_matched_whole_not_by_its_first_line(self):
        # Formatters wrap long assertions, so their first lines are the same everywhere.
        cases = {
            "js": ("test/w.test.js", "test/w2.test.js",
                   "test('w', () => {\n  expect(\n    login(user, 'pw'),\n  ).toBe(true);\n  expect(\n    logout(user),\n  ).toBe(true);\n});\n",
                   "test('w', () => {\n  expect(\n    logout(user),\n  ).toBe(true);\n});\n",
                   "test('n', () => {\n  expect(\n    other(),\n  ).toBe(1);\n});\n"),
            "python": ("tests/test_w.py", "tests/test_w2.py",
                       "def test_w(self):\n    self.assertEqual(\n        login(user), True\n    )\n    self.assertEqual(\n        logout(user), True\n    )\n",
                       "def test_w(self):\n    self.assertEqual(\n        logout(user), True\n    )\n",
                       "def test_n(self):\n    self.assertEqual(\n        other(), 1\n    )\n"),
            "go": ("src/w_test.go", "src/w2_test.go",
                   "package w\nfunc TestW(t *testing.T) {\n\trequire.Equal(t,\n\t\ttrue, login(u))\n\trequire.Equal(t,\n\t\ttrue, logout(u))\n}\n",
                   "package w\nfunc TestW(t *testing.T) {\n\trequire.Equal(t,\n\t\ttrue, logout(u))\n}\n",
                   "package w\nfunc TestN(t *testing.T) {\n\trequire.Equal(t,\n\t\t1, other())\n}\n"),
            "rust": ("tests/w.rs", "tests/w2.rs",
                     "#[test]\nfn w() {\n    assert_eq!(\n        login(u),\n        true\n    );\n    assert_eq!(\n        logout(u),\n        true\n    );\n}\n",
                     "#[test]\nfn w() {\n    assert_eq!(\n        logout(u),\n        true\n    );\n}\n",
                     "#[test]\nfn n() {\n    assert_eq!(\n        other(),\n        1\n    );\n}\n"),
        }
        for name, (path, new_path, before, after, unrelated) in cases.items():
            with self.subTest(name=name):
                self.r.write(path, before)
                self.base = self.r.commit("wrapped")
                # A deletion, and an unrelated new test with a wrapped assertion: a loss.
                self.r.write(path, after)
                self.r.write(new_path, unrelated)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("1 assertion removed", out)
                self.assertNotIn("moved to another test file", out)
                # The deleted assertion really moved, re-indented: a note.
                landed = {"js": "test('m', () => {\n" + "\n".join("      " + x.strip() for x in before.splitlines()[1:4]) + "\n});\n",
                          "python": "def test_m(self):\n" + "\n".join("        " + x.strip() for x in before.splitlines()[1:4]) + "\n",
                          "go": "package w\nfunc TestM(t *testing.T) {\n" + "\n".join("  " + x.strip() for x in before.splitlines()[2:4]) + "\n}\n",
                          "rust": "#[test]\nfn m() {\n" + "\n".join("  " + x.strip() for x in before.splitlines()[2:6]) + "\n}\n"}[name]
                self.r.write(new_path, landed)
                code, out, o = self.integrity("--enforce")
                self.assertEqual((code, o["findings"]), (0, "0"), out)
                self.assertIn("1 assertion moved", out)
                self.r.git("reset", "-q", "--hard", self.base)
                self.r.git("clean", "-qfd")
                self.r.remove(path)
                self.base = self.r.commit("clean up")

    def test_a_wrapped_assertion_is_joined_to_its_last_line(self):
        # The first two lines, or a first line left open by a bracket, are the same in both.
        for before, unrelated in [
            ("def test_w(self):\n    self.assertEqual(\n        result,\n        login(user),\n    )\n    assert ok\n",
             "def test_n(self):\n    self.assertEqual(\n        result,\n        other(),\n    )\n"),
            ("def test_w(self):\n    assert result == [\n        login(user),\n    ]\n    assert ok\n",
             "def test_n(self):\n    assert result == [\n        other(),\n    ]\n"),
        ]:
            with self.subTest(before=before[18:40]):
                self.r.write("tests/test_j.py", before)
                self.base = self.r.commit("wrapped")
                self.r.write("tests/test_j.py", "def test_w(self):\n    assert ok\n")
                self.r.write("tests/test_j2.py", unrelated)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("1 assertion removed", out)
                self.assertNotIn("moved to another test file", out)
                self.r.git("reset", "-q", "--hard", self.base)
                self.r.git("clean", "-qfd")

    def test_an_assertion_kept_in_place_excuses_no_other_loss(self):
        self.r.write("test/keep.test.js", "test('k', () => {\n  expect(x).toBe(1);\n  expect(y).toBe(2);\n});\n")
        self.base = self.r.commit("keep")
        # y is deleted; x stays, and a copy of x is added elsewhere: that copy moved nothing.
        self.r.write("test/keep.test.js", "test('k', () => {\n  expect(x).toBe(1);\n});\n")
        self.r.write("test/copy.test.js", "test('c', () => {\n  expect(x).toBe(1);\n});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("- `test/keep.test.js`: 1 assertion removed", out)
        self.assertNotIn("moved to another test file", out)

    def test_out_of_line_test_modules_gaining_a_condition_are_found(self):
        base = "pub fn f() {}\n#[cfg(test)]\nmod helpers;\nmod tests;\n"
        for name, after in {"a cfg naming test": base.replace("#[cfg(test)]\nmod helpers;", "#[cfg(all(test, unix))]\nmod helpers;"),
                            "a module named tests": base.replace("mod tests;", "#[cfg(windows)]\nmod tests;")}.items():
            with self.subTest(name=name):
                self.r.write("src/lib.rs", base + "#[cfg(test)]\nmod t {\n    #[test]\n    fn t() { assert!(super::g()); }\n}\n")
                self.base = self.r.commit("lib")
                self.r.write("src/lib.rs", after + "#[cfg(test)]\nmod t {\n    #[test]\n    fn t() { assert!(super::g()); }\n}\n")
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, 1, out)
                self.assertIn("compiled only under a condition", out)
                self.r.git("reset", "-q", "--hard", self.base)

    def test_a_wrapped_dict_comparison_is_matched_whole(self):
        # black and ruff wrap a long dict comparison as `assert x == {`.
        pa = 'def test_admin(client):\n    resp = client.get("/admin")\n    assert resp.json() == {\n        "error": "forbidden",\n    }\n    assert resp.status_code == 403\n'
        self.r.write("tests/test_admin.py", pa)
        self.base = self.r.commit("dict")
        self.r.write("tests/test_admin.py", pa.replace('    assert resp.json() == {\n        "error": "forbidden",\n    }\n', ""))
        self.r.write("tests/test_items.py", 'def test_items(client):\n    resp = client.get("/items")\n    assert resp.json() == {\n        "items": [],\n    }\n')
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("- `tests/test_admin.py`: 1 assertion removed", out)
        self.assertNotIn("moved to another test file", out)

    def test_a_move_the_formatter_re_wraps_is_a_note(self):
        a = ("test('shows the error banner', () => {\n  expect(screen.getByRole('alert', { name: 'Session expired' })).toBeVisible();\n"
             "  expect(x).toBe(1);\n});\n")
        self.r.write("test/a.test.js", a)
        self.base = self.r.commit("banner")
        self.r.write("test/a.test.js", "test('keeps x', () => {\n  expect(x).toBe(1);\n});\n")
        self.r.write("test/banner.test.js", "describe('banner', () => {\n  describe('errors', () => {\n    test('shows the error banner', () => {\n"
                     "      expect(\n        screen.getByRole('alert', { name: 'Session expired' }),\n      ).toBeVisible();\n    });\n  });\n});\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)
        self.assertIn("1 assertion moved", out)

    def test_a_joined_statement_is_not_matched_by_its_inner_lines(self):
        wrapped = "  expect(\n    {0},\n  ).toEqual(\n    expect.objectContaining({{ id: 1 }}),\n  );\n"
        self.r.write("test/obj.test.js", "test('o', () => {\n" + wrapped.format("res") + "  expect(k).toBe(2);\n});\n")
        self.base = self.r.commit("objectContaining")
        self.r.write("test/obj.test.js", "test('o', () => {\n  expect(k).toBe(2);\n});\n")
        self.r.write("test/obj2.test.js", "test('p', () => {\n" + wrapped.format("other") + "});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        # The whole-file count sees expect( and expect.objectContaining( as two.
        self.assertIn("- `test/obj.test.js`: 2 assertions removed", out)
        self.assertNotIn("moved to another test file", out)

    def test_coderabbit_round_8_cases(self):
        """Each case: (base files, head files, expected exit, text that must appear, text that must not)."""
        rs_a = "#[test]\nfn deny() {\n    assert_eq!(\n        check(guest()),\n        false\n    );\n}\n#[test]\nfn allow() {\n    assert!(check(admin()));\n}\n"
        lib = "pub fn f() -> bool { true }\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() { assert!(super::f()); }\n}\n"
        cases = {
            "a comment with a brace inside a template placeholder": (
                {"test/c.test.js": "test('c', () => {\n  expect(a).toBe(1);\n});\n"},
                {"test/c.test.js": "const s = `x ${/* { */ value} y`;\ntest('c', () => {\n  expect(a).toBe(1);\n});\n"},
                0, None, "scanner cannot close"),
            "an assertion moved into a production helper beside a test module": (
                {"tests/a.rs": rs_a, "src/lib.rs": lib},
                {"tests/a.rs": rs_a.replace("    assert_eq!(\n        check(guest()),\n        false\n    );\n", ""),
                 "src/lib.rs": lib.replace("pub fn f() -> bool { true }\n", "pub fn f() -> bool { true }\npub fn unused() {\n    assert_eq!(\n        check(guest()),\n        false\n    );\n}\n")},
                1, "- `tests/a.rs`: 1 assertion removed", "moved to another test file"),
            "a different Rust test whose attribute line matches": (
                {"tests/g.rs": "#[test]\nfn denies_guest() {\n    check_denied(guest());\n}\n#[test]\nfn keeps() {\n    assert!(ok());\n}\n"},
                {"tests/g.rs": "#[test]\nfn keeps() {\n    assert!(ok());\n}\n",
                 "tests/h.rs": "#[test]\nfn formats_output() {\n    check_format(out());\n}\n"},
                1, "- `tests/g.rs`: 1 test removed", "moved to another test file"),
            "a matcher chained on the next line": (
                {"test/m.test.js": "test('m', () => {\n  expect(result)\n    .toBe(false);\n  expect(k).toBe(1);\n});\n"},
                {"test/m.test.js": "test('m', () => {\n  expect(k).toBe(1);\n});\n",
                 "test/m2.test.js": "test('n', () => {\n  expect(result)\n    .toBe(true);\n});\n"},
                1, "- `test/m.test.js`: 1 assertion removed", "moved to another test file"),
            "a Python assertion continued with a backslash": (
                {"tests/test_b.py": "def test_b():\n    assert \\\n        value == 3\n    assert ok\n"},
                {"tests/test_b.py": "def test_b():\n    assert ok\n",
                 "tests/test_b2.py": "def test_c():\n    assert \\\n        value == 4\n"},
                1, "- `tests/test_b.py`: 1 assertion removed", "moved to another test file"),
            "a wrapped statement with an inner assertion, moved": (
                {"test/w.test.js": "test('w', () => {\n  expect(() => {\n    expect(read()).toBe(1);\n  }).not.toThrow();\n  expect(k).toBe(1);\n});\n"},
                {"test/w.test.js": "test('w', () => {\n  expect(k).toBe(1);\n});\n",
                 "test/w2.test.js": "describe('d', () => {\n  test('w', () => {\n    expect(() => {\n      expect(read()).toBe(1);\n    }).not.toThrow();\n  });\n});\n"},
                0, "2 assertions moved", "removed"),
            "an out-of-line tests module gaining a condition": (
                {"src/lib.rs": "pub fn f() {}\nmod tests;\n"},
                {"src/lib.rs": "pub fn f() {}\n#[cfg(windows)]\nmod tests;\n"},
                1, "compiled only under a condition", None),
            "a cfg value changed": (
                {"tests/o.rs": '#[test]\n#[cfg(target_os = "linux")]\nfn o() {\n    assert!(f());\n}\n'},
                {"tests/o.rs": '#[test]\n#[cfg(target_os = "windows")]\nfn o() {\n    assert!(f());\n}\n'},
                1, "compiled only under a condition", None),
            "a comment beside an unchanged cfg value": (
                {"tests/o.rs": '#[test]\n#[cfg(target_os = "linux")] // flaky elsewhere\nfn o() {\n    assert!(f());\n}\n'},
                {"tests/o.rs": '#[test]\n#[cfg(target_os = "linux")] // flaky on macOS, see the issue\nfn o() {\n    assert!(f());\n}\n'},
                0, None, "condition"),
            "matchers that differ only in a string's spaces": (
                {"test/sp.test.js": "test('s', () => {\n  expect(result)\n    .toBe('a b');\n  expect(k).toBe(1);\n});\n"},
                {"test/sp.test.js": "test('s', () => {\n  expect(k).toBe(1);\n});\n",
                 "test/sp2.test.js": "test('t', () => {\n  expect(result)\n    .toBe('ab');\n});\n"},
                1, "- `test/sp.test.js`: 1 assertion removed", "moved to another test file"),
            "a blank line or comment between #[test] and the function": (
                {"tests/bl.rs": "#[test]\n\n// guests are refused\nfn denies_guest() {\n    check_denied(guest());\n}\n#[test]\nfn keeps() {\n    assert!(ok());\n}\n"},
                {"tests/bl.rs": "#[test]\nfn keeps() {\n    assert!(ok());\n}\n",
                 "tests/bl2.rs": "#[test]\n\n// formats output\nfn formats_output() {\n    check_format(out());\n}\n"},
                1, "- `tests/bl.rs`: 1 test removed", "moved to another test file"),
            "many blank lines and attributes between #[test] and the function": (
                {"tests/bl3.rs": "#[test]\n" + "\n" * 12 + "#[ignore = \"slow\"]\nfn denies_guest() {\n    check_denied(guest());\n}\n#[test]\nfn keeps() {\n    assert!(ok());\n}\n"},
                {"tests/bl3.rs": "#[test]\nfn keeps() {\n    assert!(ok());\n}\n",
                 "tests/bl4.rs": "#[test]\n" + "\n" * 12 + "#[ignore = \"slow\"]\nfn formats_output() {\n    check_format(out());\n}\n"},
                1, "- `tests/bl3.rs`: 1 test removed", "moved to another test file"),
            "an assertion moved into an unused helper inside the test module": (
                {"tests/a.rs": rs_a, "src/lib.rs": lib},
                {"tests/a.rs": rs_a.replace("    assert_eq!(\n        check(guest()),\n        false\n    );\n", ""),
                 "src/lib.rs": lib.replace("mod tests {\n", "mod tests {\n    fn unused() {\n        assert_eq!(\n            check(guest()),\n            false\n        );\n    }\n")},
                1, "- `tests/a.rs`: 1 assertion removed", "moved to another test file"),
            "an assertion moved into a test inside the test module": (
                {"tests/a.rs": rs_a, "src/lib.rs": lib},
                {"tests/a.rs": rs_a.replace("    assert_eq!(\n        check(guest()),\n        false\n    );\n", ""),
                 "src/lib.rs": lib.replace("    fn t() { assert!(super::f()); }\n", "    fn t() { assert!(super::f()); }\n    #[test]\n    fn deny() {\n        assert_eq!(\n            check(guest()),\n            false\n        );\n    }\n")},
                0, "1 assertion moved", "removed"),
            "a test-only module widened to a feature": (
                {"src/lib.rs": "pub fn f() {}\n#[cfg(test)]\npub mod test_utils;\n"},
                {"src/lib.rs": 'pub fn f() {}\n#[cfg(any(test, feature = "test-utils"))]\npub mod test_utils;\n'},
                0, None, "condition"),
            "a test-only module narrowed inside any()": (
                {"src/lib.rs": "pub fn f() {}\n#[cfg(test)]\npub mod test_utils;\n"},
                {"src/lib.rs": "pub fn f() {}\n#[cfg(any(all(test, unix), doc))]\npub mod test_utils;\n"},
                1, "compiled only under a condition", None),
            "a test moved to another file beside a new conditional test": (
                {"tests/a2.rs": "#[test]\nfn old_case() {\n    assert!(f());\n}\n#[test]\nfn stays() {\n    assert!(g());\n}\n"},
                {"tests/a2.rs": "#[test]\nfn stays() {\n    assert!(g());\n}\n#[test]\n#[cfg(unix)]\nfn unix_only() {\n    assert!(h());\n}\n",
                 "tests/b2.rs": "#[test]\nfn old_case() {\n    assert!(f());\n}\n"},
                0, None, "renamed"),
        }
        for name, (base, head, want, must, mustnt) in cases.items():
            with self.subTest(name=name):
                for path, text in base.items():
                    self.r.write(path, text)
                self.base = self.r.commit("before " + name)
                for path, text in head.items():
                    self.r.write(path, text)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, want, out)
                if must:
                    self.assertIn(must, out)
                if mustnt:
                    self.assertNotIn(mustnt, out)
                self.r.git("reset", "-q", "--hard", self.base)
                self.r.git("clean", "-qfd")
                for path in base:
                    self.r.remove(path)
                self.base = self.r.commit("clean up " + name)

    def test_coderabbit_earlier_round_cases(self):
        """Findings from CodeRabbit's reviews of 09604c7 to 272292a."""
        t = "test('a', () => {\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});\n"
        go = 'package a\nimport "testing"\nfunc TestA(t *testing.T) { require.Equal(t, 1, f()) }\n'
        cs = "public class T {\n  [Fact]\n  public void A() {\n    Assert.Equal(1, f());\n  }\n}\n"
        two = ("pub fn f()->bool{true}\npub fn g()->bool{true}\n#[cfg(test)]\nmod one {\n    #[test]\n    fn checks() { assert!(super::f()); }\n}\n"
               "#[cfg(test)]\nmod two {\n    #[test]\n    fn checks() { assert!(super::g()); }\n}\n")
        cases = {
            "assert 1 == len(rows) can fail": (
                {"tests/test_r.py": "def test_r():\n    assert ok\n"},
                {"tests/test_r.py": "def test_r():\n    assert ok\n    assert 1 == len(rows)\n"}, 0, None, "cannot fail"),
            "assert 1, with a message, cannot fail": (
                {"tests/test_r.py": "def test_r():\n    assert ok\n"},
                {"tests/test_r.py": "def test_r():\n    assert ok\n    assert 1, 'always'\n"}, 1, "cannot fail", None),
            "a rename into Jest's __tests__ is still collected": (
                {"test/a.test.js": t}, {("mv", "test/a.test.js", "__tests__/a.js"): None}, 0, None, "no longer collects"),
            "a Go test renamed to fewer platforms": (
                {"pkg/a_windows_test.go": go}, {("mv", "pkg/a_windows_test.go", "pkg/a_windows_arm64_test.go"): None},
                1, "renamed to run on fewer platforms", None),
            "a skip call quoted in a comment": (
                {"test/a.test.js": t}, {"test/a.test.js": "// test.skip('example', () => {});\n" + t}, 0, None, "switched off"),
            "an assertion moved into a C# verbatim string": (
                {"tests/T.cs": cs}, {"tests/T.cs": cs.replace("    Assert.Equal(1, f());\n", '    var s = @"\n    Assert.Equal(1, f());\n    "" quoted "" ";\n')},
                1, "1 assertion removed", None),
            "a C# generic assertion removed": (
                {"tests/U.cs": "public class U {\n  [Fact]\n  public void A() {\n    Assert.Throws<ArgumentException>(() => f());\n    Assert.True(ok);\n  }\n}\n"},
                {"tests/U.cs": "public class U {\n  [Fact]\n  public void A() {\n    Assert.True(ok);\n  }\n}\n"},
                1, "1 assertion removed", None),
            "two removals cannot share one landed line": (
                {"test/x.test.js": "test('x', () => {\n  expect(value).toBe(1);\n  expect(k).toBe(1);\n});\n",
                 "test/y.test.js": "test('y', () => {\n  expect(value).toBe(1);\n  expect(k).toBe(1);\n});\n"},
                {"test/x.test.js": "test('x', () => {\n  expect(k).toBe(1);\n});\n",
                 "test/y.test.js": "test('y', () => {\n  expect(k).toBe(1);\n});\n",
                 "test/z.test.js": "test('z', () => {\n  expect(value).toBe(1);\n});\n"},
                1, "1 assertion removed", None),
            "a skip option on a test named by an expression": (
                {"test/n.test.js": "test(name, { skip: false }, () => {\n  expect(a).toBe(1);\n});\n"},
                {"test/n.test.js": "test(name, { skip: true }, () => {\n  expect(a).toBe(1);\n});\n"},
                1, "test option", None),
            "same-named Rust tests in two modules keep their own conditions": (
                {"src/lib.rs": two},
                {"src/lib.rs": two.replace("    #[test]\n    fn checks() { assert!(super::f()); }", "    #[test]\n    #[cfg(any())]\n    fn checks() { assert!(super::f()); }")},
                1, "one::checks", None),
        }
        for name, (base, head, want, must, mustnt) in cases.items():
            with self.subTest(name=name):
                for path, text in base.items():
                    self.r.write(path, text)
                self.base = self.r.commit("before " + name)
                for key, text in head.items():
                    if isinstance(key, tuple):
                        os.makedirs(os.path.dirname(os.path.join(self.r.dir, key[2])) or self.r.dir, exist_ok=True)
                        self.r.git("mv", key[1], key[2])
                    else:
                        self.r.write(key, text)
                code, out, _ = self.integrity("--enforce")
                self.assertEqual(code, want, out)
                if must:
                    self.assertIn(must, out)
                if mustnt:
                    self.assertNotIn(mustnt, out)
                self.r.git("reset", "-q", "--hard", self.base)
                self.r.git("clean", "-qfd")
                for path in base:
                    self.r.remove(path)
                self.base = self.r.commit("clean up " + name)

    def test_a_cfg_on_a_production_rust_module_is_not_a_test_condition(self):
        base = ("pub fn f() -> u8 { 1 }\nmod serde_impl;\npub mod unix {\n    pub fn g() {}\n}\nmod attestation {\n    pub fn h() {}\n}\n"
                "#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() { assert_eq!(super::f(), 1); }\n}\n")
        self.r.write("src/lib.rs", base)
        self.base = self.r.commit("lib")
        self.r.write("src/lib.rs", base.replace("mod attestation {", "#[cfg(feature = \"tpm\")]\nmod attestation {").replace("mod serde_impl;", '#[cfg(feature = "serde")]\nmod serde_impl;')
                     .replace("pub mod unix", "#[cfg(unix)]\npub mod unix"))
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)
        # The tests module gaining the same kind of condition is still found.
        self.r.write("src/lib.rs", base.replace("#[cfg(test)]\nmod tests", "#[cfg(test)]\n#[cfg(unix)]\nmod tests"))
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("compiled only under a condition", out)

    def test_existing_conditions_are_read_as_code_and_left_alone(self):
        # A comment between attributes at the base, and a Go constraint kept as it
        # was: an unrelated edit to either file is quiet.
        self.r.write("tests/k.rs", "#[cfg(windows)]\n// only on windows\n#[test]\nfn k() {\n    assert_eq!(f(), 1);\n}\n")
        self.r.write("src/k_test.go", "//go:build linux\n\npackage k\nfunc TestK(t *testing.T) {\n\trequire.Equal(t, 1, f())\n}\n")
        self.base = self.r.commit("conditions")
        self.r.write("tests/k.rs", "#[cfg(windows)]\n// only on windows, see the issue\n#[test]\nfn k() {\n    assert_eq!(f(), 1);\n}\n")
        self.r.write("src/k_test.go", "//go:build linux\n\npackage k\n\n// TestK checks f.\nfunc TestK(t *testing.T) {\n\trequire.Equal(t, 1, f())\n}\n")
        code, out, o = self.integrity("--enforce")
        self.assertEqual((code, o["findings"]), (0, "0"), out)

    def test_an_edited_go_constraint_is_found(self):
        self.r.write("src/e_test.go", "//go:build linux\n\npackage e\nfunc TestE(t *testing.T) {}\n")
        self.base = self.r.commit("constraint")
        self.r.write("src/e_test.go", "//go:build linux && ignore\n\npackage e\nfunc TestE(t *testing.T) {}\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("a build constraint added or changed", out)

    def test_a_skip_option_after_a_nested_object_is_found(self):
        self.r.write("test/o.test.js", "test(`x ${n}`, { retry: { n: 1 }, skip: true }, () => {});\n")
        code, out, _ = self.integrity("--enforce")
        self.assertEqual(code, 1, out)
        self.assertIn("test option", out)

    def test_shadow_mode_reports_but_passes(self):
        self.r.write("test/app.test.js", "test.skip('adds', () => {});\n")
        code, out, o = self.integrity()
        self.assertEqual(code, 0)
        self.assertNotEqual(o["findings"], "0")
        self.assertIn("::warning", out)
        self.assertIn("shadow", out)


class Scanner(unittest.TestCase):
    """The comment and string scanner on its own: what a two-sided count can hide."""

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, os.path.dirname(SCRIPT))
        import verify
        cls.v = verify
        sys.path.pop(0)

    def count(self, path, text):
        return self.v.tally(self.v.code_only(path, text))

    def test_every_line_break_is_kept(self):
        for path, text in [
            ("a.test.js", "a\n/* one\ntwo\nthree */ b\n`x\ny`\nc\n"),
            ("tests/test_a.py", 'a\n"""one\ntwo"""\nb # c\n\'\'\'x\ny\'\'\'\nd\n'),
            ("tests/a.rs", "a\n/* x\ny */\n'b'\n"),
        ]:
            with self.subTest(path=path):
                self.assertEqual(len(self.v.code_only(path, text)), len(text.splitlines()))

    def test_strings_hide_comment_markers_and_assertions(self):
        self.assertEqual(self.count("a.test.js", "const g = '/files/*'; expect(a).toBe(1);\nexpect(b).toBe(2);\n"), (2, 0))
        self.assertEqual(self.count("a.test.js", "const u = \"http://x\"; expect(a).toBe(1);\n"), (1, 0))
        self.assertEqual(self.count("a.test.js", "log('expect(a).toBe(1)');\n"), (0, 0))
        self.assertEqual(self.count("tests/test_a.py", 's = "#"; assert s\nx = 1  # assert gone\n'), (1, 0))

    def test_a_template_placeholder_may_hold_an_odd_backtick_or_a_brace_in_a_string(self):
        for text in ["const a = `x ${`y`} z`; expect(a).toBe(1);\n",
                     "const b = `x ${f(\"}\")} z`; expect(b).toBe(1);\n",
                     "const c = `x ${g('`')} z`; expect(c).toBe(1);\n",
                     "const d = `x ${`}`} z`; expect(d).toBe(1);\n"]:
            with self.subTest(text=text):
                lines, clean = self.v.scan("a.test.js", text)
                self.assertTrue(clean, text)
                self.assertEqual(self.v.tally(lines), (1, 0))

    def test_the_test_option_rule_takes_any_name_and_does_not_backtrack(self):
        rule = next(p for p, what in self.v.SWITCHED_OFF if "test option" in what)
        for line in ["test(name, { skip: true }, () => {})", "test(getName(), { skip: true }, () => {})",
                     "test(prefix + name, { only: true }, () => {})", "it(``, { todo: 1 }, () => {})",  # a template name, as the scan leaves it
                     "test('', { retry: { n: 1 }, skip: true }, () => {})"]:
            with self.subTest(line=line):
                self.assertTrue(rule.search(line), line)
        for line in ["test(name, { skip: false }, () => {})", "test('a', () => { run({ skip: true }); })"]:
            with self.subTest(line=line):
                self.assertFalse(rule.search(line), line)
        # A long name with no options: the rule must give up quickly.
        start = time.monotonic()
        rule.search("test(" + "a" * 20000 + " )")
        rule.search("test(\"" + "\\" * 4000 + "x\" )")
        self.assertLess(time.monotonic() - start, 1)

    def test_a_rust_lifetime_is_not_a_string(self):
        self.assertEqual(self.count("tests/l.rs", "let s: &'static str = \"a\"; assert_eq!(f(s), \"a\");\n"), (1, 0))
        self.assertEqual(self.count("tests/l.rs", "let c = '\\''; assert!(ok(c));\n"), (1, 0))
        # A char literal holding a double quote must not open a string.
        self.assertEqual(self.count("tests/l.rs", "let q = '\"'; assert!(ok(q));\n"), (1, 0))

    def test_escapes_line_ends_and_backticks(self):
        # An escaped quote does not end a string.
        self.assertEqual(self.count("a.test.js", 'const s = "a\\"b"; expect(a).toBe(1);\n'), (1, 0))
        # A single or double quote left open ends with its line.
        self.assertEqual(self.count("a.test.js", "const s = 'open\nexpect(a).toBe(1);\n"), (1, 0))
        # A backtick is a string in JS: a comment marker inside it is not a comment.
        self.assertEqual(self.count("a.test.js", "const t = `/*`;\nexpect(a).toBe(1);\n"), (1, 0))
        # And a scan that ends inside a literal says so.
        self.assertFalse(self.v.scan("a.test.js", "const t = `open\nexpect(a).toBe(1);\n")[1])
        self.assertTrue(self.v.scan("a.test.js", "const t = `x`;\n")[1])

    def scans_clean(self, path, text, expected):
        lines, clean = self.v.scan(path, text)
        self.assertTrue(clean, text)
        self.assertEqual(self.v.tally(lines), expected, text)
        self.assertEqual(len(lines), len(text.splitlines()), text)

    def test_language_literals_scan_clean(self):
        # JS regular expressions holding /*, a class with /, and a backtick.
        self.scans_clean("a.test.js", "const r = /\\/*$/;\nconst c = /[/*]/;\nconst t = /`/;\nexpect(a).toBe(1);\n", (1, 0))
        # Division is not a regex.
        self.scans_clean("a.test.js", "const x = a / b / c; expect(x).toBe(1);\n", (1, 0))
        # The assertion inside the division operand counts; inside a regex it does not.
        self.scans_clean("a.test.js", "const y = 12 / (expect(actual).toBe(1), 2) / 3;\n", (1, 0))
        self.scans_clean("a.test.js", "const z = /(expect(actual).toBe(1), 2)/;\n", (0, 0))
        # Go raw strings have no escapes.
        self.scans_clean("x_test.go", "var p = `C:\\`\nfunc TestX(t *testing.T) { require.Equal(t, 1, x()) }\n", (1, 1))
        # Rust strings span lines; raw strings close on their own hashes.
        self.scans_clean("tests/s.rs", "let s = \"one\n/* two\";\n#[test]\nfn t() { assert!(ok()); }\n", (1, 1))
        self.scans_clean("tests/r.rs", "let s = r#\"say \"assert!(no)\"\n\"#;\n#[test]\nfn t() { assert!(ok()); }\n", (1, 1))

    def test_every_unclosed_literal_is_reported(self):
        for path, text in [
            ("a.test.js", "/* never closed\nexpect(a).toBe(1);\n"),
            ("a.test.js", "const t = `never closed\nexpect(a).toBe(1);\n"),
            ("tests/test_a.py", '"""never closed\nassert a\n'),
            ("tests/a.rs", 'let s = r#"never closed\nassert!(a);\n'),
            ("tests/a.rs", 'let s = "never closed\nassert!(a);\n'),
            ("a_test.go", "var s = `never closed\nrequire.Equal(t, 1, a)\n"),
        ]:
            with self.subTest(path=path, text=text):
                self.assertFalse(self.v.scan(path, text)[1])

    def test_where_a_slash_starts_a_regex(self):
        # After an operator: a regex holding /* is not a comment.
        self.scans_clean("a.test.js", "const x = a + /\\/*/.source;\nexpect(a).toBe(1);\n", (1, 0))
        # After a keyword.
        self.scans_clean("a.test.js", "function f() { return /\\/*/.test(s); }\nexpect(a).toBe(1);\n", (1, 0))
        # At the start of a line, and after a line break (no semicolon).
        self.scans_clean("a.test.js", "/\\/*/.test(s);\nexpect(a).toBe(1);\n", (1, 0))
        self.scans_clean("a.test.js", "a = b\n/\\/*/.test(x)\nexpect(a).toBe(1);\n", (1, 0))
        # A class holding / and an escaped / do not end the regex early.
        self.scans_clean("a.test.js", "const r = /[/]\\/*$/;\nexpect(a).toBe(1);\n", (1, 0))
        self.scans_clean("a.test.js", "const r = /\\/\\/*/;\nexpect(a).toBe(1);\n", (1, 0))
        # After a regex, a / is division.
        self.scans_clean("a.test.js", "const r = /a/ / expect(b).toBe(1) / 2;\n", (1, 0))
        # After a closing parenthesis it is division: what follows is code.
        self.scans_clean("a.test.js", "const r = (a) / expect(b).toBe(1) / c;\n", (1, 0))

    def test_rust_char_escapes(self):
        self.scans_clean("tests/c.rs", "let c = '\\\"'; assert!(ok(c));\n", (1, 0))

    def test_an_assert_after_a_semicolon_counts(self):
        self.assertEqual(self.count("tests/test_a.py", "x = f(); assert x == 1\n"), (1, 0))


if __name__ == "__main__":
    unittest.main()
