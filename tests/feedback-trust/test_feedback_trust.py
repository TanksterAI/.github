"""Who claude-address-feedback trusts, what Claude reads, and what gets posted.

The workflow's own step scripts run against a stand-in for gh. FEEDBACK_WORKFLOW
points the same tests at a vendored copy.
"""

import json
import os
import re
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

WORKFLOW = Path(
    os.environ.get("FEEDBACK_WORKFLOW")
    or Path(__file__).parents[2] / ".github/workflows/claude-address-feedback.yml"
)

FAKE_GH = """#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
data = json.load(open(os.environ["FIXTURE"]))
opt = lambda name: args[args.index(name) + 1] if name in args else None
path = next((a for a in args[1:] if a == "graphql" or a.startswith("repos/")), "")
body = sys.stdin.read() if "--input" in args else None
if body is not None or any("resolveReviewThread" in a for a in args):
    with open(os.environ["POSTS"], "a") as log:
        log.write(json.dumps({"path": path, "args": args, "body": body}) + "\\n")
    sys.exit(1 if any(f in path or "id=" + f in args for f in data.get("fail", [])) else 0)
if path.endswith("/pulls/1"):
    head = data.get("remote", "job")
    if head is None:
        sys.exit(1)
    if head == "job":
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    payload = {"head": {"sha": head}, "base": {"ref": "main"}}
elif "/compare/" in path:
    if data.get("compare") is None:
        sys.exit(1)
    payload = {"status": data["compare"]}
elif path.endswith("/permission"):
    login = path.split("/")[-2]
    if login not in data["permissions"]:
        sys.exit(1)
    payload = {"permission": data["permissions"][login]}
elif path == "graphql":
    nodes = [{"id": t["id"], "isResolved": False,
              "comments": {"nodes": [{"databaseId": t["comment_id"]}]}} for t in data["threads"]]
    payload = {"data": {"repository": {"pullRequest": {"reviewThreads": {"nodes": nodes}}}}}
else:
    key = "reviews" if path.endswith("/reviews") else (
        "issue_comments" if "/issues/" in path else "review_comments")
    payload = data[key]
sys.exit(subprocess.run(["jq", "-rc", opt("--jq")], input=json.dumps(payload), text=True).returncode)
"""


def step(name):
    lines = WORKFLOW.read_text().splitlines()
    start = lines.index(f"      - name: {name}")
    run = next(i for i in range(start, len(lines)) if lines[i] == "        run: |")
    block = []
    for line in lines[run + 1:]:
        if line and not line.startswith(" " * 10):
            break
        block.append(line)
    return textwrap.dedent("\n".join(block))


def restored():
    return re.search(r"RESTORED: >-\n +(.+)", WORKFLOW.read_text()).group(1)


def trust_step_name():
    before = WORKFLOW.read_text().split("        id: trust\n")[0]
    return re.findall(r"^      - name: (.+)$", before, re.M)[-1]


def comment(number, login, association, body="text", kind="User", path="a.py"):
    return {"id": number, "path": path, "user": {"login": login, "type": kind},
            "author_association": association, "body": body}


