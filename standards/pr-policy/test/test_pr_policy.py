"""Tests for standards/pr-policy/pr_policy.py.

Each test builds a real git repository in a temp directory, makes a base commit
and one or more branch commits, and runs the script exactly as the workflow
does. Every rule is shown both catching what it is for and staying quiet on a
change it must allow.

    python3 -m unittest discover -s standards/pr-policy/test -v

Standard library only; nothing is installed and no network is used.
"""

import itertools
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SCRIPT = os.path.join(ROOT, "pr_policy.py")
WORKFLOW = os.path.join(os.path.dirname(os.path.dirname(ROOT)), ".github", "workflows", "pr-policy.yml")

DAY = 86400
T0 = 1_800_000_000  # a fixed "now" far from any real clock

GIT_LOCATION = ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
                "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX", "GIT_NAMESPACE", "GIT_CEILING_DIRECTORIES")
POLICY_ENV = ("PR_POLICY_LANE", "PR_POLICY_LANE_VAR", "PR_AUTHOR", "PR_LABELS", "PR_BODY", "PR_HEAD_REF",
              "GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY", "PR_BASE_REF", "PR_HEAD_REPO", "PR_BASE_REPO")


def clean_env():
    return {k: v for k, v in os.environ.items() if k not in GIT_LOCATION and k not in POLICY_ENV}


def load_json(path):
    with open(path) as fh:
        return json.load(fh)


ALL_RULES = {"size": True, "tests-with-change": True, "branch-age": True, "coverage": True}
_ALL_ENFORCED = []


def all_enforced():
    """The org limits with every rule blocking, so each rule's own tests see it fail. What ships is in Shipped*."""
    if not _ALL_ENFORCED:
        tmp = tempfile.TemporaryDirectory()
        path = os.path.join(tmp.name, "limits.json")
        with open(path, "w") as fh:
            json.dump({**load_json(os.path.join(ROOT, "limits.json")), "enforced_rules": ALL_RULES}, fh)
        _ALL_ENFORCED.extend([tmp, path])
    return _ALL_ENFORCED[1]


def lines(n, tag="line"):
    return "".join(f"{tag} {i}\n" for i in range(n))


class Repo:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@example.invalid")
        self.git("config", "user.name", "T")
        self.git("config", "commit.gpgsign", "false")

    def close(self):
        self.tmp.cleanup()

    def git(self, *args, env=None):
        e = clean_env()
        e.update(env or {})
        p = subprocess.run(["git", *args], cwd=self.dir, capture_output=True, text=True, env=e)
        if p.returncode != 0:
            raise RuntimeError(f"git {args} failed: {p.stderr}")
        return p.stdout.strip()

    def commit(self, files, msg="c", when=T0, author=None, committer=None):
        """files maps path to text, bytes or None (delete). Returns the sha."""
        who = {}
        for role, value in (("AUTHOR", author), ("COMMITTER", committer)):
            if value:
                who.update({f"GIT_{role}_NAME": value, f"GIT_{role}_EMAIL": value})
        for path, content in files.items():
            full = os.path.join(self.dir, path)
            if content is None:
                os.remove(full)
                continue
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, "wb") as f:
                f.write(content if isinstance(content, bytes) else content.encode())
        self.git("add", "-A")
        stamp = f"{when} +0000"
        self.git("commit", "-q", "--allow-empty", "-m", msg,
                 env={"GIT_AUTHOR_DATE": stamp, "GIT_COMMITTER_DATE": stamp, **who})
        return self.git("rev-parse", "HEAD")

    def branch(self, name="feature"):
        self.git("checkout", "-q", "-b", name)

    def run(self, *args, env=None, script_args=True):
        e = clean_env()
        e.update(env or {})
        p = subprocess.run([sys.executable, "-I", SCRIPT, *args], cwd=self.dir, capture_output=True,
                           text=True, env=e)
        return p

    def check(self, base, head, *extra, lane="enforce", now=T0, env=None, raw=False, shipped=False):
        if "--limits" not in extra and not shipped:
            extra = ("--limits", all_enforced(), *extra)
        args = ["check", "--base", base, "--head", head, "--lane", lane, "--now", str(now), "--json", *extra]
        p = self.run(*args, env=env)
        if raw:
            return p
        try:
            data = json.loads(p.stdout.strip().splitlines()[-1]) if p.stdout.strip() else None
        except json.JSONDecodeError:
            data = None
        return p.returncode, data, p


RENOVATE = "29139614+renovate[bot]@users.noreply.github.com"
REASON = {"PR_BODY": "waiver-reason: pure type rename, no behaviour"}


def rules(data):
    return sorted({f["rule"] for f in data["findings"] if f["severity"] == "violation"})


def notes(data):
    return sorted({f["rule"] for f in data["findings"] if f["severity"] == "note"})


_BRANCHES = itertools.count(1)


class Base(unittest.TestCase):
    def repo_with(self, config):
        """A base commit that sets the repository file, on a branch of its own (unique for the whole run)."""
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": json.dumps(config)}, "cfg")
        self.r.branch(f"cfg-{next(_BRANCHES)}")
        return b2

    def limits_file(self, limits, shipped=False):
        """A copy of the org limits, edited, kept outside the repository under test."""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = os.path.join(tmp.name, "limits.json")
        with open(path, "w") as fh:
            json.dump(limits if shipped else {**limits, "enforced_rules": ALL_RULES}, fh)
        return path

    def setUp(self):
        self.r = Repo()
        self.addCleanup(self.r.close)
        self.base = self.r.commit({"README.md": "x\n", "src/app.ts": "export const a = 1\n"}, "base")
        self.r.branch()


class SizeRule(Base):
    def test_small_change_passes(self):
        h = self.r.commit({"src/app.ts": lines(50), "src/app.test.ts": lines(10)})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)
        self.assertNotIn("size", rules(d))

    def test_over_limit_is_flagged_and_fails_in_enforce(self):
        h = self.r.commit({"src/app.ts": lines(650), "src/app.test.ts": lines(30)})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 1)
        self.assertEqual(rules(d), ["size"])

    def test_limit_is_inclusive(self):
        # src/app.ts has 1 line at base: 599 new lines is +599 -1 = 600, exactly the limit.
        h = self.r.commit({"src/app.ts": lines(599)})
        rc, d, _ = self.r.check(self.base, h, "--labels", "no-test-needed", env=REASON)
        self.assertEqual(d["stats"]["changed_lines"], 600)
        self.assertNotIn("size", rules(d))
        h2 = self.r.commit({"src/app.ts": lines(600)})
        rc, d, _ = self.r.check(self.base, h2, "--labels", "no-test-needed", env=REASON)
        self.assertEqual(d["stats"]["changed_lines"], 601)
        self.assertIn("size", rules(d))

    def test_lockfile_is_excluded(self):
        h = self.r.commit({"package-lock.json": lines(5000), "pnpm-lock.yaml": lines(900), "Cargo.lock": lines(900),
                           "src/app.ts": lines(5), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)

    def test_generated_and_vendored_are_excluded(self):
        h = self.r.commit({"dist/bundle.js": lines(900),
                           "test/__snapshots__/a.snap": lines(900), "worker-configuration.d.ts": lines(900),
                           "vendor/tankster-ui/x.css": lines(900), "e2e/vendor/checks.mjs": lines(900),
                           "src/gen.generated.ts": "// Code generated by the schema tool. DO NOT EDIT.\n" + lines(900), "src/app.ts": lines(5), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)
        self.assertEqual(d["stats"]["changed_lines"], 7)

    def test_build_and_dist_are_excluded_only_at_the_root(self):
        h = self.r.commit({"src/build/real.ts": lines(600), "packages/a/dist/real.ts": lines(600),
                           "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 1, d)
        self.assertIn("size", rules(d))
        self.assertEqual(d["stats"]["changed_lines"], 1201)

    def test_source_under_a_nested_build_dir_needs_a_test(self):
        h = self.r.commit({"src/build/real.ts": lines(3)})
        rc, d, _ = self.r.check(self.base, h)
        self.assertIn("tests-with-change", rules(d))

    def test_binary_files_count_zero(self):
        h = self.r.commit({"img/logo.png": bytes(range(256)) * 400, "src/app.ts": lines(3), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertNotIn("size", rules(d))

    def test_pure_rename_costs_nothing(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/big.ts": lines(600)}, "big")
        self.r.branch("renamer")
        self.r.git("mv", "src/big.ts", "src/large.ts")
        h = self.r.commit({}, "rename")
        rc, d, _ = self.r.check(b2, h)
        self.assertNotIn("size", rules(d), d)

    def test_exempt_author_skips_size(self):
        h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"}, author=RENOVATE,
                          committer="noreply@github.com")
        rc, d, _ = self.r.check(self.base, h, "--author", "renovate[bot]")
        self.assertEqual(rc, 0, d)

    def test_override_label_waives_size(self):
        h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h, "--labels", json.dumps(["size/override"]), env=REASON)
        self.assertEqual(rc, 0, d)
        self.assertTrue(any(w["rule"] == "size" for w in d["waived"]))

    def test_head_branch_name_never_exempts_a_pull_request(self):
        h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"}, when=T0 - 10 * DAY)
        for ref in ("release/2026-12", "develop", "staging", "feature/x"):
            rc, d, _ = self.r.check(self.base, h, "--head-ref", ref)
            self.assertEqual(rc, 1, ref)
            self.assertIn("size", rules(d), ref)
            self.assertEqual(d["skipped"], [], ref)

    def test_repo_config_cannot_bring_back_a_branch_exemption(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": json.dumps({"exempt_head_branches": ["*"]})}, "cfg")
        self.r.branch("f4")
        h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"})
        rc, d, p = self.r.check(b2, h, "--head-ref", "anything")
        self.assertNotEqual(rc, 0, (d, p.stderr))
        self.assertEqual(d["skipped"] if d else [], [])

    def test_repo_config_from_base_changes_the_limit(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": json.dumps({"max_source_lines": 100})}, "cfg")
        self.r.branch("f2")
        h = self.r.commit({"src/app.ts": lines(150), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(rc, 1, d)
        self.assertIn("size", rules(d))

    def test_pull_request_cannot_loosen_its_own_limit(self):
        h = self.r.commit({".github/pr-policy.json": json.dumps({"max_changed_lines": 100000, "max_source_lines": 100000}),
                           "src/app.ts": lines(900), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 1)
        self.assertIn("size", rules(d))

    def test_invalid_repo_config_falls_back_to_defaults_with_a_note(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": "{not json"}, "cfg")
        self.r.branch("f3")
        h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h)
        self.assertIn("size", rules(d))
        self.assertIn("config", notes(d))


class ShippedEnforcement(Base):
    """The limits file as shipped: in the enforce lane only size (and a broken repository file) blocks."""

    def big(self):
        return self.r.commit({"src/app.ts": lines(650), "src/app.test.ts": lines(30)})

    def test_size_blocks(self):
        rc, d, _ = self.r.check(self.base, self.big(), shipped=True)
        self.assertEqual(rc, 1, d)
        self.assertEqual(rules(d), ["size"])

    def test_size_override_with_a_reason_passes(self):
        rc, d, _ = self.r.check(self.base, self.big(), "--labels", "size/override", env=REASON, shipped=True)
        self.assertEqual(rc, 0, d)

    def test_other_rules_report_without_blocking(self):
        h = self.r.commit({"src/app.ts": lines(10)}, when=T0 - 30 * DAY)
        rc, d, p = self.r.check(self.base, h, shipped=True)
        self.assertEqual(rc, 0, d)
        self.assertEqual(rules(d), [])
        self.assertIn("tests-with-change", notes(d))
        self.assertIn("branch-age", notes(d))
        self.assertIn("not blocking yet", p.stdout)

    def test_a_repository_file_cannot_change_what_is_enforced(self):
        b2 = self.repo_with({"enforced_rules": {"size": False}})
        rc, d, _ = self.r.check(b2, self.big(), shipped=True)
        self.assertNotEqual(rc, 0, d)

    def test_a_limits_file_that_stops_enforcing_size_is_an_error(self):
        org = load_json(os.path.join(ROOT, "limits.json"))
        h = self.big()
        for bad in (None, {}, "size", {"size": False}, {"size": True, "nonsense": True}, {"size": True, "coverage": "no"}):
            with self.subTest(bad=bad):
                p = self.r.check(self.base, h, "--limits", self.limits_file({**org, "enforced_rules": bad}, shipped=True), raw=True)
                self.assertEqual(p.returncode, 2, p.stdout + p.stderr)


class SourceSizeRule(Base):
    """Owner decision, 19 Dec: the size rule counts hand-written source lines. Tests, fixtures, snapshots,
    docs, generated files and lockfiles do not count toward the source limit; a ceiling on the total stays."""

    def limits(self):
        return load_json(os.path.join(ROOT, "limits.json"))

    def test_limits_file_has_the_agreed_keys(self):
        lim = self.limits()
        self.assertEqual(lim["max_source_lines"], 600)
        self.assertEqual(lim["max_changed_lines"], 2000)
        self.assertEqual(lim["max_branch_age_days"], 2)
        self.assertIsInstance(lim["exclude"], dict)
        self.assertEqual(sorted(lim["non_source"]),
                         ["docs", "fixtures", "generated", "lockfiles", "snapshots", "tests"])
        for globs in lim["non_source"].values():
            self.assertIsInstance(globs, list)
        self.assertTrue(any(k.startswith("target_") for k in lim), "the plan's target is documented as a target_ key")

    def test_lots_of_tests_and_a_little_source_passes_the_source_rule_but_fails_the_total_ceiling(self):
        h = self.r.commit({"src/app.ts": lines(100), "src/app.test.ts": lines(3000)})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(d["stats"]["source_lines"], 100 + 1)  # +100 new lines, -1 old line
        self.assertEqual(rules(d), ["size"])
        msgs = [f["message"] for f in d["findings"] if f["rule"] == "size"]
        self.assertEqual(len(msgs), 1)
        self.assertIn("ceiling", msgs[0])
        self.assertEqual(rc, 1)

    def test_tests_up_to_the_ceiling_with_little_source_pass(self):
        h = self.r.commit({"src/app.ts": lines(100), "src/app.test.ts": lines(1500)})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)
        self.assertEqual(d["stats"]["source_lines"], 101)
        self.assertEqual(d["stats"]["changed_lines"], 1601)

    def test_seven_hundred_source_lines_fail_the_source_rule(self):
        h = self.r.commit({"src/app.ts": lines(700), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 1)
        self.assertEqual(rules(d), ["size"])
        self.assertIn("source", [f for f in d["findings"] if f["rule"] == "size"][0]["message"])

    def test_source_limit_is_inclusive(self):
        h = self.r.commit({"src/app.ts": lines(599), "src/app.test.ts": "t\n"})  # +599 -1 = 600
        d = self.r.check(self.base, h)[1]
        self.assertEqual(d["stats"]["source_lines"], 600)
        self.assertNotIn("size", rules(d))
        h2 = self.r.commit({"src/app.ts": lines(600)})
        d = self.r.check(self.base, h2)[1]
        self.assertEqual(d["stats"]["source_lines"], 601)
        self.assertIn("size", rules(d))

    def test_fixtures_docs_snapshots_generated_and_lockfiles_do_not_count_as_source(self):
        h = self.r.commit({"test/fixtures/data.ts": lines(300), "docs/guide.md": lines(300),
                           "src/__snapshots__/a.snap": lines(300), "src/api.generated.ts": "// Code generated by the schema tool. DO NOT EDIT.\n" + lines(300),
                           "package-lock.json": lines(300), "src/app.ts": lines(10), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)
        self.assertEqual(d["stats"]["source_lines"], 11)

    def test_non_source_that_is_not_excluded_counts_in_the_total_only(self):
        h = self.r.commit({"fixtures/a.json": lines(1200), "docs/a.md": lines(1200), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(d["stats"]["source_lines"], 0)
        self.assertEqual(d["stats"]["changed_lines"], 2401)
        self.assertEqual(rules(d), ["size"])

    def test_unknown_extensions_count_as_source(self):
        h = self.r.commit({"src/thing.zig": lines(650), "src/app.test.ts": "t\n"})
        d = self.r.check(self.base, h)[1]
        self.assertEqual(d["stats"]["source_lines"], 650)
        self.assertIn("size", rules(d))
        h2 = self.r.commit({"scripts/run.weird": lines(650), "Makefile": lines(650)})
        d = self.r.check(self.base, h2)[1]
        self.assertIn("size", rules(d))

    def test_test_globs_are_matched_the_way_excludes_are_root_versus_any_depth(self):
        # a test-named file matches at any depth; a test directory counts only at the root (see the
        # TestPathsAndMarkers class for a test directory below the root)
        h = self.r.commit({"packages/a/test/helpers.test.ts": lines(300), "packages/a/foo_test.go": lines(300),
                           "packages/a/src/a.test.tsx": lines(300), "src/app.ts": lines(5)})
        d = self.r.check(self.base, h)[1]
        self.assertEqual(d["stats"]["source_lines"], 6)

    def test_a_source_dir_that_merely_contains_a_test_like_word_still_counts(self):
        h = self.r.commit({"src/contest/engine.ts": lines(650), "src/attestation.ts": lines(10)})
        d = self.r.check(self.base, h)[1]
        self.assertGreaterEqual(d["stats"]["source_lines"], 660)
        self.assertIn("size", rules(d))

    def test_binary_files_count_zero_in_both(self):
        h = self.r.commit({"img/logo.png": bytes(range(256)) * 400, "src/app.test.ts": "t\n"})
        d = self.r.check(self.base, h)[1]
        self.assertEqual(d["stats"]["source_lines"], 0)
        self.assertEqual(d["stats"]["changed_lines"], 1)

    def test_pure_rename_costs_nothing_in_both(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/big.ts": lines(600)}, "big")
        self.r.branch("renamer2")
        self.r.git("mv", "src/big.ts", "src/large.ts")
        h = self.r.commit({}, "rename")
        d = self.r.check(b2, h)[1]
        self.assertEqual(d["stats"]["source_lines"], 0)
        self.assertNotIn("size", rules(d))

    def test_deleting_source_counts_as_source(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/big.ts": lines(700)}, "big")
        self.r.branch("deleter")
        h = self.r.commit({"src/big.ts": None, "src/app.test.ts": "t\n"})
        d = self.r.check(b2, h)[1]
        self.assertEqual(d["stats"]["source_lines"], 700)
        self.assertIn("size", rules(d))

    def test_override_label_with_reason_waives_both_limits(self):
        h = self.r.commit({"src/app.ts": lines(500), "src/app.test.ts": lines(3000)})
        rc, d, _ = self.r.check(self.base, h, "--labels", json.dumps(["size/override"]), env=REASON)
        self.assertEqual(rc, 0, d)
        self.assertEqual([w["rule"] for w in d["waived"]], ["size"])

    def test_override_label_without_reason_does_not_waive_in_enforce(self):
        h = self.r.commit({"src/app.ts": lines(700), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h, "--labels", json.dumps(["size/override"]))
        self.assertEqual(rc, 1)


    def test_repo_config_cannot_raise_the_source_limit(self):
        b2 = self.repo_with({"max_source_lines": 900})
        h = self.r.commit({"src/app.ts": lines(700), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(rc, 1, d)
        self.assertIn("size", rules(d))
        self.assertIn("config", notes(d))

    def test_repo_config_cannot_raise_the_total_ceiling(self):
        b2 = self.repo_with({"max_changed_lines": 100000})
        h = self.r.commit({"src/app.ts": lines(10), "src/app.test.ts": lines(3000)})
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(rc, 1, d)
        self.assertIn("size", rules(d))

    def test_repo_config_cannot_raise_the_branch_age(self):
        b2 = self.repo_with({"max_branch_age_days": 30})
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"}, when=T0 - 9 * DAY)
        rc, d, _ = self.r.check(b2, h)
        self.assertIn("branch-age", rules(d))

    def test_repo_config_may_tighten_each_limit(self):
        b2 = self.repo_with({"max_source_lines": 50, "max_changed_lines": 200, "max_branch_age_days": 1})
        h = self.r.commit({"src/app.ts": lines(80), "src/app.test.ts": "t\n"}, when=T0 - 1.5 * DAY)
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(rules(d), ["branch-age", "size"])
        h = self.r.commit({"src/app.ts": lines(10), "src/app.test.ts": lines(300)}, when=T0)
        d = self.r.check(b2, h)[1]
        self.assertIn("size", rules(d))

    def test_malformed_source_limit_in_repo_config_is_exit_2(self):
        b2 = self.repo_with({"max_source_lines": "lots"})
        h = self.r.commit({"src/app.ts": lines(3), "src/app.test.ts": "t\n"})
        p = self.r.check(b2, h, raw=True)
        self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))
        self.assertIn("max_source_lines", p.stderr)

    def test_extra_exclude_is_ignored_so_a_repository_cannot_hide_code(self):
        b2 = self.repo_with({"extra_exclude": ["generated-by-us/", "*.sh"]})
        h = self.r.commit({"generated-by-us/x.ts": lines(900), "scripts/run.sh": lines(500),
                           "src/app.ts": lines(5), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(rc, 1, d)
        self.assertIn("size", rules(d))
        self.assertIn("config", notes(d))



def stats(d):
    s = d["stats"]
    return s["source_lines"], s["comment_lines"], s["blank_lines"]


class CommentAwareSourceCount(Base):
    """Owner decision, 19 Dec: comment-only, blank and whitespace-only lines do not count toward the source
    limit (they still count toward the total ceiling). A line with code and a trailing comment is source."""

    def add(self, path, text, tests=True):
        files = {path: text}
        if tests:
            files["src/x.test.ts"] = "t\n"
        h = self.r.commit(files)
        rc, d, p = self.r.check(self.base, h)
        self.assertIsNotNone(d, p.stderr)
        return rc, d

    def test_comment_only_lines_are_not_source(self):
        rc, d = self.add("src/a.ts", "// one\n// two\n  // three\nexport const a = 1\n")
        self.assertEqual(stats(d), (1, 3, 0))

    def test_stats_have_the_new_keys(self):
        d = self.add("src/a.ts", "export const a = 1\n")[1]
        for key in ("source_lines", "comment_lines", "blank_lines"):
            self.assertIn(key, d["stats"])

    def test_code_with_a_trailing_comment_is_source(self):
        d = self.add("src/a.ts", "export const a = 1 // why\nexport const b = 2 /* why */\n")[1]
        self.assertEqual(stats(d), (2, 0, 0))

    def test_a_block_comment_changed_entirely_is_not_source(self):
        d = self.add("src/a.ts", "/**\n * one\n * two\n */\nexport const a = 1\n")[1]
        self.assertEqual(stats(d), (1, 4, 0))

    def test_a_one_line_block_comment_is_a_comment(self):
        d = self.add("src/a.ts", "/* hi */\nexport const a = 1\n")[1]
        self.assertEqual(stats(d), (1, 1, 0))

    def test_a_changed_line_inside_an_unchanged_block_comment_is_a_comment(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/b.ts": "/*\n one\n two\n three\n*/\nexport const b = 1\n"}, "b")
        self.r.branch("blk")
        h = self.r.commit({"src/b.ts": "/*\n one\n TWO CHANGED\n three\n*/\nexport const b = 1\n", "src/x.test.ts": "t\n"})
        d = self.r.check(b2, h)[1]
        self.assertEqual(stats(d), (0, 2, 0))

    def test_a_block_opened_on_a_code_line_counts_that_line_only(self):
        d = self.add("src/a.ts", "run() /* open\nstill comment\nmore */ done()\nexport const a = 1\n")[1]
        # a block opened after code: the classifier is not sure what follows, so the rest of the file is source
        self.assertEqual(stats(d), (4, 0, 0))

    def test_a_removed_comment_is_not_source(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/c.ts": "// a\n// b\nexport const c = 1\n"}, "c")
        self.r.branch("rm")
        h = self.r.commit({"src/c.ts": "export const c = 1\n", "src/x.test.ts": "t\n"})
        d = self.r.check(b2, h)[1]
        self.assertEqual(stats(d), (0, 2, 0))

    def test_comment_markers_inside_strings_are_not_comments(self):
        text = ("const a = '// not a comment'\n"
                "const b = \"/* nor this\"\n"
                "const c = `multi\n"
                "// still inside the template\n"
                "line`\n"
                "// a real comment\n")
        d = self.add("src/a.ts", text)[1]
        self.assertEqual(stats(d), (5, 1, 0))

    def test_hash_inside_a_python_string_is_source(self):
        d = self.add("src/a.py", "x = '#not comment'\ny = \"# nor this\"  # real trailing\n# real\n")[1]
        self.assertEqual(stats(d), (2, 1, 0))

    def test_python_docstrings_are_code_strings_and_count_as_source(self):
        d = self.add("src/a.py", '"""Module docstring.\n\nSecond line.\n"""\n\n# comment\nx = 1\n')[1]
        self.assertEqual(stats(d), (4, 1, 2))

    def test_shebang_is_source_but_other_hash_lines_are_comments(self):
        d = self.add("src/run.sh", "#!/bin/sh\n# comment\necho hi\n")[1]
        self.assertEqual(stats(d), (2, 1, 0))

    def test_a_python_shebang_is_source_too(self):
        d = self.add("src/run.py", "#!/usr/bin/env python3\n# comment\nx = 1\n")[1]
        self.assertEqual(stats(d), (2, 1, 0))

    def test_a_hash_line_that_is_not_the_first_is_not_a_shebang(self):
        d = self.add("src/run.sh", "echo hi\n#!/not/a/shebang\n")[1]
        self.assertEqual(stats(d), (1, 1, 0))

    def test_blank_lines_are_not_source(self):
        d = self.add("src/a.ts", "export const a = 1\n\n\n   \nexport const b = 2\n")[1]
        self.assertEqual(stats(d), (2, 0, 3))

    def test_whitespace_only_changes_do_not_count(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/w.ts": "function f() {\nreturn 1\n}\n"}, "w")
        self.r.branch("ws")
        h = self.r.commit({"src/w.ts": "function f() {\n    return 1   \n}\n", "src/x.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(stats(d), (0, 0, 0))
        self.assertEqual(rc, 0, d)

    def test_a_crlf_conversion_does_not_count(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/w.ts": "a()\nb()\nc()\n"}, "w")
        self.r.branch("crlf")
        h = self.r.commit({"src/w.ts": b"a()\r\nb()\r\nc()\r\n"})
        d = self.r.check(b2, h)[1]
        self.assertEqual(stats(d), (0, 0, 0))

    def test_crlf_files_are_classified_like_lf_files(self):
        d = self.add("src/a.ts", b"// c\r\nexport const a = 1\r\n\r\n")[1]
        self.assertEqual(stats(d), (1, 1, 1))

    def test_three_thousand_comment_lines_pass_the_source_rule_but_hit_the_total_ceiling(self):
        rc, d = self.add("src/a.ts", "".join(f"// comment {i}\n" for i in range(3000)))
        self.assertEqual(d["stats"]["source_lines"], 0)
        self.assertEqual(d["stats"]["comment_lines"], 3000)
        self.assertEqual(rc, 1, d)
        msgs = [f["message"] for f in d["findings"] if f["rule"] == "size"]
        self.assertEqual(len(msgs), 1, msgs)
        self.assertIn("in total", msgs[0])

    def test_three_thousand_blank_lines_are_not_source_either(self):
        rc, d = self.add("src/a.ts", "export const a = 1\n" + "\n" * 3000)
        self.assertEqual(d["stats"]["source_lines"], 1)
        self.assertEqual(rc, 1, d)

    def test_the_source_message_says_what_is_not_counted(self):
        rc, d = self.add("src/a.ts", lines(700))
        msg = [f["message"] for f in d["findings"] if f["rule"] == "size"][0]
        self.assertIn("comment", msg)
        self.assertIn("blank", msg)

    def test_unknown_extensions_count_every_non_blank_line_as_source(self):
        d = self.add("src/a.weird", "// x\n# y\n/* z */\n-- w\n\nreal\n")[1]
        self.assertEqual(stats(d), (5, 0, 1))

    def test_a_file_that_cannot_be_decoded_counts_every_changed_line_as_source(self):
        d = self.add("src/a.ts", b"// one\n\xff\xfe\n// two\n\n")[1]
        self.assertEqual(stats(d), (4, 0, 0))

    def test_a_removed_line_of_an_undecodable_base_file_counts_as_source(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/u.ts": b"// one\n\xff\n// two\n"}, "u")
        self.r.branch("undec")
        h = self.r.commit({"src/u.ts": "export const u = 1\n", "src/x.test.ts": "t\n"})
        d = self.r.check(b2, h)[1]
        self.assertEqual(stats(d), (4, 0, 0))

    def test_a_file_over_the_classification_cap_counts_as_source(self):
        limits = load_json(os.path.join(ROOT, "limits.json"))
        limits["max_classify_bytes"] = 100
        path = self.limits_file(limits)
        h = self.r.commit({"src/a.ts": "".join(f"// comment {i}\n" for i in range(30)), "src/x.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h, "--limits", path)
        self.assertEqual(stats(d), (30, 0, 0))

    def test_rename_with_a_comment_edit(self):
        self.r.git("checkout", "-q", "main")
        body = "// header\nexport const r = 1\nexport const q = 2\nexport const z = 3\n"
        b2 = self.r.commit({"src/old.ts": body}, "old")
        self.r.branch("mv")
        self.r.git("mv", "src/old.ts", "src/new.ts")
        h = self.r.commit({"src/new.ts": body.replace("// header", "// HEADER CHANGED"), "src/x.test.ts": "t\n"})
        d = self.r.check(b2, h)[1]
        self.assertEqual(stats(d), (0, 2, 0))

    def test_deleting_a_commented_file(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/d.ts": "// a\nexport const d = 1\n"}, "d")
        self.r.branch("del")
        h = self.r.commit({"src/d.ts": None, "src/x.test.ts": "t\n"})
        d = self.r.check(b2, h)[1]
        self.assertEqual(stats(d), (1, 1, 0))

    def test_tests_and_docs_are_not_classified_at_all(self):
        h = self.r.commit({"src/x.test.ts": "// c\nt()\n", "docs/a.md": "# t\n\ntext\n", "src/a.ts": "// c\nexport const a = 1\n"})
        d = self.r.check(self.base, h)[1]
        self.assertEqual(stats(d), (1, 1, 0))

    def test_a_missing_comment_syntax_table_counts_everything_as_source(self):
        limits = load_json(os.path.join(ROOT, "limits.json"))
        del limits["comment_syntax"]
        path = self.limits_file(limits)
        h = self.r.commit({"src/a.ts": "// c\nexport const a = 1\n", "src/x.test.ts": "t\n"})
        d = self.r.check(self.base, h, "--limits", path)[1]
        self.assertEqual(stats(d), (2, 0, 0))

    def test_a_malformed_comment_syntax_table_is_exit_2_in_enforce(self):
        limits = load_json(os.path.join(ROOT, "limits.json"))
        limits["comment_syntax"] = {"ts": {"extensions": ".ts"}}
        path = self.limits_file(limits)
        h = self.r.commit({"src/a.ts": "a\n", "src/x.test.ts": "t\n"})
        p = self.r.check(self.base, h, "--limits", path, raw=True)
        self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))
        self.assertIn("comment_syntax", p.stderr)

    def test_a_repository_cannot_override_the_comment_table(self):
        b2 = self.repo_with({"comment_syntax": {}})
        h = self.r.commit({"src/a.ts": "a\n", "src/x.test.ts": "t\n"})
        p = self.r.check(b2, h, raw=True)
        self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))



class CommentLanguages(Base):
    """Each language in the table, once: what is a comment and what is not."""

    CASES = {
        "src/a.rs": ("/// doc\n//! inner\n// plain\n/* a /* nested */ still */\nlet s = \"// no\";\nfn f<'a>(x: &'a str) {}\nlet c = '\"';\nlet d = 1; // t\n", (4, 4, 0)),
        "src/a.go": ("// c\n/* b */\nvar s = `raw\n// inside\n`\nvar r = '/'\nx := 1 // t\n", (5, 2, 0)),
        "src/A.java": ("// c\n/** d */\nint a = 1; // t\nString s = \"// no\";\n", (2, 2, 0)),
        "src/a.kt": ("/* a /* nested */ b */\nval a = 1\n", (1, 1, 0)),
        "src/a.php": ("<?php\n// c\n/* b */\n$a = 1; // t\n", (2, 2, 0)),
        "src/a.rb": ("# c\nx = '# no'\ny = 1 # t\n", (2, 1, 0)),
        "src/a.yml": ("# c\nname: x # t\nurl: 'http://x#frag'\n", (2, 1, 0)),
        "src/a.toml": ("# c\nkey = \"# no\"\n", (1, 1, 0)),
        "src/a.sql": ("-- c\n/* b */\nselect '--no' from t; -- t\n", (1, 2, 0)),
        "src/a.css": ("/* c */\n.a { color: red; } /* t */\n.b::after { content: \"/*\"; }\n", (2, 1, 0)),
        "src/a.scss": ("// c\n/* b */\n.a { color: red; }\n", (1, 2, 0)),
        "src/a.html": ("<!-- c -->\n<p>hi</p>\n<!--\nb\n-->\n", (1, 4, 0)),
        "src/a.sh": ("# c\necho \"# no\"\necho 'multi\n# inside\nline'\n", (4, 1, 0)),
    }

    def test_each_language(self):
        for path, (text, want) in self.CASES.items():
            with self.subTest(path=path):
                self.r.git("checkout", "-q", "-B", "case", self.base)
                h = self.r.commit({path: text, "src/x.test.ts": "t\n"}, path)
                d = self.r.check(self.base, h)[1]
                self.assertEqual(stats(d), want, d["stats"])

    def test_the_table_covers_every_agreed_language(self):
        table = load_json(os.path.join(ROOT, "limits.json"))["comment_syntax"]
        exts = {e for k, v in table.items() if not k.startswith("_") for e in v["extensions"]}
        for want in (".ts", ".tsx", ".js", ".mjs", ".py", ".rs", ".go", ".sh", ".yml", ".yaml", ".toml", ".sql",
                     ".css", ".html"):
            self.assertIn(want, exts)


class RepoConfigOnlyTightens(Base):
    """Owner decision, 19 Dec: the repository file may only tighten. It cannot switch a check off."""


    def test_exempt_authors_in_the_repo_file_are_ignored_with_a_note(self):
        b2 = self.repo_with({"exempt_authors": ["some-agent"]})
        h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h, "--author", "some-agent")
        self.assertEqual(rc, 1, d)
        self.assertEqual(d["skipped"], [])
        self.assertIn("config", notes(d))

    def test_opt_outs_are_ignored_whatever_their_value(self):
        for key in ("trunk", "require_test_change", "tdd_evidence"):
            for value in (False, "no", 0, None):
                with self.subTest(key=key, value=value):
                    b2 = self.repo_with({key: value})
                    h = self.r.commit({"src/app.ts": lines(3)}, when=T0 - 5 * DAY)
                    rc, d, p = self.r.check(b2, h)
                    self.assertIn(rc, (0, 1), p.stderr)
                    self.assertIn("config", notes(d))
                    self.assertEqual(rules(d), ["branch-age", "tests-with-change"])

    def test_opt_out_notes_leave_the_exit_code_alone_in_advisory(self):
        b2 = self.repo_with({"trunk": False})
        h = self.r.commit({"src/app.ts": lines(3)})
        rc, d, _ = self.r.check(b2, h, lane="advisory")
        self.assertEqual(rc, 0)
        self.assertIn("config", notes(d))

    def test_a_repository_may_set_a_limit_where_the_org_has_none(self):
        self.assertIsNone(load_json(os.path.join(ROOT, "limits.json"))["max_changed_files"])
        b2 = self.repo_with({"max_changed_files": 3})
        h = self.r.commit({f"src/f{i}.ts": "a\n" for i in range(5)} | {"src/f.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(rc, 1, d)
        self.assertIn("size", rules(d))
        self.r.git("checkout", "-q", "-B", "few", self.base)
        h = self.r.commit({"src/f0.ts": "b\n", "src/f.test.ts": "t\n"})
        self.assertEqual(self.r.check(b2, h)[0], 0)

    def test_without_a_repository_limit_files_are_unlimited(self):
        h = self.r.commit({f"src/f{i}.ts": "a\n" for i in range(30)} | {"src/f.test.ts": "t\n"})
        self.assertEqual(self.r.check(self.base, h)[0], 0)

    def test_a_looser_files_limit_than_a_set_org_limit_is_ignored(self):
        limits = load_json(os.path.join(ROOT, "limits.json"))
        limits["max_changed_files"] = 2
        path = self.limits_file(limits)
        b2 = self.repo_with({"max_changed_files": 50})
        h = self.r.commit({f"src/f{i}.ts": "a\n" for i in range(5)} | {"src/f.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h, "--limits", path)
        self.assertEqual(rc, 1, d)
        self.assertIn("config", notes(d))

    NUMERIC = ("max_source_lines", "max_changed_lines", "max_changed_files", "max_branch_age_days")

    def test_zero_negative_and_non_finite_values_are_exit_2_in_enforce(self):
        for key in self.NUMERIC:
            for value in (0, -1, float("nan"), float("inf"), None, True, "7"):
                with self.subTest(key=key, value=value):
                    b2 = self.repo_with({key: value})
                    h = self.r.commit({"src/app.ts": lines(3), "src/app.test.ts": "t\n"})
                    p = self.r.check(b2, h, raw=True)
                    self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))
                    self.assertIn(key, p.stderr)
                    self.assertNotIn("Traceback", p.stderr)

    def test_zero_negative_and_non_finite_values_are_ignored_with_a_note_in_advisory(self):
        for value in (0, -5, float("nan"), float("inf")):
            with self.subTest(value=value):
                b2 = self.repo_with({"max_source_lines": value})
                h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"})
                rc, d, p = self.r.check(b2, h, lane="advisory")
                self.assertEqual(rc, 0, p.stderr)
                self.assertIsNotNone(d, p.stderr)
                self.assertIn("config", notes(d))
                self.assertIn("size", rules(d))  # the org limit still applies

    def test_a_nan_branch_age_cannot_turn_the_check_off(self):
        b2 = self.repo_with({"max_branch_age_days": float("nan")})
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"}, when=T0 - 9 * DAY)
        rc, d, _ = self.r.check(b2, h, lane="advisory")
        self.assertIn("branch-age", rules(d))

    def test_a_positive_float_age_may_tighten(self):
        b2 = self.repo_with({"max_branch_age_days": 0.5})
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"}, when=T0 - 1 * DAY)
        self.assertIn("branch-age", rules(self.r.check(b2, h)[1]))

    def test_integer_limits_reject_fractions(self):
        b2 = self.repo_with({"max_source_lines": 100.5})
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        self.assertEqual(self.r.check(b2, h, raw=True).returncode, 2)

    def test_the_coverage_floor_still_works_from_the_repository_file(self):
        b2 = self.repo_with({"coverage_floor": 80})
        h = self.r.commit({"gen/x.json": "{}\n", "src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h, "--coverage", "70")
        self.assertIn("coverage", rules(d))
        self.assertNotIn("size", rules(d))



def load_module():
    import importlib.util
    spec = importlib.util.spec_from_file_location("pr_policy_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class ReviewRound4(Base):
    """Findings of the independent delta review and CodeRabbit on head 4a0a1a6, each verified against the code."""


    # 1. non_source groups that name a directory or a pattern apply to non-code files only
    def test_code_in_a_fixtures_or_docs_directory_still_counts(self):
        h = self.r.commit({"src/fixtures/real.ts": lines(400), "src/docs/handler.ts": lines(400),
                           "src/x.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(d["stats"]["source_lines"], 800)
        self.assertIn("size", rules(d))

    def test_code_in_a_docs_directory_needs_a_test(self):
        h = self.r.commit({"src/docs/handler.ts": lines(3)})
        self.assertIn("tests-with-change", rules(self.r.check(self.base, h)[1]))
        h = self.r.commit({"src/fixtures/real.ts": lines(3)})
        self.assertIn("tests-with-change", rules(self.r.check(self.base, h)[1]))

    def test_non_code_in_those_directories_stays_non_source(self):
        h = self.r.commit({"src/fixtures/data.json": lines(500), "src/docs/guide.md": lines(500),
                           "testdata/blob.txt": lines(500), "src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)
        h = self.r.commit({"src/fixtures/data.json": lines(5)})
        self.assertNotIn("size", rules(self.r.check(self.base, h)[1]))

    # 3. a repository may only widen the check, never narrow it
    def test_a_repository_cannot_drop_the_org_coverage_floor(self):
        limits = load_json(os.path.join(ROOT, "limits.json"))
        limits["coverage_floor"] = 50
        path = self.limits_file(limits)
        for value in (None, 10):
            b2 = self.repo_with({"coverage_floor": value})
            h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
            rc, d, _ = self.r.check(b2, h, "--limits", path, "--coverage", "40")
            self.assertIn("coverage", rules(d), value)
            self.assertIn("config", notes(d), value)

    # 4. renames and deletions: decided and documented
    def test_a_pure_rename_costs_nothing_and_a_deletion_counts(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/old.ts": lines(300)}, "old")
        self.r.branch("mv2")
        self.r.git("mv", "src/old.ts", "src/new.ts")
        h = self.r.commit({"src/x.test.ts": "t\n"})
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(d["stats"]["source_lines"], 0)
        h = self.r.commit({"src/new.ts": None})
        self.assertEqual(self.r.check(b2, h)[1]["stats"]["source_lines"], 300)

    # 5. a .gitattributes "-diff" must not hide text
    def test_the_diff_attribute_cannot_hide_source(self):
        h = self.r.commit({".gitattributes": "*.ts -diff\n*.py binary\n", "src/a.ts": lines(500), "src/a.py": lines(500),
                           "src/x.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        # the two files of 500 lines, and the two lines of .gitattributes itself
        self.assertEqual(d["stats"]["source_lines"], 1002, d["stats"])
        self.assertIn("size", rules(d))

    def test_a_real_binary_still_counts_zero(self):
        h = self.r.commit({"src/blob.bin": b"\x00\xff\xfe" * 5000, "src/x.test.ts": "t\n"})
        d = self.r.check(self.base, h)[1]
        self.assertEqual(d["stats"]["source_lines"], 0)

    # 6 and 7. the proposed configuration is judged by the rules the base is judged by
    def test_a_head_coverage_floor_that_is_not_a_proper_number_is_a_violation(self):
        for value in (float("nan"), float("inf"), -1, 101, "80", True):
            with self.subTest(value=value):
                self.r.git("checkout", "-q", "-B", "hc", self.base)
                h = self.r.commit({".github/pr-policy.json": json.dumps({"coverage_floor": value}),
                                   "src/app.ts": "a\n", "src/app.test.ts": "t\n"})
                d = self.r.check(self.base, h)[1]
                self.assertIn("config", rules(d), d["findings"])

    def test_a_head_floor_above_the_measurement_is_a_violation(self):
        h = self.r.commit({".github/pr-policy.json": json.dumps({"coverage_floor": 90}),
                           "src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        d = self.r.check(self.base, h, "--coverage", "80")[1]
        self.assertIn("coverage", rules(d))
        h = self.r.commit({".github/pr-policy.json": json.dumps({"coverage_floor": 80})})
        self.assertNotIn("coverage", rules(self.r.check(self.base, h, "--coverage", "80")[1]))

    def test_a_head_floor_of_nan_cannot_hide_a_lowered_floor(self):
        b2 = self.repo_with({"coverage_floor": 80})
        h = self.r.commit({".github/pr-policy.json": '{"coverage_floor": NaN}', "src/app.ts": "a\n",
                           "src/app.test.ts": "t\n"})
        self.assertIn("coverage", rules(self.r.check(b2, h)[1]))

    def test_a_proposed_config_the_checker_would_reject_is_a_violation_now(self):
        for text in ("{not json", json.dumps({"bogus": 1}), json.dumps({"max_source_lines": 0}),
                     json.dumps({"max_changed_lines": -3}), '{"max_branch_age_days": NaN}', "[]"):
            with self.subTest(text=text):
                self.r.git("checkout", "-q", "-B", "hv", self.base)
                h = self.r.commit({".github/pr-policy.json": text, "src/app.ts": "a\n", "src/app.test.ts": "t\n"})
                rc, d, _ = self.r.check(self.base, h)
                self.assertEqual(rc, 1, d)
                self.assertIn("config", rules(d))

    def test_a_valid_proposed_config_is_quiet(self):
        h = self.r.commit({".github/pr-policy.json": json.dumps({"max_source_lines": 100, "_note": "x"}),
                           "src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)

    # 10. glob translation
    def test_globs_need_a_boundary_and_a_descendant(self):
        m = load_module()
        def hit(pattern, path):
            return bool(m.glob_re(pattern).search(path))
        self.assertTrue(hit("/build/", "build/a.js"))
        self.assertFalse(hit("/build/", "build"))
        self.assertFalse(hit("generated/", "generated"))
        self.assertTrue(hit("generated/", "src/generated/a.ts"))
        self.assertFalse(hit("generated/", "src/notgenerated/a.ts"))
        self.assertTrue(hit("**/generated/", "generated/a.ts"))
        self.assertTrue(hit("**/generated/", "a/b/generated/c.ts"))
        self.assertFalse(hit("**/generated/", "src/notgenerated/app.ts"))
        self.assertTrue(hit("src/**/x.ts", "src/x.ts"))
        self.assertTrue(hit("src/**/x.ts", "src/a/b/x.ts"))
        self.assertFalse(hit("src/**/x.ts", "src/a/bx.ts"))
        self.assertTrue(hit("*.min.js", "a/b.min.js"))

    def test_a_file_named_like_an_excluded_directory_is_not_excluded(self):
        h = self.r.commit({"build": lines(500), "src/x.test.ts": "t\n"})
        self.assertEqual(self.r.check(self.base, h)[1]["stats"]["source_lines"], 500)

    # 9. the waiver-reason scanner
    def test_reason_scanner_tracks_fences_and_comments_together(self):
        m = load_module()
        reason = "waiver-reason: pure type rename, no behaviour"
        def usable(body):
            return m.waiver_reason(body, "waiver-reason:", 10, set(), 1)[0] is not None
        self.assertTrue(usable(reason))
        self.assertFalse(usable("```\n" + reason + "\n```"))
        # a fence marker inside an HTML comment opens nothing
        self.assertTrue(usable("<!--\n```\n-->\n" + reason))
        # an HTML comment marker inside a fence opens nothing
        self.assertTrue(usable("```\n<!--\n```\n" + reason))
        # a longer opener is not closed by a shorter fence
        self.assertFalse(usable("````\n```\n" + reason + "\n````"))
        # a closer may not carry text, and must use the same character
        self.assertFalse(usable("```\n``` not a closer\n" + reason + "\n```"))
        self.assertFalse(usable("```\n~~~\n" + reason + "\n```"))
        # a real closer ends the fence
        self.assertTrue(usable("```\ncode\n```\n" + reason))
        self.assertTrue(usable("````\ncode\n`````  \n" + reason))
        # a comment spanning lines hides the reason; one that ends mid-line does not hide the rest
        self.assertFalse(usable("<!--\n" + reason + "\n-->"))
        self.assertTrue(usable("<!-- x --> " + "\n" + reason))


class LaneDiscovery(Base):
    """The off gate parses arguments with the same parser, but never calls git."""

    def over(self):
        return self.r.commit({"src/app.ts": lines(900)})

    def test_an_abbreviated_option_is_still_found(self):
        h = self.over()
        p = self.r.run("check", "--base", self.base, "--head", h, "--lane-v", "enforce", "--now", str(T0))
        self.assertEqual(p.returncode, 1, (p.stdout, p.stderr))

    def test_a_repeated_lane_takes_the_strictest(self):
        h = self.over()
        p = self.r.run("check", "--base", self.base, "--head", h, "--lane=off", "--lane=enforce", "--now", str(T0))
        self.assertEqual(p.returncode, 1, (p.stdout, p.stderr))
        p = self.r.run("check", "--base", self.base, "--head", h, "--lane=enforce", "--lane=off", "--now", str(T0))
        self.assertEqual(p.returncode, 1, (p.stdout, p.stderr))

    def test_unparseable_arguments_are_exit_2_when_enforce_is_discoverable(self):
        for argv, env in ((["check", "--lane", "enforce", "--bogus"], {}),
                          (["check", "--lane-v=enforce", "--bogus"], {}),
                          (["check", "--bogus"], {"PR_POLICY_LANE": "enforce"}),
                          (["check", "--bogus"], {"PR_POLICY_LANE_VAR": "ENFORCE"})):
            p = self.r.run(*argv, env=env)
            self.assertEqual(p.returncode, 2, (argv, p.stdout, p.stderr))
            self.assertNotIn("Traceback", p.stderr)

    def test_unparseable_arguments_are_exit_0_otherwise(self):
        for argv, env in ((["check", "--lane", "advisory", "--bogus"], {}), (["check", "--bogus"], {}),
                          (["check", "--lane", "off", "--bogus"], {})):
            p = self.r.run(*argv, env=env)
            self.assertEqual(p.returncode, 0, (argv, p.stdout, p.stderr))

    def test_off_with_good_arguments_never_touches_git(self):
        with tempfile.TemporaryDirectory() as empty:
            p = subprocess.run([sys.executable, "-I", SCRIPT, "check", "--base", "nope", "--head", "nada",
                                "--lane=off", "--lane-var=off"], cwd=empty, capture_output=True, text=True,
                               env=clean_env())
        self.assertEqual(p.returncode, 0, p.stderr)

    def test_the_exit_contract_is_in_the_docstring(self):
        with open(SCRIPT, encoding="utf-8") as fh:
            doc = fh.read().split('"""')[1]
        self.assertIn("Exit codes", doc)


class RatchetFailures(Base):
    def test_ratchet_failures_exit_2_whatever_the_lane(self):
        for argv in (["ratchet", "--coverage", "abc"], ["ratchet", "--coverage", "150"], ["ratchet"]):
            p = self.r.run(*argv)
            self.assertEqual(p.returncode, 2, (argv, p.stdout, p.stderr))
            self.assertNotIn("Traceback", p.stderr)

    def test_ratchet_with_a_broken_config_exits_2(self):
        os.makedirs(os.path.join(self.r.dir, ".github"))
        with open(os.path.join(self.r.dir, ".github", "pr-policy.json"), "w") as fh:
            fh.write("{broken")
        p = self.r.run("ratchet", "--coverage", "80")
        self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))

    def test_check_failures_stay_advisory_only_for_check(self):
        p = self.r.check("deadbeef" * 5, "cafebabe" * 5, lane="advisory", raw=True)
        self.assertEqual(p.returncode, 0)



class ReviewRound5(Base):
    """Round 5 on head c8cfbe7: each item verified first, tests written before the fix."""

    @staticmethod
    def kinds(text, ext):
        m = load_module()
        table = m.build_comment_table(load_json(os.path.join(ROOT, "limits.json")))
        return m.classify_text(text, table[ext])

    # M1: a regex literal, an unterminated block, and a block after code never make source into comment
    def test_a_regex_literal_containing_block_comment_opener_is_code(self):
        self.assertEqual(self.kinds("const r = /[/*]/;\nconst a = 1;\nconst b = 2;\n", ".ts"),
                         ["source", "source", "source"])

    def test_a_regex_with_escaped_slash_then_star_is_code(self):
        self.assertEqual(self.kinds("const r = /\\/*/;\nconst a = 1;\n", ".ts"), ["source", "source"])

    def test_division_is_not_a_regex(self):
        self.assertEqual(self.kinds("x = (a) / 2 /* c */ + 1;\n// note\n", ".ts")[1], "source")

    def test_an_unterminated_block_comment_at_eof_leaves_the_rest_of_the_file_as_source(self):
        text = "/*\n" + "".join(f"code{i}();\n" for i in range(5000))
        kinds = self.kinds(text, ".ts")
        self.assertEqual(kinds.count("source"), 5001, "every line from the open block to the end is source")

    def test_a_block_opened_after_code_makes_the_rest_of_the_file_source(self):
        kinds = self.kinds("x = 1 /* c */\n// comment\ny = 2\n", ".ts")
        self.assertEqual(kinds, ["source", "source", "source"])

    def test_rust_raw_string_lines_are_code(self):
        self.assertEqual(self.kinds('let s = r#"\n// inside\n"#;\n// real\n', ".rs"),
                         ["source", "source", "source", "comment"])

    def test_rust_raw_string_with_two_hashes_is_code(self):
        self.assertEqual(self.kinds('let s = r##"\n/* inside */\n"##;\n// real\n', ".rs"),
                         ["source", "source", "source", "comment"])

    def test_kotlin_triple_quoted_string_lines_are_code(self):
        self.assertEqual(self.kinds('val s = """\n// inside\n"""\n// real\n', ".kt"),
                         ["source", "source", "source", "comment"])

    def test_java_text_block_lines_are_code(self):
        self.assertEqual(self.kinds('String s = """\n// inside\n""";\n// real\n', ".java"),
                         ["source", "source", "source", "comment"])

    def test_shell_heredoc_lines_are_code(self):
        self.assertEqual(self.kinds("cat <<EOF\n# not a comment\nEOF\n# real\n", ".sh"),
                         ["source", "source", "source", "comment"])

    def test_shell_heredoc_with_dash_and_quoted_word_is_code(self):
        self.assertEqual(self.kinds('cat <<-"END"\n\t# x\n\tEND\n# real\n', ".sh"),
                         ["source", "source", "source", "comment"])

    def test_text_after_a_heredoc_terminator_is_back_to_normal(self):
        self.assertEqual(self.kinds("cat <<EOF\nbody\nEOF\necho x\n# c\n", ".sh"),
                         ["source", "source", "source", "source", "comment"])

    # minors
    def test_a_coverage_floor_with_no_repository_file_does_not_fail_every_pull_request(self):
        limits = load_json(os.path.join(ROOT, "limits.json"))
        limits["coverage_floor"] = 50
        path = self.limits_file(limits)
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h, "--limits", path, "--coverage", "60")
        self.assertNotIn("coverage", rules(d), d)
        self.assertEqual(rc, 0, d)

    def test_a_huge_integer_in_repo_config_is_a_clean_config_error_not_a_traceback(self):
        text = '{"max_source_lines": %s}' % ("9" * 400)
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": text}, "huge")
        self.r.branch("huge-br")
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        p = self.r.check(b2, h, raw=True)
        self.assertNotIn("Traceback", p.stderr)
        self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))
        self.assertIn("max_source_lines", p.stderr)
        p = self.r.check(b2, h, lane="advisory", raw=True)
        self.assertEqual(p.returncode, 0, (p.stdout, p.stderr))
        self.assertNotIn("Traceback", p.stderr)

    def test_a_glob_does_not_stop_at_a_newline_in_the_path(self):
        m = load_module()
        self.assertTrue(m.glob_re("dist/").search("dist/a\nb.js"))
        self.assertTrue(m.glob_re("dist/*.js").search("dist/x.js"))
        self.assertFalse(m.glob_re("dist/*.js").search("dist/x.js\nmore"))

    def test_ratchet_rejects_a_non_numeric_or_nan_or_bool_existing_floor(self):
        for text in ('{"coverage_floor": "high"}', '{"coverage_floor": true}', '{"coverage_floor": NaN}',
                     '{"coverage_floor": 150}'):
            with self.subTest(text=text):
                with open(os.path.join(self.r.dir, "pr-policy.json"), "w") as fh:
                    fh.write(text)
                p = self.r.run("ratchet", "--coverage", "80", "--config", os.path.join(self.r.dir, "pr-policy.json"))
                self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))
                with open(os.path.join(self.r.dir, "pr-policy.json")) as fh:
                    self.assertEqual(fh.read(), text, "the file must not be overwritten")

    def test_an_unknown_lane_name_fails_instead_of_meaning_off(self):
        h = self.r.commit({"src/app.ts": lines(900)})
        for lane in ("enforec", "ENFORCED", "yes", "advisory; rm -rf /"):
            with self.subTest(lane=lane):
                p = self.r.check(self.base, h, lane=lane, raw=True)
                self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))
                self.assertIn("lane", p.stderr)

    def test_an_empty_lane_is_still_off(self):
        h = self.r.commit({"src/app.ts": lines(900)})
        self.assertEqual(self.r.check(self.base, h, lane="", raw=True).returncode, 0)

    def test_a_non_finite_now_is_rejected(self):
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        for now in ("nan", "inf", "-inf"):
            with self.subTest(now=now):
                p = self.r.run("check", "--base", self.base, "--head", h, "--lane", "enforce", "--now", now)
                self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))

    def test_a_waiver_hidden_after_a_vertical_tab_is_not_counted(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        rc, d, _ = self.r.check(self.base, h, "--labels", "no-test-needed",
                                env={"PR_BODY": "    code\x0bwaiver-reason: pure type rename, no behaviour"})
        self.assertEqual(rc, 1, d)
        self.assertEqual(d["waived"], [])

    def test_a_repository_cannot_set_max_changed_files_to_null(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": json.dumps({"max_changed_files": None})}, "nul")
        self.r.branch("nul-br")
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        self.assertEqual(self.r.check(b2, h, raw=True).returncode, 2)


class ConfigErrors(Base):
    def base_with(self, text):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": text}, "cfg")
        self.r.branch("cfgbr")
        h = self.r.commit({"src/app.ts": lines(3), "src/app.test.ts": "t\n"})
        return b2, h

    def test_unknown_key_in_base_config_is_exit_2_not_a_traceback(self):
        b2, h = self.base_with(json.dumps({"bogus_key": 1}))
        p = self.r.check(b2, h, raw=True)
        self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))
        self.assertNotIn("Traceback", p.stderr)
        self.assertIn("could not run the checks", p.stderr)
        self.assertIn("bogus_key", p.stderr)

    def test_malformed_value_in_base_config_is_exit_2_not_a_traceback(self):
        b2, h = self.base_with(json.dumps({"max_changed_lines": "lots"}))
        p = self.r.check(b2, h, raw=True)
        self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))
        self.assertNotIn("Traceback", p.stderr)
        self.assertIn("max_changed_lines", p.stderr)

    def test_config_errors_do_not_turn_advisory_red(self):
        b2, h = self.base_with(json.dumps({"bogus_key": 1}))
        p = self.r.check(b2, h, lane="advisory", raw=True)
        self.assertEqual(p.returncode, 0, (p.stdout, p.stderr))
        self.assertNotIn("Traceback", p.stderr)

    def test_underscore_keys_are_comments_and_allowed(self):
        b2, h = self.base_with(json.dumps({"_note": "hi", "max_changed_lines": 500}))
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(rc, 0, d)


class BranchAge(Base):
    def test_old_branch_is_flagged(self):
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"}, when=T0 - 3 * DAY)
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rules(d), ["branch-age"])
        self.assertEqual(rc, 1)

    def test_young_branch_passes(self):
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"}, when=T0 - DAY)
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)

    def test_exactly_two_days_passes(self):
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"}, when=T0 - 2 * DAY)
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)

    def test_age_is_measured_from_the_oldest_commit(self):
        self.r.commit({"a.txt": "1\n"}, when=T0 - 5 * DAY)
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"}, when=T0 - 60)
        rc, d, _ = self.r.check(self.base, h)
        self.assertIn("branch-age", rules(d))

    def test_rebase_does_not_reset_the_age(self):
        # The committer date moves on a rebase; the author date does not.
        self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"}, when=T0 - 4 * DAY)
        self.r.git("commit", "-q", "--amend", "--no-edit", "--date", f"{T0 - 4 * DAY} +0000",
                   env={"GIT_COMMITTER_DATE": f"{T0} +0000"})
        h = self.r.git("rev-parse", "HEAD")
        rc, d, _ = self.r.check(self.base, h)
        self.assertIn("branch-age", rules(d))

    def test_no_commits_beyond_base_is_clean(self):
        rc, d, _ = self.r.check(self.base, self.base)
        self.assertEqual(rc, 0)
        self.assertEqual(d["findings"], [])

    def test_trunk_false_in_base_config_is_ignored_with_a_note(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": json.dumps({"trunk": False})}, "cfg")
        self.r.branch("long")
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"}, when=T0 - 9 * DAY)
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(rc, 1, d)
        self.assertIn("branch-age", rules(d))
        self.assertIn("config", notes(d))


class TestsWithChange(Base):
    def test_source_without_test_is_flagged(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rules(d), ["tests-with-change"])
        self.assertEqual(rc, 1)

    def test_source_with_test_passes(self):
        h = self.r.commit({"src/app.ts": lines(5), "src/app.test.ts": "t\n"})
        self.assertEqual(self.r.check(self.base, h)[0], 0)

    def test_python_test_prefix_and_tests_dir(self):
        h = self.r.commit({"pkg/mod.py": "x = 1\n", "tests/test_mod.py": "t\n"})
        self.assertEqual(self.r.check(self.base, h)[0], 0)
        self.r.git("reset", "-q", "--hard", self.base)
        h = self.r.commit({"pkg/mod.py": "x = 1\n"})
        self.assertIn("tests-with-change", rules(self.r.check(self.base, h)[1]))

    def test_docs_config_and_workflows_need_no_test(self):
        h = self.r.commit({"README.md": "y\n", "docs/a.md": "y\n", "package.json": "{}\n", "tsconfig.json": "{}\n",
                           ".github/workflows/x.yml": "a: b\n", "vite.config.ts": "export default {}\n",
                           "types/api.d.ts": "export {}\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)

    def test_generated_and_vendored_source_needs_no_test(self):
        h = self.r.commit({"vendor/lib/a.js": "x\n", "dist/a.js": "x\n", "src/a.generated.ts": "// @generated\nx\n"})
        self.assertEqual(self.r.check(self.base, h)[0], 0)

    def test_test_only_change_passes(self):
        h = self.r.commit({"src/app.test.ts": "t\n"})
        self.assertEqual(self.r.check(self.base, h)[0], 0)

    def test_deleting_a_test_does_not_count_as_a_test_change(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/old.test.ts": "t\n"}, "add test")
        self.r.branch("del")
        h = self.r.commit({"src/old.test.ts": None, "src/app.ts": lines(3)})
        rc, d, _ = self.r.check(b2, h)
        self.assertIn("tests-with-change", rules(d))

    def test_rust_inline_test_module_counts(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({"src/lib.rs": "pub fn a() {}\n"}, "rust")
        self.r.branch("rs")
        h = self.r.commit({"src/lib.rs": "pub fn a() {}\n#[cfg(test)]\nmod tests {\n#[test]\nfn t() {}\n}\n"})
        self.assertEqual(self.r.check(b2, h)[0], 0)
        self.r.git("reset", "-q", "--hard", b2)
        h = self.r.commit({"src/lib.rs": "pub fn a() {}\npub fn b() {}\n"})
        self.assertIn("tests-with-change", rules(self.r.check(b2, h)[1]))

    def test_label_with_reason_waives_and_prints_the_reason(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        rc, d, p = self.r.check(self.base, h, "--labels", "no-test-needed", env=REASON)
        self.assertEqual(rc, 0, d)
        self.assertTrue(any(w["rule"] == "tests-with-change" and "pure type rename" in w["why"]
                            for w in d["waived"]))
        self.assertIn("reason: pure type rename", p.stdout)

    def test_label_without_reason_does_not_waive_in_enforce(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        for body in ("", "Summary only", "waiver-reason:", "waiver-reason:   "):
            rc, d, _ = self.r.check(self.base, h, "--labels", "no-test-needed", env={"PR_BODY": body})
            self.assertEqual(rc, 1, body)
            self.assertIn("tests-with-change", rules(d))
            self.assertEqual(d["waived"], [])

    def test_short_reason_does_not_waive(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        rc, d, _ = self.r.check(self.base, h, "--labels", "no-test-needed", env={"PR_BODY": "waiver-reason: fine ok"})
        self.assertEqual(rc, 1)

    def test_placeholder_reason_does_not_waive(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        for text in ("<reason>", "<why this change needs no test>", "TODO", "todo", "TBD", "N/A", "<reason> ", "..."):
            rc, d, _ = self.r.check(self.base, h, "--labels", "no-test-needed",
                                    env={"PR_BODY": f"waiver-reason: {text}"})
            self.assertEqual(rc, 1, text)

    def test_size_label_needs_a_reason_too(self):
        h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h, "--labels", "size/override")
        self.assertEqual(rc, 1)
        self.assertIn("size", rules(d))
        rc, d, _ = self.r.check(self.base, h, "--labels", "size/override",
                                env={"PR_BODY": "waiver-reason: one generated fixture, split impossible"})
        self.assertEqual(rc, 0, d)

    def test_body_line_is_ignored_in_enforce(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        rc, d, _ = self.r.check(self.base, h, env={"PR_BODY": "no-test-needed: pure type rename\n"})
        self.assertEqual(rc, 1)
        self.assertIn("tests-with-change", rules(d))
        self.assertEqual(d["waived"], [])

    def test_body_line_still_waives_in_advisory_with_its_reason_printed(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        rc, d, p = self.r.check(self.base, h, lane="advisory",
                                env={"PR_BODY": "Summary\n\nno-test-needed: pure type rename\n"})
        self.assertEqual(rc, 0, d)
        self.assertNotIn("tests-with-change", rules(d))
        self.assertIn("pure type rename", p.stdout)
        rc, d, _ = self.r.check(self.base, h, lane="advisory", env={"PR_BODY": "no-test-needed:\n"})
        self.assertIn("tests-with-change", rules(d))
        rc, d, _ = self.r.check(self.base, h, lane="advisory", env={"PR_BODY": "we do not say no-test-needed: here"})
        self.assertIn("tests-with-change", rules(d))

    def test_label_without_reason_in_advisory_waives_with_a_note(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        rc, d, _ = self.r.check(self.base, h, "--labels", "no-test-needed", lane="advisory")
        self.assertEqual(rc, 0)
        self.assertIn("tests-with-change", notes(d))

    def test_reason_is_sanitised_in_output_and_summary(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        summary = os.path.join(self.r.dir, "summary.md")
        body = "waiver-reason: ok\x1b[31m ::error::forged\x07 | because of a long enough reason\r\n"
        rc, d, p = self.r.check(self.base, h, "--labels", "no-test-needed",
                                env={"PR_BODY": body, "GITHUB_ACTIONS": "true", "GITHUB_STEP_SUMMARY": summary})
        self.assertEqual(rc, 0, d)
        with open(summary, encoding="utf-8") as fh:
            text = fh.read()
        for out in (p.stdout, text):
            self.assertNotIn("\x1b", out)
            self.assertNotIn("\x07", out)
            self.assertNotIn("\r", out)
        self.assertIn("reason: ok?[31m", p.stdout)
        self.assertIn("reason: ok?\\[31m", text)
        for ln in p.stdout.splitlines():
            self.assertFalse(ln.startswith("::error"), ln)

    def test_rule_cannot_be_switched_off_in_base_config(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": json.dumps({"require_test_change": False})}, "cfg")
        self.r.branch("nt")
        h = self.r.commit({"src/app.ts": lines(5)})
        rc, d, _ = self.r.check(b2, h)
        self.assertEqual(rc, 1, d)
        self.assertIn("tests-with-change", rules(d))
        self.assertIn("config", notes(d))


class CoverageRatchet(Base):
    def floor(self, value):
        self.r.git("checkout", "-q", "main")
        b = self.r.commit({".github/pr-policy.json": json.dumps({"coverage_floor": value})}, "floor")
        self.r.branch(f"cov{value}")
        return b

    def test_below_floor_is_flagged(self):
        b = self.floor(80)
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b, h, "--coverage", "79.9")
        self.assertEqual(rules(d), ["coverage"])
        self.assertEqual(rc, 1)

    def test_at_or_above_floor_passes(self):
        b = self.floor(80)
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        self.assertEqual(self.r.check(b, h, "--coverage", "80")[0], 0)
        self.assertEqual(self.r.check(b, h, "--coverage", "93.5")[0], 0)

    def test_measured_drop_against_base_is_flagged_even_above_floor(self):
        b = self.floor(50)
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b, h, "--coverage", "88", "--coverage-base", "91")
        self.assertIn("coverage", rules(d))
        self.assertEqual(self.r.check(b, h, "--coverage", "91", "--coverage-base", "91")[0], 0)

    def test_lowering_the_floor_in_a_pr_is_flagged(self):
        b = self.floor(80)
        h = self.r.commit({".github/pr-policy.json": json.dumps({"coverage_floor": 60}),
                           "src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b, h, "--coverage", "95")
        self.assertIn("coverage", rules(d))

    def test_raising_the_floor_is_fine(self):
        b = self.floor(80)
        h = self.r.commit({".github/pr-policy.json": json.dumps({"coverage_floor": 85}),
                           "src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        self.assertEqual(self.r.check(b, h, "--coverage", "90")[0], 0)

    def test_deleting_the_floor_is_flagged(self):
        b = self.floor(80)
        h = self.r.commit({".github/pr-policy.json": None, "src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        self.assertIn("coverage", rules(self.r.check(b, h, "--coverage", "95")[1]))

    def test_no_measurement_is_skipped_not_failed(self):
        b = self.floor(80)
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(b, h)
        self.assertEqual(rc, 0)
        self.assertTrue(any(s["rule"] == "coverage" for s in d["skipped"]))

    def test_no_floor_and_no_measurement_is_silent(self):
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(d["findings"], [])

    def test_garbage_measurement_fails_enforce_and_is_a_note_in_advisory(self):
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        for args in (("--coverage", "lots"), ("--coverage", "nan"), ("--coverage", "101"),
                     ("--coverage", "90", "--coverage-base", "lots")):
            rc, d, _ = self.r.check(self.base, h, *args)
            self.assertEqual((rc, rules(d)), (1, ["coverage"]), args)
            rc, d, _ = self.r.check(self.base, h, *args, lane="advisory")
            self.assertEqual((rc, notes(d)), (0, ["coverage"]), args)

    def test_ratchet_command_only_raises(self):
        cfg = os.path.join(self.r.dir, ".github", "pr-policy.json")
        os.makedirs(os.path.dirname(cfg), exist_ok=True)
        with open(cfg, "w") as f:
            json.dump({"coverage_floor": 80, "max_changed_lines": 300}, f)
        p = self.r.run("ratchet", "--coverage", "91.37", "--config", cfg)
        self.assertEqual(p.returncode, 0, p.stderr)
        data = load_json(cfg)
        self.assertEqual(data["coverage_floor"], 91.3)  # rounded down, never up
        self.assertEqual(data["max_changed_lines"], 300)  # other keys kept
        p = self.r.run("ratchet", "--coverage", "70", "--config", cfg)
        self.assertEqual(load_json(cfg)["coverage_floor"], 91.3)
        self.assertIn("unchanged", p.stdout)

    def test_ratchet_creates_the_file_at_the_current_level(self):
        cfg = os.path.join(self.r.dir, ".github", "pr-policy.json")
        p = self.r.run("ratchet", "--coverage", "64.99", "--config", cfg)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(load_json(cfg)["coverage_floor"], 64.9)


class TddEvidence(Base):
    def test_tests_after_source_is_a_note_and_never_fails(self):
        self.r.commit({"src/app.ts": lines(5)}, "impl")
        h = self.r.commit({"src/app.test.ts": "t\n"}, "tests later")
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(rc, 0, d)
        self.assertEqual(rules(d), [])
        self.assertEqual(notes(d), ["tdd-evidence"])

    def test_tests_first_is_quiet(self):
        self.r.commit({"src/app.test.ts": "t\n"}, "red")
        h = self.r.commit({"src/app.ts": lines(5)}, "green")
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(d["findings"], [])

    def test_same_commit_is_quiet(self):
        h = self.r.commit({"src/app.ts": lines(5), "src/app.test.ts": "t\n"})
        self.assertEqual(self.r.check(self.base, h)[1]["findings"], [])

    def test_cannot_be_switched_off_in_base_config(self):
        self.r.git("checkout", "-q", "main")
        b2 = self.r.commit({".github/pr-policy.json": json.dumps({"tdd_evidence": False})}, "cfg")
        self.r.branch("nt2")
        self.r.commit({"src/app.ts": lines(5)})
        h = self.r.commit({"src/app.test.ts": "t\n"})
        d = self.r.check(b2, h)[1]
        self.assertIn("tdd-evidence", notes(d))
        self.assertIn("config", notes(d))


class Lanes(Base):
    def over(self):
        return self.r.commit({"src/app.ts": lines(900)})

    def test_off_is_a_total_no_op(self):
        h = self.over()
        p = self.r.check(self.base, h, lane="off", raw=True)
        self.assertEqual(p.returncode, 0)
        data = json.loads(p.stdout.strip().splitlines()[-1])
        self.assertEqual(data["effective_lane"], "off")
        self.assertEqual(data["findings"], [])

    def test_off_never_touches_git(self):
        with tempfile.TemporaryDirectory() as empty:
            p = subprocess.run([sys.executable, "-I", SCRIPT, "check", "--base", "nope", "--head", "nada",
                                "--lane", "off"], cwd=empty, capture_output=True, text=True, env=clean_env())
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(p.stderr, "")

    def test_default_lane_is_off(self):
        h = self.over()
        p = self.r.run("check", "--base", self.base, "--head", h)
        self.assertEqual(p.returncode, 0)

    def test_off_ignores_bad_arguments(self):
        p = self.r.run("check", "--lane", "off", "--bogus")
        self.assertEqual(p.returncode, 0)

    def test_advisory_reports_but_exits_zero(self):
        h = self.over()
        rc, d, p = self.r.check(self.base, h, lane="advisory")
        self.assertEqual(rc, 0)
        self.assertIn("size", rules(d))
        self.assertIn("advisory", p.stdout)

    def test_enforce_fails_on_violation(self):
        h = self.over()
        self.assertEqual(self.r.check(self.base, h, lane="enforce")[0], 1)

    def test_enforce_passes_when_clean(self):
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        self.assertEqual(self.r.check(self.base, h, lane="enforce")[0], 0)

    def test_an_unknown_lane_name_is_an_error_and_an_empty_one_is_off(self):
        h = self.over()
        p = self.r.check(self.base, h, lane="", raw=True)
        self.assertEqual(p.returncode, 0)
        self.assertEqual(json.loads(p.stdout.strip().splitlines()[-1])["effective_lane"], "off")
        for value in ("ENFORCED", "yes", "1", "advisory; rm -rf /"):
            p = self.r.check(self.base, h, lane=value, raw=True)
            self.assertEqual(p.returncode, 2, value)

    def test_lane_is_case_insensitive(self):
        h = self.over()
        self.assertEqual(self.r.check(self.base, h, lane="ENFORCE")[0], 1)

    def test_org_variable_switches_the_lane_on(self):
        h = self.over()
        p = self.r.check(self.base, h, "--lane-var", "Enforce", lane="off", raw=True)
        self.assertEqual(p.returncode, 1)
        p = self.r.check(self.base, h, "--lane-var", "advisory", lane="off", raw=True)
        self.assertEqual(p.returncode, 0)
        self.assertEqual(json.loads(p.stdout.strip().splitlines()[-1])["effective_lane"], "advisory")

    def test_the_stricter_of_input_and_variable_wins(self):
        h = self.over()
        p = self.r.check(self.base, h, "--lane-var", "advisory", lane="enforce", raw=True)
        self.assertEqual(p.returncode, 1)

    def test_lane_comes_from_the_environment_too(self):
        h = self.over()
        p = self.r.run("check", "--base", self.base, "--head", h, "--now", str(T0), env={"PR_POLICY_LANE": "enforce"})
        self.assertEqual(p.returncode, 1)

    def test_internal_failure_is_fatal_only_in_enforce(self):
        for lane, want in (("advisory", 0), ("enforce", 2)):
            p = self.r.check("deadbeef" * 5, "cafebabe" * 5, lane=lane, raw=True)
            self.assertEqual(p.returncode, want, (lane, p.stdout, p.stderr))

    def test_notes_never_fail_enforce(self):
        self.r.commit({"src/app.ts": lines(3)}, "impl")
        h = self.r.commit({"src/app.test.ts": "t\n"})
        self.assertEqual(self.r.check(self.base, h)[0], 0)


class InjectionGuard(Base):
    def test_options_cannot_be_smuggled_through_revisions(self):
        h = self.r.commit({"src/app.ts": "a\n", "src/app.test.ts": "t\n"})
        target = os.path.join(self.r.dir, "pwned.txt")
        for bad in (f"--output={target}", "-x", "HEAD;touch pwned.txt", "$(touch pwned.txt)", "a b", "--help"):
            p = self.r.check(bad, h, raw=True)
            self.assertEqual(p.returncode, 2, bad)
            p = self.r.check(self.base, bad, raw=True)
            self.assertEqual(p.returncode, 2, bad)
        self.assertFalse(os.path.exists(target))
        self.assertFalse(os.path.exists(os.path.join(self.r.dir, "pwned.txt")))

    def test_pr_text_is_data_never_commands(self):
        h = self.r.commit({"src/app.ts": lines(900)})
        evil = "x\n::error title=pwned::boom\n$(touch pwned.txt) `touch pwned.txt` ; touch pwned.txt"
        env = {"PR_AUTHOR": evil, "PR_HEAD_REF": evil, "PR_BODY": evil, "PR_LABELS": json.dumps([evil]),
               "GITHUB_ACTIONS": "true"}
        p = self.r.check(self.base, h, env=env, raw=True)
        self.assertEqual(p.returncode, 1)
        self.assertFalse(os.path.exists(os.path.join(self.r.dir, "pwned.txt")))
        for line in p.stdout.splitlines():
            if line.startswith("::"):
                self.assertRegex(line, r"^::(warning|error|notice) title=pr-policy [a-z-]+::[^\n]*$")
        self.assertNotIn("pwned", p.stdout.replace('"effective_lane"', ""))

    def test_hostile_file_names_cannot_forge_annotations(self):
        name = "src/a\n::error::forged\n.ts"
        h = self.r.commit({name: "x\n", "src/b.ts": "y\n"})
        p = self.r.check(self.base, h, env={"GITHUB_ACTIONS": "true"}, raw=True)
        self.assertEqual(p.returncode, 1)
        for line in p.stdout.splitlines():
            if line.startswith("::"):
                self.assertRegex(line, r"^::(warning|error|notice) title=pr-policy [a-z-]+::[^\n]*$")
        self.assertNotIn("\n::error::forged", p.stdout)

    def test_malformed_labels_are_ignored(self):
        h = self.r.commit({"src/app.ts": lines(900)})
        p = self.r.check(self.base, h, env={"PR_LABELS": "{{{ not json"}, raw=True)
        self.assertEqual(p.returncode, 1)

    def test_step_summary_is_written_when_asked(self):
        h = self.r.commit({"src/app.ts": lines(900)})
        summary = os.path.join(self.r.dir, "summary.md")
        self.r.check(self.base, h, env={"GITHUB_STEP_SUMMARY": summary}, raw=True)
        with open(summary) as fh:
            self.assertIn("size", fh.read())


class TestPathsAndMarkers(Base):
    """A test is a test-named file or a file in a root test directory; a generated file is one whose name says so
    AND whose first lines carry a generator's marker. Production code under a test-named path (src/tests/prod.ts,
    src/testing/helpers.ts) and an unmarked file called *.generated.ts are source, and cost their lines."""

    def test_production_code_under_test_named_paths_counts(self):
        h = self.r.commit({"src/tests/prod.ts": lines(250), "src/testing/helpers.ts": lines(250),
                           "src/api.generated.ts": lines(250), "src/app.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(d["stats"]["source_lines"], 750, d["stats"])
        self.assertIn("size", rules(d))
        self.assertEqual(rc, 1)

    def test_each_such_path_on_its_own_is_source_and_needs_a_test(self):
        for path in ("src/tests/prod.ts", "src/testing/helpers.ts", "src/api.generated.ts"):
            with self.subTest(path=path):
                self.r.git("checkout", "-q", "main")
                self.r.git("reset", "-q", "--hard", self.base)
                self.r.git("checkout", "-q", "-B", "feature-" + hashlib.sha256(path.encode()).hexdigest()[:12])
                h = self.r.commit({path: lines(200)})
                d = self.r.check(self.base, h)[1]
                self.assertEqual(d["stats"]["source_lines"], 200, d["stats"])
                self.assertIn("tests-with-change", rules(d))

    def test_real_test_and_generated_files_still_count_zero(self):
        h = self.r.commit({"tests/unit/a.ts": lines(300), "src/a.test.ts": lines(300),
                           "src/b.generated.ts": "// DO NOT EDIT\n" + lines(300),
                           "src/c.gen.ts": "// Code generated by x. DO NOT EDIT.\n" + lines(300),
                           "src/__snapshots__/x.snap": lines(300)})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(d["stats"]["source_lines"], 0, d["stats"])
        self.assertNotIn("tests-with-change", rules(d))
        self.assertNotIn("size", rules(d))

    def test_a_test_directory_below_the_root_is_source_when_its_files_are_not_tests(self):
        h = self.r.commit({"packages/a/tests/helpers.ts": lines(3)})
        self.assertIn("tests-with-change", rules(self.r.check(self.base, h)[1]))


class NulByteInTextSource(Base):
    """git calls any file with a NUL byte near its start binary. A text source must not be zeroed by that."""

    def test_a_text_source_with_a_nul_byte_counts_its_lines(self):
        h = self.r.commit({"src/nul.ts": b"\x00\n" + lines(700).encode(), "src/nul.test.ts": "t\n"})
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual(d["stats"]["source_lines"], 701, d["stats"])
        self.assertIn("size", rules(d))
        self.assertEqual(rc, 1)

    def test_a_source_file_with_a_nul_and_invalid_utf8_still_counts_its_lines(self):
        h = self.r.commit({"src/latin.ts": b"\x00\xff\n" + lines(700).encode(), "src/latin.test.ts": "t\n"})
        d = self.r.check(self.base, h)[1]
        self.assertEqual(d["stats"]["source_lines"], 701, d["stats"])
        self.assertIn("size", rules(d))

    def test_a_text_file_of_unknown_type_with_a_nul_is_not_zeroed(self):
        h = self.r.commit({"src/data.json": b"\x00\n" + lines(500).encode(), "src/x.test.ts": "t\n"})
        d = self.r.check(self.base, h)[1]
        self.assertEqual(d["stats"]["source_lines"], 501, d["stats"])


class MultilineStringLines(unittest.TestCase):
    """Lines inside a string that spans lines are code, never a comment, even when they look like one."""

    @staticmethod
    def kinds(text, ext):
        m = load_module()
        table = m.build_comment_table(load_json(os.path.join(ROOT, "limits.json")))
        return m.classify_text(text, table[ext])

    def test_rust_byte_raw_string_lines_are_code(self):
        self.assertEqual(self.kinds('let s = br#"\n// inside\n"#;\n// real\n', ".rs"),
                         ["source", "source", "source", "comment"])

    def test_rust_byte_raw_string_with_two_hashes_is_code(self):
        self.assertEqual(self.kinds('let s = br##"\n/* inside */\n"##;\n// real\n', ".rs"),
                         ["source", "source", "source", "comment"])

    def test_rust_normal_string_spanning_lines_is_code(self):
        self.assertEqual(self.kinds('let s = "first\n// inside\nlast";\n// real\n', ".rs"),
                         ["source", "source", "source", "comment"])

    def test_rust_byte_string_spanning_lines_is_code(self):
        self.assertEqual(self.kinds('let b = b"\n// inside\n";\n// real\n', ".rs"),
                         ["source", "source", "source", "comment"])

    def test_a_quote_char_literal_does_not_open_a_string(self):
        self.assertEqual(self.kinds("let c = '\"';\n// real\n", ".rs"), ["source", "comment"])

    def test_a_string_closed_on_its_line_does_not_leak(self):
        self.assertEqual(self.kinds('let s = "a";\n// real\n', ".rs"), ["source", "comment"])


class ReviewRound6(Base):
    """Release route and waiver for branch age, repair of a broken base file, organisation limits, exempt bots."""

    REPO = {"PR_HEAD_REPO": "o/r", "PR_BASE_REPO": "o/r"}

    def old_branch(self):
        return self.r.commit({"README.md": "y\n"}, when=T0 - 9 * DAY)

    def test_only_the_configured_release_route_of_the_same_repository_is_exempt_from_branch_age(self):
        h = self.old_branch()
        release = {**self.REPO, "PR_HEAD_REF": "develop", "PR_BASE_REF": "main"}
        rc, d, _ = self.r.check(self.base, h, env=release)
        self.assertEqual((rc, [x["rule"] for x in d["skipped"]]), (0, ["branch-age"]), d)
        for change in ({"PR_HEAD_REPO": "fork/r"}, {"PR_HEAD_REPO": "", "PR_BASE_REPO": ""}, {"PR_HEAD_REF": "develop2"},
                       {"PR_BASE_REF": "other"}, {"PR_HEAD_REF": "main", "PR_BASE_REF": "develop"}):
            rc, d, _ = self.r.check(self.base, h, env={**release, **change})
            self.assertEqual((rc, rules(d)), (1, ["branch-age"]), change)

    def test_the_release_route_is_still_held_to_the_size_rule(self):
        h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"})
        d = self.r.check(self.base, h, env={**self.REPO, "PR_HEAD_REF": "develop", "PR_BASE_REF": "main"})[1]
        self.assertEqual(rules(d), ["size"])

    def test_branch_age_takes_the_same_written_reason_waiver(self):
        h = self.old_branch()
        self.assertEqual(self.r.check(self.base, h, "--labels", "branch-age/override")[0], 1)
        rc, d, _ = self.r.check(self.base, h, "--labels", "branch-age/override", env=REASON)
        self.assertEqual((rc, [w["rule"] for w in d["waived"]]), (0, ["branch-age"]), d)

    def test_the_whole_waiver_reason_is_printed(self):
        h = self.old_branch()
        reason = " ".join(f"word{i}" for i in range(120)) + " END"
        summary = os.path.join(self.r.dir, "s.md")
        p = self.r.check(self.base, h, "--labels", "branch-age/override", raw=True,
                         env={"PR_BODY": f"waiver-reason: {reason}", "GITHUB_STEP_SUMMARY": summary})
        self.assertIn(reason, p.stdout.splitlines()[0])
        with open(summary, encoding="utf-8") as fh:
            self.assertIn(reason, fh.read())

    # a broken file on the base
    def repair(self, broken, fixed, extra=None, lane="enforce"):
        b = self.repo_with(broken)
        text = None if fixed is None else json.dumps(fixed)
        h = self.r.commit({".github/pr-policy.json": text, **(extra or {})})
        p = self.r.check(b, h, lane=lane, raw=True)
        return p.returncode, p.stdout + p.stderr

    def test_a_pull_request_that_only_repairs_the_broken_file_may_merge(self):
        for broken, fixed in (({"bogus": 1, "max_source_lines": 100}, {"max_source_lines": 100}),
                              ({"max_source_lines": "100"}, {"max_source_lines": 100}),
                              ({"max_source_lines": 0}, {"max_source_lines": 50}),
                              ({"coverage_floor": "80"}, {"coverage_floor": 80}),
                              ({"max_changed_files": None}, {"max_changed_files": 5})):
            rc, out = self.repair(broken, fixed)
            self.assertEqual(rc, 0, (broken, fixed, out))

    def test_a_repair_may_not_loosen_drop_or_smuggle(self):
        ok = {"max_source_lines": 100}
        cases = ((({"bogus": 1, **ok}), {}, None),                                    # drops a valid limit
                 (({"bogus": 1, **ok}), {"max_source_lines": 200}, None),             # loosens a valid limit
                 (({"bogus": 1, **ok}), ok, {"src/b.test.ts": "t\n"}),               # carries another change
                 ({"max_source_lines": "100"}, {}, None),                             # drops the malformed limit
                 ({"max_source_lines": "100"}, {"max_source_lines": 300}, None),      # loosens what it clearly said
                 ({"coverage_floor": "80"}, {"coverage_floor": 10}, None),
                 ({"coverage_floor": "lots"}, {}, None),
                 ({"bogus": 1, "coverage_floor": 80}, {"coverage_floor": 70}, None),
                 ({"bogus": 1, **ok}, {"bogus": 1, **ok, "_x": 1}, None),             # still broken
                 ({"bogus": 1, **ok}, None, None))                                    # deletes the file
        for broken, fixed, extra in cases:
            rc, out = self.repair(broken, fixed, extra)
            self.assertNotEqual(rc, 0, (broken, fixed, out))

    def test_malformed_or_missing_organisation_limits_are_exit_2_in_enforce(self):
        h = self.r.commit({"src/app.test.ts": "t\n"})
        good = load_json(os.path.join(ROOT, "limits.json"))
        gone = object()
        for key, values in {"max_source_lines": (gone, None, "400", 400.5, True, 0, -1),
                            "max_changed_lines": (gone, None, "2000", 0), "max_changed_files": (gone, "5", 0, 1.5),
                            "max_branch_age_days": (gone, None, "2", 0, float("nan"), True),
                            "coverage_floor": (gone, "80", 101, True), "release_routes": (gone, {}, [{"head": "x"}])}.items():
            for value in values:
                limits = {k: v for k, v in good.items() if k != key}
                if value is not gone:
                    limits[key] = value
                p = self.r.check(self.base, h, "--limits", self.limits_file(limits), raw=True)
                self.assertEqual(p.returncode, 2, (key, value, p.stdout))
                self.assertIn(key, p.stderr)

    # exempt bots
    def test_an_exempt_bot_does_not_exempt_commits_by_somebody_else(self):
        bot = {"author": RENOVATE, "committer": "noreply@github.com"}
        big = {"src/app.ts": lines(900), "src/app.test.ts": "t\n"}
        args = ("--author", "renovate[bot]")
        h = self.r.commit(big, **bot)
        self.assertEqual(self.r.check(self.base, h, *args)[0], 0)
        self.assertEqual(self.r.check(self.base, self.r.commit({"a.md": "x\n"}), *args)[0], 1, "a commit on top")
        for who in ({**bot, "committer": "someone@example.invalid"},  # amended by a person
                    {**bot, "author": "x" + RENOVATE}, {**bot, "author": "49699333+dependabot[bot]@users.noreply.github.com"}):
            self.r.git("checkout", "-q", "-B", "other", self.base)
            self.assertEqual(self.r.check(self.base, self.r.commit(big, **who), *args)[0], 1, who)

    def test_an_exempt_author_is_matched_whole(self):
        for author in ("renovate", "renovate[bot]x", "xrenovate[bot]", "[bot]"):  # each with commits of its own
            who = f"{author}@users.noreply.github.com"
            self.r.git("checkout", "-q", "-B", "case", self.base)
            h = self.r.commit({"src/app.ts": lines(900), "src/app.test.ts": "t\n"}, author=who, committer=who)
            self.assertEqual(self.r.check(self.base, h, "--author", author)[0], 1, author)


class NothingEscapesTheCount(Base):
    """Paths, strings and names that used to hide hand-written lines."""

    def stats(self, files, base=None):
        return self.r.check(base or self.base, self.r.commit(files))[1]["stats"]

    def test_the_total_ceiling_is_inclusive(self):
        h = self.r.commit({"docs/a.md": lines(2000)})
        self.assertEqual(self.r.check(self.base, h)[0], 0)
        self.assertEqual(self.r.check(self.base, self.r.commit({"docs/a.md": lines(2001)}))[0], 1)

    def test_a_path_that_is_not_utf8_is_counted_and_classified(self):
        name = os.fsdecode(b"src/caf\xe9.ts")
        try:
            h = self.r.commit({name: lines(700) + "// c\n", "src/app.test.ts": "t\n"})
        except OSError:
            self.skipTest("this file system refuses names that are not UTF-8")
        rc, d, _ = self.r.check(self.base, h)
        self.assertEqual((rc, stats(d)), (1, (700, 1, 0)), d)

    def test_removed_lines_are_read_at_the_merge_base_not_at_the_base(self):
        self.r.git("checkout", "-q", "main")
        mb = self.r.commit({"src/m.ts": "// c\n// c\n// c\nlet a = 1;\n"})
        self.r.branch("topic")
        h = self.r.commit({"src/m.ts": "let a = 1;\n"})
        self.r.git("checkout", "-q", "main")
        moved = self.r.commit({"src/m.ts": "let x;\nlet y;\nlet z;\nlet a = 1;\n"})
        self.assertNotEqual(mb, moved)
        self.assertEqual(stats(self.r.check(moved, h)[1]), (0, 3, 0))

    def test_text_that_git_hides_is_counted_whatever_its_encoding(self):
        self.r.commit({".gitattributes": "*.dat -diff\n"})
        got = self.stats({"a.dat": lines(70), "b.dat": b"caf\xe9\n" * 30})
        self.assertEqual(got["changed_lines"], 101)
        self.assertEqual(got["source_lines"], 101)

    def test_a_generated_marker_counts_only_in_the_first_lines(self):
        mark = "// Code generated. DO NOT EDIT.\n"
        self.assertEqual(self.stats({"src/a.gen.ts": "x\n" * 5 + mark + lines(100)})["source_lines"], 0)
        self.assertEqual(self.stats({"src/b.gen.ts": "x\n" * 40 + mark + lines(100)})["source_lines"], 140)

    def test_code_in_nested_or_odd_places_is_source(self):
        for path in ("src/coverage/report.ts", "src/vendor/pay.ts", "src/third_party/x.ts", "src/notes.lock", "src/app.min.js",
                     "src/a.mts", "src/a.cts", "src/a.kts"):
            self.r.git("checkout", "-q", "-B", "case", self.base)
            rc, d, _ = self.r.check(self.base, self.r.commit({path: lines(700)}))
            self.assertEqual((rc, d["stats"]["source_lines"]), (1, 700), path)
            if path.endswith("ts"):
                self.assertIn("tests-with-change", rules(d), path)


class StringsThatLookLikeComments(unittest.TestCase):
    """A comment opener inside a string, a template or JSX text is not a comment, and what follows is still code."""

    CASES = {
        ".ts": ("const a = `x ${f(`\n// in\n/* in\n`)} y\n// in\n`;\n", "const a = 'x \\\n// in\n';\n",
                "const a = `${ {b: `}`}.b }\n// in\n`;\n"),
        ".tsx": ("const a = (\n  <p>\n    // text\n    /* text\n  </p>\n);\nrun();\n", "return <>\n// text\n</>;\n"),
        ".php": ("$a = 'x\n// in\n/* in\n';\nrun();\n", "$a = <<<EOT\n// in\n/* in\nEOT;\nrun();\n"),
        ".sql": ("select 'x\n-- in\n/* in\n';\ndelete from t;\n",),
        ".rb": ("a = \"x\n# in\n\"\n", "a = <<~EOT\n# in\nEOT\n", "a = %q(\n# in\n)\n"),
        ".py": ("a = 'x \\\n# in'\n",),
    }

    def test_no_line_is_a_comment(self):
        for ext, texts in self.CASES.items():
            for text in texts:
                self.assertEqual(set(MultilineStringLines.kinds(text, ext)), {"source"}, (ext, text))

    def test_real_comments_around_them_still_are(self):
        for ext, text, want in (
                (".ts", "// c\nconst a = `x ${b} y`;\n// c\nconst f = <T>(x: T) => x;\n// c\n", "cscsc"),
                (".ts", "const a = `${ f({}) }`;\n// c\n", "sc"), (".ts", "const s = 'x \\\ny';\n// c\n", "ssc"),
                (".tsx", "// c\nconst n = a < b;\nuseState<string>(1);\n// c\n", "cssc"),
                (".php", "// c\n$a = 'x';\n// c\n", "csc"), (".sql", "-- c\nselect 'x';\n-- c\n", "csc"),
                (".rb", "# c\na << b\n# c\n", "csc"), (".py", "a = 'x'\n# c\n", "sc")):
            got = "".join(k[0] for k in MultilineStringLines.kinds(text, ext))
            self.assertEqual(got, want.replace("cscsc", "cscsc"), (ext, text))


class DocsHoldNoConfig(unittest.TestCase):
    """Config lives once, in limits.json; the markdown points to it and never restates a value.
    A guard, not proof: it catches digits (including 600.0) and the exact strings, not spelled-out numbers."""

    def markdown_files(self):
        docs = os.path.join(os.path.dirname(os.path.dirname(ROOT)), "docs", "trunk-based-and-xp.md")
        found = [docs]
        for dirpath, _, names in os.walk(ROOT):
            found += [os.path.join(dirpath, n) for n in names if n.endswith(".md")]
        return found

    def test_no_limits_value_is_restated_in_markdown(self):
        limits = load_json(os.path.join(ROOT, "limits.json"))
        numbers, strings = set(), set()
        for key, value in limits.items():
            if key.startswith("_") or key in ("source_extensions", "placeholder_reasons", "non_source",
                                              "tests_exempt", "comment_syntax", "non_source_code_groups", "release_routes"):
                continue
            stack = [value]
            while stack:
                v = stack.pop()
                if isinstance(v, bool) or v is None:
                    continue
                if isinstance(v, (int, float)):
                    numbers.add(v)
                elif isinstance(v, str):
                    strings.add(v)
                elif isinstance(v, list):
                    stack.extend(v)
                elif isinstance(v, dict):
                    stack.extend(v.values())
        self.assertIn("size/override", strings)
        self.assertIn(600, numbers)
        self.assertIn(2000, numbers)
        for path in self.markdown_files():
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
            for n in numbers:
                token = re.escape(f"{n:g}" if isinstance(n, float) else str(n))
                # also catches 400.0 and a number ending a sentence; a digit-dot-digit neighbour is not a match
                self.assertIsNone(re.search(rf"(?<![\w])(?<!\d\.){token}(?:\.0+)?(?!\w|\.\d)", text),
                                  f"{os.path.basename(path)} restates the limits.json number {n}")
            for v in strings:
                self.assertNotIn(v, text, f"{os.path.basename(path)} restates the limits.json value {v!r}")


class DocsHoldNoCommentTable(unittest.TestCase):
    """The per-language comment table is config too: it lives in limits.json only."""

    markdown_files = DocsHoldNoConfig.markdown_files

    def test_no_comment_delimiter_or_extension_is_restated_in_markdown(self):
        table = load_json(os.path.join(ROOT, "limits.json"))["comment_syntax"]
        words, exts = set(), set()
        for name, spec in table.items():
            if name.startswith("_"):
                continue
            exts.update(spec["extensions"])
            words.update(spec.get("line", []))
            for pair in spec.get("block", []):
                words.update(pair)
        for path in self.markdown_files():
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
            for w in words:
                if len(w) > 1 and w != "--":  # a lone # is ordinary markdown, and -- is a command-line flag prefix
                    self.assertNotIn(w, text, f"{os.path.basename(path)} restates the delimiter {w!r}")
            for e in exts:
                self.assertIsNone(re.search(rf"(?<![\w.]){re.escape(e)}(?![\w])", text),
                                  f"{os.path.basename(path)} restates the extension {e}")

    def test_script_holds_no_comment_table(self):
        with open(SCRIPT, encoding="utf-8") as fh:
            src = fh.read()
        table = load_json(os.path.join(ROOT, "limits.json"))["comment_syntax"]
        for name, spec in table.items():
            if name.startswith("_"):
                continue
            for pair in spec.get("block", []):
                for w in pair:
                    if w not in ("<!--", "-->"):  # the pull request body scanner reads HTML comments, a different job
                        self.assertNotIn(f'"{w}"', src, f"the script restates the delimiter {w!r}")


class WaiverReasonHardening(Base):
    """What counts as a reason: meaningful text, measured on the original characters."""

    def waive_rc(self, body, lane="enforce"):
        h = self.r.commit({"src/app.ts": lines(5)})
        rc, d, p = self.r.check(self.base, h, "--labels", "no-test-needed", lane=lane, env={"PR_BODY": body})
        return rc, d, p

    def test_unicode_and_invisible_filler_does_not_count(self):
        for text in ("а" * 12, "\u200b" * 12, "\u200b\u200d\u2060\ufeff" * 4, "\u3000" * 12, "x" + "\u200b" * 12):
            rc, d, _ = self.waive_rc(f"waiver-reason: {text}")
            self.assertEqual(rc, 1, repr(text))
            self.assertEqual(d["waived"], [])

    def test_repeated_character_or_word_does_not_count(self):
        for text in ("xxxxxxxxxx", "..........", "todo todo todo", "okay okay okay", "ab" * 8, "a b a b a b a b"):
            rc, d, _ = self.waive_rc(f"waiver-reason: {text}")
            self.assertEqual(rc, 1, text)

    def test_real_text_in_another_script_counts(self):
        rc, d, _ = self.waive_rc("waiver-reason: \u0447\u0438\u0441\u0442\u043e\u0435 \u043f\u0435\u0440\u0435\u0438\u043c\u0435\u043d\u043e\u0432\u0430\u043d\u0438\u0435")
        self.assertEqual(rc, 0, d)

    def test_thresholds_live_in_limits_json(self):
        limits = load_json(os.path.join(ROOT, "limits.json"))
        self.assertIn("min_waiver_reason_distinct_chars", limits)
        with open(SCRIPT, encoding="utf-8") as fh:
            src = fh.read()
        self.assertIn("min_waiver_reason_distinct_chars", src)

    def test_reason_line_hidden_from_reviewers_does_not_count(self):
        good = "waiver-reason: pure type rename, no behaviour"
        bodies = {
            "fence": f"Summary\n\n```\n{good}\n```\n",
            "tilde fence": f"~~~\n{good}\n~~~\n",
            "unterminated fence": f"```\n{good}\n",
            "multi-line comment": f"<!--\nfill in:\n{good}\n-->\n",
            "comment same line start": f"x <!-- a\n{good} -->\n",
            "indented": f"para\n\n    {good}\n",
            "tab indented": f"para\n\n\t{good}\n",
        }
        for name, body in bodies.items():
            rc, d, _ = self.waive_rc(body)
            self.assertEqual(rc, 1, name)
        rc, d, _ = self.waive_rc(f"```\ncode\n```\n\n<!-- note -->\n{good}\n")
        self.assertEqual(rc, 0, d)

    def test_summary_renders_reason_as_inert_text(self):
        h = self.r.commit({"src/app.ts": lines(5)})
        summary = os.path.join(self.r.dir, "summary.md")
        body = "waiver-reason: see [x](http://evil.example) ![i](http://e/i.png) `code` <b>hi</b> &amp; _a_ *b*"
        rc, d, _ = self.r.check(self.base, h, "--labels", "no-test-needed",
                                env={"PR_BODY": body, "GITHUB_STEP_SUMMARY": summary})
        self.assertEqual(rc, 0, d)
        with open(summary, encoding="utf-8") as fh:
            text = fh.read()
        for bad in ("[x](", "![", "`code`", "<b>", "&amp; ", " _a_", " *b*"):
            self.assertNotIn(bad, text, bad)
        self.assertIn("evil.example", text)

    def test_advisory_could_not_run_emits_a_warning_annotation(self):
        p = self.r.check("deadbeef" * 5, "cafebabe" * 5, lane="advisory", raw=True, env={"GITHUB_ACTIONS": "true"})
        self.assertEqual(p.returncode, 0)
        self.assertTrue(any(ln.startswith("::warning") and "could not run" in ln for ln in p.stdout.splitlines()),
                        (p.stdout, p.stderr))
        p = self.r.check("deadbeef" * 5, "cafebabe" * 5, lane="enforce", raw=True, env={"GITHUB_ACTIONS": "true"})
        self.assertEqual(p.returncode, 2)


class WorkflowFile(unittest.TestCase):
    """The reusable workflow is checked as text: no YAML library is needed."""

    def setUp(self):
        with open(WORKFLOW) as f:
            self.text = f.read()

    def run_blocks(self):
        blocks, cur, indent = [], None, 0
        for line in self.text.splitlines():
            m = re.match(r"^(\s*)(?:- )?run:\s*(.*)$", line)
            if m and cur is None:
                if m.group(2) in ("|", ">", "|-", ">-"):
                    cur, indent = [], len(m.group(1))
                else:
                    blocks.append(m.group(2))
                continue
            if cur is not None:
                if line.strip() == "" or len(line) - len(line.lstrip()) > indent:
                    cur.append(line)
                else:
                    blocks.append("\n".join(cur))
                    cur = None
                    m = re.match(r"^(\s*)(?:- )?run:\s*(.*)$", line)
                    if m:
                        if m.group(2) in ("|", ">", "|-", ">-"):
                            cur, indent = [], len(m.group(1))
                        else:
                            blocks.append(m.group(2))
        if cur is not None:
            blocks.append("\n".join(cur))
        return blocks

    def test_there_are_run_blocks_to_check(self):
        self.assertGreaterEqual(len(self.run_blocks()), 1)

    def test_no_expression_is_ever_inlined_in_a_run_block(self):
        for block in self.run_blocks():
            self.assertNotIn("${{", block, block)

    def test_is_reusable_with_lane_defaulting_to_off(self):
        self.assertRegex(self.text, r"(?m)^on:\s*\n\s+workflow_call:")
        m = re.search(r"(?ms)^\s+lane:\s*\n(.*?)(?=^\s{6}\w[\w-]*:\s*$|^permissions:)", self.text)
        self.assertIsNotNone(m)
        self.assertRegex(m.group(1), r"default:\s*off")

    def test_minimal_permissions_and_no_secrets(self):
        self.assertRegex(self.text, r"(?m)^permissions:\s*\n\s+contents:\s*read\s*$")
        self.assertNotRegex(self.text, r"(?m)^\s+(?!#).*permissions:\s*\n(\s+)(?!contents: read)\w+:\s*write")
        self.assertNotIn("secrets:", re.sub(r"(?m)^\s*#.*$", "", self.text))
        self.assertNotIn("secrets.", re.sub(r"(?m)^\s*#.*$", "", self.text))
        self.assertNotIn("pull_request_target", re.sub(r"(?m)^\s*#.*$", "", self.text))

    def expression(self, key):
        """The job's `key` expression as a function of the two lane settings. It is evaluated the way GitHub does:
        an unset value is empty, `||` returns the first truthy operand, and strings compare without case."""
        m = re.search(rf"(?m)^    {key}: (?:>-\n((?:      .*\n)+)|(.*)\n)", self.text)
        text = re.sub(r"\s+", " ", m.group(1) or m.group(2)).strip()
        text = re.sub(r"^\$\{\{(.*)\}\}$", r"\1", text).replace("||", " or ").replace("&&", " and ")
        text = text.replace("inputs.lane", "lane").replace("vars.CI_QUALITY_LANE", "var")
        fns = {"contains": lambda hay, x: x in hay, "fromJSON": json.loads, "__builtins__": {}}
        return lambda lane, var: bool(eval(text, fns, {"lane": lane.lower(), "var": var.lower()}))

    def test_the_job_runs_for_every_lane_value_except_empty_and_off(self):
        runs, tolerated = self.expression("if"), self.expression("continue-on-error")
        for lane in ("", "off", "OFF", "advisory", "enforce", "Enforce", "enforec", "true"):
            for var in ("", "off", "advisory", "enforce", "ENFORCE", "enforec", "on"):
                values = {lane.lower(), var.lower()} - {"", "off"}
                self.assertEqual(runs(lane, var), bool(values), (lane, var))
                if values:  # red is swallowed only when every setting is a known lane and none is enforce
                    self.assertEqual(tolerated(lane, var), values == {"advisory"}, (lane, var))

    def step_env(self):
        """Every `KEY: ${{ expression }}` of the step that runs the policy."""
        return dict(re.findall(r"(?m)^          ([A-Z_]+): \$\{\{ (.*) \}\}$", self.text[self.text.index("- name: Run the policy"):]))

    def test_the_policy_step_passes_exactly_what_the_script_needs(self):
        block = next(b for b in self.run_blocks() if "pr_policy.py" in b)
        env = self.step_env()
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, "python3"), "w") as fh:
                fh.write('#!/bin/sh\nprintf "%s\\n" "$@"\n')
            os.chmod(os.path.join(tmp, "python3"), 0o755)
            p = subprocess.run(["bash", "-c", block], capture_output=True, text=True,
                               env={**env, "PATH": f"{tmp}:{os.environ['PATH']}"})
        pr = "github.event.pull_request"
        self.assertEqual(p.stdout.splitlines(), [
            "-I", ".pr-policy-standards/standards/pr-policy/pr_policy.py", "check",
            "--base", f"{pr}.base.sha", "--head", f"{pr}.head.sha", "--lane", "inputs.lane",
            "--lane-var", "vars.CI_QUALITY_LANE", "--coverage", "inputs.coverage",
            "--coverage-base", "inputs.coverage-base"], p.stderr)
        text = {k: v for k, v in env.items() if k.startswith("PR_")}
        self.assertEqual(text, {
            "PR_AUTHOR": f"{pr}.user.login", "PR_HEAD_REF": f"{pr}.head.ref", "PR_BASE_REF": f"{pr}.base.ref",
            "PR_HEAD_REPO": f"{pr}.head.repo.full_name", "PR_BASE_REPO": f"{pr}.base.repo.full_name",
            "PR_LABELS": f"toJSON({pr}.labels.*.name)", "PR_BODY": f"{pr}.body"})

    def test_the_script_comes_from_the_validated_ref_of_the_standards_repository(self):
        self.assertRegex(self.text, r"repository: TanksterAI/\.github\n +ref: \$\{\{ steps\.standards\.outputs\.ref \}\}\n"
                                    r" +path: \.pr-policy-standards\n")
        self.assertIn("id: standards\n", self.text[:self.text.index("STANDARDS_REF: ${{")])

    def test_checkouts_do_not_persist_credentials(self):
        n_uses = len(re.findall(r"uses:\s*actions/checkout@", self.text))
        n_off = len(re.findall(r"persist-credentials:\s*false", self.text))
        self.assertGreaterEqual(n_uses, 1)
        self.assertEqual(n_uses, n_off)

    def ref_check_block(self):
        blocks = [b for b in self.run_blocks() if "STANDARDS_REF" in b]
        self.assertEqual(len(blocks), 1, "one step validates standards-ref")
        return blocks[0]

    def test_standards_ref_is_validated_before_it_is_used(self):
        code = re.sub(r"(?m)^\s*#.*$", "", self.text)
        self.assertEqual(code.count("inputs.standards-ref"), 1, "only the validating step reads the raw input")
        self.assertLess(code.index("STANDARDS_REF: ${{ inputs.standards-ref }}"), code.index("repository: TanksterAI/.github"))

    def test_standards_ref_accepts_tags_and_full_shas_only_and_qualifies_a_tag(self):
        block = self.ref_check_block()
        sha = "0123456789abcdef0123456789abcdef01234567"
        good = {"v1": "refs/tags/v1", "v1.2": "refs/tags/v1.2", "v1.2.3": "refs/tags/v1.2.3", "a" * 40: "a" * 40, sha: sha}
        bad = ["", "main", "refs/pull/57/head", "refs/tags/v1", "refs/heads/v1", "pull/57/head", "v1-rc", "v1.2.3.4", "v",
               "A" * 40, "a" * 39, "a" * 41, "v1\nmain", "v1 ", "../v1", "v1;id"]
        for ref in [*good, *bad]:
            with tempfile.TemporaryDirectory() as tmp:
                out = os.path.join(tmp, "out")
                p = subprocess.run(["bash", "-c", block], capture_output=True, text=True,
                                   env={"STANDARDS_REF": ref, "GITHUB_OUTPUT": out, "PATH": os.environ["PATH"]})
                written = open(out).read() if os.path.exists(out) else ""
            if ref in good:  # a bare v1 would let a branch called v1 supply the script
                self.assertEqual((p.returncode, written), (0, f"ref={good[ref]}\n"), (ref, p.stderr))
            else:
                self.assertNotEqual(p.returncode, 0, repr(ref))
                self.assertEqual(written, "", repr(ref))

    def test_actions_are_pinned_like_the_rest_of_the_repo(self):
        code = re.sub(r"(?m)^\s*#.*$", "", self.text)
        for m in re.finditer(r"(?m)^\s+-?\s*uses:\s*(\S+)", code):
            self.assertRegex(m.group(1), r"@(?:[0-9a-f]{40}|v\d+\.\d+\.\d+)$", m.group(1))


class ScriptHoldsNoLimit(unittest.TestCase):
    """The script's docstring says what each check does, never what the limit is."""

    def test_docstring_restates_no_limits_number(self):
        with open(SCRIPT, encoding="utf-8") as fh:
            src = fh.read()
        doc = src.split('"""')[1]
        limits = load_json(os.path.join(ROOT, "limits.json"))
        for key in ("max_source_lines", "max_changed_lines", "target_source_lines"):
            self.assertIsNone(re.search(rf"(?<!\d){limits[key]}(?!\d)", doc), f"docstring restates {key}")
        self.assertNotIn("default 2", doc)


if __name__ == "__main__":
    unittest.main()