def own_settings(case, root):
    """Give git in this test its own global settings and nothing from the caller."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=str(root / "gitconfig"), GIT_CONFIG_NOSYSTEM="1")
    patch = mock.patch.dict(os.environ, env, clear=True)
    patch.start()
    case.addCleanup(patch.stop)


class Feedback(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        own_settings(self, Path(tmp.name))
        self.dir = Path(tmp.name) / "checkout"
        self.temp = Path(tmp.name)
        self.dir.mkdir()
        (self.temp / "gh").write_text(FAKE_GH)
        (self.temp / "gh").chmod(0o755)
        self.fixture = {"issue_comments": [], "review_comments": [], "reviews": [],
                        "threads": [], "permissions": {}}
        self.start = ""
        self.git("init", "-q")
        self.commit({"a.py": "start", "b.py": "start", ".gitignore": "*.log\n"})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args],
                       cwd=self.dir, check=True)

    def write(self, files):
        for name, text in files.items():
            (self.dir / name).parent.mkdir(parents=True, exist_ok=True)
            (self.dir / name).write_text(text)

    def commit(self, files, *extra):
        self.write(files)
        if files:
            self.git("add", "-f", "--", *files)
        self.git("commit", "-qm", "c", *extra)

    def run_step(self, name, status=0):
        (self.temp / "fixture.json").write_text(json.dumps(self.fixture))
        env = dict(os.environ, PATH=f"{self.temp}:{os.environ['PATH']}",
                   FIXTURE=str(self.temp / "fixture.json"), POSTS=str(self.temp / "posts"),
                   RUNNER_TEMP=str(self.temp), REPO="o/r", PR="1", START=self.start,
                   RESTORED=restored(),
                   GITHUB_OUTPUT=str(self.temp / "output"),
                   GITHUB_STEP_SUMMARY=str(self.temp / "summary"))
        (self.temp / "output").write_text("")
        done = subprocess.run(["bash", "-c", step(name)], cwd=self.dir, env=env,
                              capture_output=True, text=True)
        self.assertEqual(done.returncode, status, done.stdout + done.stderr)
        self.log = done.stdout
        return (self.temp / "output").read_text()

    def hand_over(self):
        self.start = self.run_step("Hand Claude the snapshot").strip().removeprefix("start=")

    def posts(self):
        log = self.temp / "posts"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def trusted(self):
        return "trusted=true" in self.run_step(trust_step_name())

    def test_association_alone_is_not_write_access(self):
        for association in ("MEMBER", "COLLABORATOR"):
            for permission in ("read", "none", None):
                self.fixture["permissions"] = {} if permission is None else {"x": permission}
                for source in ("issue_comments", "review_comments", "reviews"):
                    with self.subTest(association=association, permission=permission, source=source):
                        self.fixture[source] = [comment(1, "x", association)]
                        self.assertFalse(self.trusted())
                        self.fixture[source] = []

    def test_writers_the_owner_and_bots_pass(self):
        self.fixture["permissions"] = {"w": "write", "a": "admin"}
        self.fixture["issue_comments"] = [
            comment(1, "w", "MEMBER"), comment(2, "a", "COLLABORATOR"),
            comment(3, "me", "OWNER"), comment(4, "rabbit[bot]", "NONE", kind="Bot")]
        self.assertTrue(self.trusted())

    def test_later_comments_and_edits_are_not_in_the_snapshot(self):
        self.fixture["review_comments"] = [comment(1, "me", "OWNER", "vetted\nbody")]
        self.fixture["threads"] = [{"id": "T1", "comment_id": 1}, {"id": "T2", "comment_id": 2}]
        self.assertTrue(self.trusted())
        self.fixture["review_comments"] = [comment(1, "me", "OWNER", "edited"),
                                           comment(2, "late", "NONE", "later")]
        self.hand_over()
        snapshot = json.loads((self.dir / ".claude-feedback/feedback.json").read_text())
        self.assertEqual([c["body"] for c in snapshot["review_comments"]], ["vetted\nbody"])
        self.assertEqual([t["id"] for t in snapshot["threads"]], ["T1"])

    def test_claude_cannot_read_comments_live(self):
        text = WORKFLOW.read_text()
        allowed = text.split("--allowedTools")[1].split("--disallowedTools")[0]
        for tool in ("WebFetch", "WebSearch"):
            self.assertNotIn(tool, allowed)
        # No allowed command names gh, behind an environment prefix or not.
        for command in re.findall(r"Bash\(([^)]*)\)", allowed):
            self.assertNotRegex(command, r"(^|[\s/])gh([\s:]|$)")
        self.assertIn('"Bash(gh:*),', text.split("--disallowedTools")[1])

    def apply(self, actions, status=0):
        (self.dir / ".claude-feedback").mkdir(exist_ok=True)
        (self.dir / ".claude-feedback/actions.json").write_text(json.dumps(actions))
        (self.temp / "posts").write_text("")
        self.run_step("Post the replies", status)
        return self.posts()

    def threads(self):
        self.fixture["review_comments"] = [
            comment(1, "me", "OWNER"), dict(comment(2, "me", "OWNER"), in_reply_to_id=1),
            comment(3, "me", "OWNER", path="b.py")]
        self.fixture["issue_comments"] = [comment(7, "me", "OWNER")]
        self.fixture["threads"] = [{"id": "T1", "comment_id": 1}, {"id": "T3", "comment_id": 3}]
        self.assertTrue(self.trusted())
        self.hand_over()

    ACTIONS = {"replies": [{"comment_id": 2, "body": "a"}, {"comment_id": 3, "body": "b"}],
               "comment": "c"}
    ALL = ["repos/o/r/pulls/1/comments/1/replies", "repos/o/r/pulls/1/comments/3/replies",
           "repos/o/r/issues/1/comments"]

    def test_only_snapshot_ids_are_replied_to(self):
        self.threads()
        posts = self.apply({
            "replies": [{"comment_id": 1, "body": "@/etc/passwd"}, {"comment_id": 9, "body": "no"}],
            "comment": "behind"})
        self.assertEqual([p["path"] for p in posts],
                         ["repos/o/r/pulls/1/comments/1/replies", "repos/o/r/issues/1/comments"])
        self.assertEqual(json.loads(posts[0]["body"]), {"body": "@/etc/passwd"})

    def test_a_published_fix_resolves_no_thread(self):
        self.threads()
        self.commit({"a.py": "fixed", "b.py": "fixed"})
        posts = self.apply(dict(self.ACTIONS, resolve=["T1", "T3"]))
        self.assertEqual([p["path"] for p in posts], self.ALL)
        self.assertNotIn("resolveReviewThread", WORKFLOW.read_text())

    def test_claude_is_not_asked_what_to_resolve(self):
        text = " ".join(WORKFLOW.read_text().split())
        self.assertIn("you never resolve a thread", text)
        self.assertNotIn('"resolve":', text)

    def test_a_reply_to_a_reply_goes_to_the_top_comment(self):
        self.threads()
        self.assertEqual([p["path"] for p in self.apply(self.ACTIONS)], self.ALL)

    def test_one_failure_does_not_stop_the_rest(self):
        self.threads()
        for failing in ("comments/1/replies", "issues/1/comments"):
            with self.subTest(failing=failing):
                self.fixture["fail"] = [failing]
                self.assertEqual([p["path"] for p in self.apply(self.ACTIONS, status=1)], self.ALL)

    def test_a_fix_that_was_not_pushed_fails_the_run(self):
        self.threads()
        self.commit({"a.py": "fixed"})
        for remote, compare in ((self.start, "behind"), ("0" * 40, "diverged"),
                                ("0" * 40, None), (None, None)):
            with self.subTest(remote=remote, compare=compare):
                self.fixture.update(remote=remote, compare=compare)
                posts = self.apply(self.ACTIONS, status=1)
                self.assertEqual([p["path"] for p in posts], self.ALL)
                self.assertIn("::warning title=Fix not pushed::", self.log)
        (self.dir / ".claude-feedback/actions.json").unlink()
        self.run_step("Post the replies", status=1)

    def test_a_pushed_or_absent_fix_passes(self):
        self.threads()
        self.fixture["remote"] = None
        self.apply(self.ACTIONS)
        self.commit({"a.py": "fixed"})
        for remote, compare in (("job", None), ("0" * 40, "ahead")):
            with self.subTest(remote=remote):
                self.fixture.update(remote=remote, compare=compare)
                self.apply(self.ACTIONS)

    def assert_fails_as_uncommitted(self):
        self.assertEqual([p["path"] for p in self.apply(self.ACTIONS, status=1)], self.ALL)
        self.assertIn("::warning title=Work not committed::", self.log)

    def test_anything_left_uncommitted_fails_the_run(self):
        self.threads()
        for name in ("a.py", "new.py", "new.log", "deep/new.py", "CLAUDE.md", ".claude/x.json"):
            with self.subTest(name=name):
                path = self.dir / name
                before = path.read_text() if path.exists() else None
                self.write({name: "edited"})
                self.assert_fails_as_uncommitted()
                path.unlink() if before is None else self.write({name: before})
        (self.dir / "a.py").unlink()
        self.assert_fails_as_uncommitted()
        self.git("checkout", "-q", "a.py")
        self.apply(self.ACTIONS)

    def test_staged_changes_fail_the_run(self):
        self.threads()
        self.write({"a.py": "staged"})
        self.git("add", "a.py")
        self.assert_fails_as_uncommitted()
        self.git("reset", "-q", "--hard")
        # A restored path looks like the base branch's, but has a staged edit.
        self.write({"CLAUDE.md": "staged"})
        self.git("add", "CLAUDE.md")
        (self.dir / "CLAUDE.md").unlink()
        self.assert_fails_as_uncommitted()

    def test_each_restored_path_that_matches_the_base_is_excluded(self):
        names = [p + "/x" if p in (".claude", ".husky") else p for p in restored().split()]
        self.commit({name: "# base\n" for name in names})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.commit({name: "# head\n" for name in names})
        self.threads()
        for name in names:
            with self.subTest(name=name):
                self.write({name: "# base\n"})
                self.apply(self.ACTIONS)
                self.write({name: "# neither\n"})
                self.assert_fails_as_uncommitted()
                self.write({name: "# head\n"})

    def test_the_scratch_directories_are_excluded(self):
        self.threads()
        self.write({".claude-pr/CLAUDE.md": "head", ".claude-feedback/note": "x"})
        self.apply(self.ACTIONS)

    def test_a_restored_path_must_match_in_mode_and_type_too(self):
        self.commit({"CLAUDE.md": "base"})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.commit({"CLAUDE.md": "head"})
        self.threads()
        path = self.dir / "CLAUDE.md"
        self.write({"CLAUDE.md": "base"})
        path.chmod(0o755)
        self.assert_fails_as_uncommitted()
        path.unlink()
        path.symlink_to("base")
        self.assert_fails_as_uncommitted()

    def test_restored_paths_suit_the_pinned_action(self):
        # v1.0.247 does not restore AGENTS.md; v1.0.298 does.
        restores_agents = {"2dca132ff0e0c4094ce6048b422c6915a071210b": False,
                           "bbf0250c9672175517039bce8e01e0ec1dfc7b23": True}
        pin = re.search(r"claude-code-action@([0-9a-f]{40})", WORKFLOW.read_text()).group(1)
        self.assertEqual("AGENTS.md" in restored().split(), restores_agents[pin])

    def test_a_comment_that_is_not_a_string_fails_the_run(self):
        self.threads()
        for comment_value in (True, 0, ["x"], {"a": 1}):
            with self.subTest(comment=comment_value):
                self.assertEqual(self.apply({"comment": comment_value}, status=1), [])
                self.assertIn("::warning title=Comment ignored::", self.log)
        for comment_value in (None, ""):
            self.assertEqual(self.apply({"comment": comment_value}), [])

    def test_a_second_repository_is_reported_and_its_settings_are_not_used(self):
        self.threads()
        marker = self.temp / "ran"
        inner = self.dir / "inner"
        self.git("init", "-q", str(inner))
        self.git("-C", str(inner), "commit", "-qm", "c", "--allow-empty")
        self.git("-c", "advice.addEmbeddedRepo=false", "add", "inner")
        self.git("commit", "-qm", "inner")
        self.git("-C", str(inner), "config", "core.fsmonitor", f"touch {marker}; false")
        self.assert_fails_as_uncommitted()
        self.assertFalse(marker.exists())

    def test_filters_named_in_settings_are_not_run(self):
        self.threads()
        marker = self.temp / "ran"
        self.git("config", "filter.probe.clean", f"touch {marker}; cat")
        self.write({".gitattributes": "a.py filter=probe\n", "a.py": "edited"})
        self.assert_fails_as_uncommitted()
        self.assertFalse(marker.exists())

    def bodies(self, posts):
        return [json.loads(p["body"])["body"] for p in posts]

    def test_replies_for_unpublished_work_are_replaced(self):
        self.threads()
        self.write({"a.py": "left"})
        for state in ("uncommitted", "not pushed"):
            with self.subTest(state=state):
                if state == "not pushed":
                    self.commit({"a.py": "fixed"})
                    self.fixture.update(remote="0" * 40, compare="diverged")
                posts = self.apply(self.ACTIONS, status=1)
                self.assertEqual([p["path"] for p in posts], self.ALL)
                for body in self.bodies(posts):
                    self.assertIn("could not be confirmed on this pull request", body)

    def test_replies_are_replaced_when_the_pull_request_cannot_be_read(self):
        self.threads()
        self.fixture["remote"] = None
        # A copy that reports the failed lookup as a check also fails the run.
        status = 1 if "Could not verify" in WORKFLOW.read_text() else 0
        posts = self.apply(self.ACTIONS, status=status)
        self.assertEqual([p["path"] for p in posts], self.ALL)
        for body in self.bodies(posts):
            self.assertIn("could not be confirmed on this pull request", body)

    def test_replies_for_published_work_are_posted_as_written(self):
        self.threads()
        self.commit({"a.py": "fixed"})
        self.assertEqual(self.bodies(self.apply(self.ACTIONS)), ["a", "b", "c"])

    def test_ignored_entries_are_reported(self):
        self.threads()
        self.assertEqual(self.apply({"replies": [{"comment_id": 7, "body": "x"}]}), [])
        self.assertIn("::warning title=Entries ignored::1 ", self.log)

    def test_actions_are_asked_for_even_with_nothing_to_push(self):
        text = " ".join(WORKFLOW.read_text().split())
        self.assertIn("Write it even when you fix and push nothing", text)
        self.assertNotIn("just stop", text)

    def test_git_is_allowed_through_the_wrapper_only(self):
        text = WORKFLOW.read_text()
        allowed = text.split("--allowedTools")[1].split("--disallowedTools")[0]
        self.assertEqual(re.findall(r"Bash\(([^)]*)\)", allowed),
                         ["${{ runner.temp }}/pr-git/pr-git:*"])
        denied = text.split("--disallowedTools")[1].split("\n")[1]
        for rule in ("Bash(git:*)", "Edit(./.git/**)"):
            self.assertIn(rule, denied)


class Wrapper(unittest.TestCase):
    """The script the workflow writes, against a local bare repository."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        own_settings(self, self.root)
        self.remote, self.dir = self.root / "remote.git", self.root / "work"
        self.env = dict(os.environ, HOME=str(self.root), GIT_CONFIG_NOSYSTEM="1",
                        GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.invalid",
                        GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.invalid",
                        RUNNER_TEMP=str(self.root), BRANCH="fix/x", DEFAULT_BRANCH="main")
        self.sh("git", "init", "-q", "--bare", str(self.remote), cwd=self.root)
        self.sh("git", "init", "-q", "-b", "main", str(self.dir), cwd=self.root)
        (self.dir / "a").write_text("1\n")
        for args in (["add", "a"], ["commit", "-qm", "one"],
                     ["remote", "add", "origin", str(self.remote)],
                     ["push", "-q", "origin", "main"], ["checkout", "-qb", "fix/x"]):
            self.sh("git", *args)
        self.write_wrapper()

    def sh(self, *args, cwd=None):
        return subprocess.run(args, cwd=cwd or self.dir, env=self.env, check=True,
                              capture_output=True, text=True).stdout

    def write_wrapper(self):
        self.sh("bash", "-c", step("Write the git wrapper"))

    def wrapper(self, *args, cwd=None):
        return subprocess.run([str(self.root / "pr-git/pr-git"), *args], cwd=cwd or self.dir,
                              env=self.env, capture_output=True, text=True)

    def layout(self, folder, settings=""):
        """Files that git on its own takes for a repository rooted at folder."""
        base = self.dir / folder
        (base / "objects/info").mkdir(parents=True)
        (base / "refs").mkdir()
        (base / "objects/info/alternates").write_text(f"{self.dir / '.git/objects'}\n")
        (base / "HEAD").write_text(self.sh("git", "rev-parse", "HEAD"))
        (base / "config").write_text(
            f"[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n{settings}")
        return base

    def test_the_checkout_repository_is_used_from_every_folder(self):
        marker = self.root / "ran"
        base = self.layout("sub", f'[filter "probe"]\n\tclean = "touch {marker}; cat"\n')
        (base / ".gitattributes").write_text("* filter=probe\n")
        (base / "new").write_text("new\n")
        for args in (["status"], ["add", "new"], ["diff", "--cached", "--stat"]):
            with self.subTest(args=args):
                result = self.wrapper(*args, cwd=base)
                self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sh("git", "diff", "--cached", "--name-only").split(), ["sub/new"])
        self.assertFalse(marker.exists())

    def test_push_from_a_folder_uses_the_checkout_settings(self):
        marker = self.root / "ran"
        base = self.layout("sub", f'\tsshCommand = "touch {marker}; false"\n'
                                  '[remote "origin"]\n\turl = ssh://example.invalid/x\n')
        result = self.wrapper("push", cwd=base)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(marker.exists())
        self.assertEqual(self.remote_ref("fix/x"), self.sh("git", "rev-parse", "HEAD").strip())

    def test_git_location_variables_do_not_move_the_repository(self):
        other = self.root / "other"
        self.sh("git", "init", "-q", str(other), cwd=self.root)
        self.env.update(GIT_DIR=str(other / ".git"), GIT_WORK_TREE=str(other),
                        GIT_INDEX_FILE=str(self.root / "index"))
        (self.dir / "a").write_text("2\n")
        result = self.wrapper("add", "a")
        self.assertEqual(result.returncode, 0, result.stderr)
        for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):
            del self.env[name]
        self.assertEqual(self.sh("git", "diff", "--cached", "--name-only").split(), ["a"])

    def test_it_runs_only_inside_the_work_tree(self):
        for folder in (self.root, self.dir / ".git", self.dir / ".git/refs"):
            with self.subTest(folder=folder):
                self.assertEqual(self.wrapper("status", cwd=folder).returncode, 2)

    def test_another_git_entry_under_the_checkout_stops_every_command(self):
        inner = self.dir / "deep/inner"
        inner.mkdir(parents=True)
        for kind, name in (("folder", ".git"), ("file", ".git"), ("folder", ".GIT")):
            entry = inner / name
            entry.mkdir() if kind == "folder" else entry.write_text("gitdir: ../x\n")
            for args in (["status"], ["add", "a"], ["commit", "-m", "x"], ["push"]):
                with self.subTest(kind=kind, name=name, args=args):
                    result = self.wrapper(*args)
                    self.assertEqual(result.returncode, 2, result.stderr)
            entry.rmdir() if kind == "folder" else entry.unlink()
        self.assertEqual(self.wrapper("status").returncode, 0)

    def assert_runs(self, *commands):
        for args in commands:
            with self.subTest(args=args):
                result = self.wrapper(*args)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_separator_given_by_the_caller_is_accepted(self):
        (self.dir / "x").write_text("x\n")
        self.assert_runs(["add", "--", "x"], ["commit", "-m", "x"], ["mv", "--", "x", "y"],
                         ["commit", "-m", "y"], ["rm", "--", "y"])
        self.assertEqual(self.sh("git", "status", "--porcelain").split(), ["D", "y"])
        for args in (["add", "--"], ["rm", "--"], ["mv", "--"]):
            with self.subTest(args=args):
                self.assertEqual(self.wrapper(*args).returncode, 2)

    def test_a_second_separator_is_not_taken_as_an_unchecked_path(self):
        outside = self.root / "outside"
        outside.mkdir()
        (self.dir / "--").symlink_to(outside)
        for args in (["mv", "a", "--", "--"], ["mv", "--", "a", "--"], ["add", "--", "--"]):
            with self.subTest(args=args):
                self.assertEqual(self.wrapper(*args).returncode, 2)
        self.assertEqual(list(outside.iterdir()), [])
        self.assertTrue((self.dir / "a").exists())

    def test_revisions_work_beside_a_file_or_symlink_of_the_same_name(self):
        (self.dir / "a").write_text("2\n")
        self.assert_runs(["add", "a"], ["commit", "-m", "two"])
        for kind in ("file", "symlink"):
            with self.subTest(kind=kind):
                head = self.dir / "HEAD"
                head.write_text("x\n") if kind == "file" else head.symlink_to("a")
                self.assert_runs(["log", "-n", "1", "HEAD"], ["log", "--oneline", "HEAD"],
                                 ["show", "HEAD:a"], ["show", "--stat", "HEAD"], ["diff", "HEAD"],
                                 ["diff", "--cached", "HEAD"], ["diff", "HEAD", "--", "a"],
                                 ["diff", "HEAD~1:a", "HEAD:a"], ["log", "HEAD~1..HEAD"],
                                 ["log", "^HEAD~1", "HEAD"], ["log", "HEAD^!", "a"], ["push"])
                self.assertEqual(self.wrapper("show", "HEAD:a").stdout, "2\n")
                head.unlink()

    def test_paths_named_like_a_revision_keep_the_path_checks(self):
        (self.dir / "HEAD").symlink_to(self.root)
        for args in (["log", "--", "HEAD"], ["diff", "HEAD", "--", "HEAD"], ["add", "HEAD"],
                     ["show", "HEAD", "--", "HEAD/remote.git"]):
            with self.subTest(args=args):
                self.assertEqual(self.wrapper(*args).returncode, 2)

    def test_what_is_neither_a_revision_nor_a_file_is_an_error(self):
        for args in (["diff", "nope"], ["log", "nope"], ["show", "nope"], ["diff", "nope", "--", "a"],
                     ["log", "a", "HEAD"]):
            with self.subTest(args=args):
                self.assertNotEqual(self.wrapper(*args).returncode, 0)
        (self.dir / "a").unlink()
        self.assertIn("deleted file", self.wrapper("diff", "--", "a").stdout)

    def test_filters_from_any_settings_file_are_not_run(self):
        marker = self.root / "ran"
        hook = f"touch {marker}; cat"
        settings = {"clean": {"clean": hook}, "process": {"process": hook},
                    "a.b=c": {"clean": hook, "required": "true"}}
        for where in ("--global", "--local", "environment"):
            for name, values in settings.items():
                with self.subTest(where=where, name=name):
                    self.check_filter(marker, where, name, values)

    def check_filter(self, marker, where, name, values):
        env = dict(self.env)
        if where == "environment":
            self.env["GIT_CONFIG_COUNT"] = str(len(values))
            for i, (key, value) in enumerate(values.items()):
                self.env[f"GIT_CONFIG_KEY_{i}"] = f"filter.{name}.{key}"
                self.env[f"GIT_CONFIG_VALUE_{i}"] = value
        else:
            for key, value in values.items():
                self.sh("git", "config", where, f"filter.{name}.{key}", value)
        (self.dir / ".gitattributes").write_text(f"n filter={name}\na filter={name}\n")
        (self.dir / "n").write_text("n\n")
        (self.dir / "a").write_text("changed\n")
        for args in (["status"], ["diff"], ["diff", "--stat"]):
            result = self.wrapper(*args)
            self.assertEqual(result.returncode, 0, result.stderr)
        # A file that needs a filter is not stored without it.
        self.assertNotEqual(self.wrapper("add", "n").returncode, 0)
        self.assertFalse(marker.exists())
        self.env = env
        if where != "environment":
            self.sh("git", "config", where, "--remove-section", f"filter.{name}")
        (self.dir / ".gitattributes").unlink()
        self.assertEqual(self.sh("git", "diff", "--cached", "--name-only"), "")
        self.sh("git", "checkout", "-q", "a")

    def remote_ref(self, name):
        return self.sh("git", "--git-dir", str(self.remote), "for-each-ref",
                       "--format=%(objectname)", f"refs/heads/{name}").strip()

    def test_commit_and_push_to_the_pull_request_branch(self):
        main = self.remote_ref("main")
        (self.dir / "a").write_text("2\n")
        for args in (["status"], ["diff", "--stat"], ["add", "a"], ["diff", "--cached"],
                     ["commit", "-m", "two"], ["log", "-n", "1", "--oneline"],
                     ["show", "--stat", "HEAD"], ["push"]):
            with self.subTest(args=args):
                result = self.wrapper(*args)
                self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.remote_ref("fix/x"), self.sh("git", "rev-parse", "HEAD").strip())
        self.assertEqual(self.remote_ref("main"), main)

    def test_other_arguments_are_refused(self):
        out = self.root / "out"
        for args in (["push", "origin", "main"], ["push", "--force"], ["push", "--tags"],
                     ["push", f"--receive-pack=touch {out}"], ["diff", f"--output={out}"],
                     ["log", f"--output={out}"], ["show", f"--output={out}"],
                     ["diff", "--no-index", "a", "a"], ["diff", "/etc/hostname", "a"],
                     ["diff", "../out", "a"], ["add", "-A"], ["rm", "-r", "a"],
                     ["commit", "-F", "/etc/hostname"], ["commit", "-m", "x", "--amend"],
                     ["commit"], ["config", "user.name", "x"], ["fetch"], ["-c", "a=b", "status"],
                     ["status", "-s"], ["log", "-n", "x"], []):
            with self.subTest(args=args):
                self.assertEqual(self.wrapper(*args).returncode, 2)
        self.assertFalse(out.exists())
        self.assertEqual(self.remote_ref("fix/x"), "")

    def add_links(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "kept").write_text("kept\n")
        (self.dir / "sub").mkdir()
        (self.dir / "sub/b").write_text("b\n")
        (self.dir / "out").symlink_to(outside)
        (self.dir / "sub/out").symlink_to("../../outside")
        (self.dir / "file-link").symlink_to(outside / "kept")
        (self.dir / "inside").symlink_to("sub")
        (self.dir / "git-dir").symlink_to(".git")
        self.sh("git", "add", "-A")
        self.sh("git", "commit", "-qm", "links")
        return outside

    def test_paths_through_a_symlink_are_refused(self):
        outside = self.add_links()
        for args in (["mv", "a", "out/a"], ["mv", "a", "out"], ["mv", "a", "out/"],
                     ["mv", "a", "./out/new"], ["mv", "a", "sub/out/a"], ["mv", "a", "sub//out"],
                     ["mv", "a", "file-link"], ["mv", "out/kept", "taken"], ["mv", "a", "inside/a"],
                     ["mv", "a", "sub/b", "out"], ["mv", "a", "git-dir/x"], ["mv", "a", ".git/x"],
                     ["mv", "a", "sub/.GIT"], ["rm", "out/kept"], ["rm", "sub/out/kept"],
                     ["rm", "file-link"], ["add", "out/kept"], ["add", ":/out/kept"],
                     ["diff", "out/kept", "a"], ["log", "out/kept"], ["show", "sub/out/kept"]):
            with self.subTest(args=args):
                result = self.wrapper(*args)
                self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual([f.name for f in outside.iterdir()], ["kept"])
        self.assertEqual((outside / "kept").read_text(), "kept\n")
        self.assertEqual(self.sh("git", "status", "--porcelain"), "")

    def test_a_move_into_a_directory_checks_the_name_written(self):
        self.add_links()
        (self.dir / "out2").write_text("x\n")
        (self.dir / "sub/out2").symlink_to("../../outside")
        self.assertEqual(self.wrapper("mv", "out2", "sub").returncode, 2)

    def test_paths_beside_symlinks_still_work(self):
        self.add_links()
        for args in (["mv", "a", "sub/a"], ["mv", "sub/a", "c"], ["rm", "sub/b"], ["add", "."]):
            with self.subTest(args=args):
                result = self.wrapper(*args)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_patterns_are_taken_literally(self):
        self.assertNotEqual(self.wrapper("rm", "*").returncode, 0)
        self.assertTrue((self.dir / "a").exists())

    def test_the_default_branch_is_never_pushed(self):
        self.env["BRANCH"] = "main"
        self.write_wrapper()
        self.assertEqual(self.wrapper("push").returncode, 2)

    def test_repository_hooks_are_not_run(self):
        marker = self.root / "ran"
        for name in ("pre-commit", "pre-push", "post-commit"):
            hook = self.dir / ".git/hooks" / name
            hook.write_text(f"#!/bin/sh\ntouch {marker}\n")
            hook.chmod(0o755)
        (self.dir / "a").write_text("2\n")
        for args in (["add", "a"], ["commit", "-m", "two"], ["push"]):
            self.assertEqual(self.wrapper(*args).returncode, 0)
        self.assertFalse(marker.exists())


if __name__ == "__main__":
    unittest.main()
