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
    head = data["remote"]
    if head is None:
        sys.exit(1)
    if head == "job":
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    payload = {"head": {"sha": head}, "base": {"ref": "main"}}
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
    found = re.search(r"RESTORED: >-\n +(.+)", WORKFLOW.read_text())
    return found.group(1) if found else ""


def trust_step_name():
    before = WORKFLOW.read_text().split("        id: trust\n")[0]
    return re.findall(r"^      - name: (.+)$", before, re.M)[-1]


def comment(number, login, association, body="text", kind="User", path="a.py"):
    return {"id": number, "path": path, "user": {"login": login, "type": kind},
            "author_association": association, "body": body}


class Feedback(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name) / "checkout"
        self.temp = Path(tmp.name)
        self.dir.mkdir()
        (self.temp / "gh").write_text(FAKE_GH)
        (self.temp / "gh").chmod(0o755)
        self.fixture = {"issue_comments": [], "review_comments": [], "reviews": [],
                        "threads": [], "permissions": {}, "remote": "job"}
        self.start = ""
        self.git("init", "-q")
        self.commit({"a.py": "start", "b.py": "start", ".gitignore": "*.log\n"})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args],
                       cwd=self.dir, check=True)

    def write(self, files):
        for name, text in files.items():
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
                   RESTORED=restored(), GITHUB_OUTPUT=str(self.temp / "output"),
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
        self.assertNotIn("Bash(gh", allowed)
        self.assertIn('"Bash(gh:*),WebFetch,WebSearch"', text.split("--disallowedTools")[1])

    def test_only_snapshot_ids_are_replied_to_or_resolved(self):
        self.fixture["review_comments"] = [comment(1, "me", "OWNER")]
        self.fixture["threads"] = [{"id": "T1", "comment_id": 1}]
        self.assertTrue(self.trusted())
        self.hand_over()
        self.commit({"a.py": "fixed"})
        posts = self.apply({
            "replies": [{"comment_id": 1, "body": "@/etc/passwd"}, {"comment_id": 9, "body": "no"}],
            "resolve": ["T1", "T9", ["T1"]], "comment": "behind"})
        self.assertEqual([p["path"] for p in posts],
                         ["repos/o/r/pulls/1/comments/1/replies", "graphql",
                          "repos/o/r/issues/1/comments"])
        self.assertEqual(json.loads(posts[0]["body"]), {"body": "@/etc/passwd"})
        self.assertIn("id=T1", posts[1]["args"])

    def apply(self, actions, status=0):
        (self.dir / ".claude-feedback").mkdir(exist_ok=True)
        (self.dir / ".claude-feedback/actions.json").write_text(json.dumps(actions))
        (self.temp / "posts").write_text("")
        self.run_step("Reply to and resolve the threads", status)
        return self.posts()

    def resolved(self, status=0):
        return [a.removeprefix("id=") for p in self.apply(self.ACTIONS, status)
                for a in p["args"] if a.startswith("id=")]

    def threads(self, fix=("a.py", "b.py")):
        self.fixture["review_comments"] = [
            comment(1, "me", "OWNER"), dict(comment(2, "me", "OWNER"), in_reply_to_id=1),
            comment(3, "me", "OWNER", path="b.py")]
        self.fixture["issue_comments"] = [comment(7, "me", "OWNER")]
        self.fixture["threads"] = [{"id": "T1", "comment_id": 1}, {"id": "T3", "comment_id": 3}]
        self.assertTrue(self.trusted())
        self.hand_over()
        if fix:
            self.commit({name: "fixed" for name in fix})

    ACTIONS = {"replies": [{"comment_id": 2, "body": "a"}, {"comment_id": 3, "body": "b"}],
               "resolve": ["T1", "T3"], "comment": "c"}
    ALL = ["repos/o/r/pulls/1/comments/1/replies", "repos/o/r/pulls/1/comments/3/replies",
           "graphql", "graphql", "repos/o/r/issues/1/comments"]
    OPEN = [p for p in ALL if p != "graphql"]

    def test_a_reply_to_a_reply_goes_to_the_top_comment(self):
        self.threads()
        self.assertEqual([p["path"] for p in self.apply(self.ACTIONS)], self.ALL)

    def test_one_failure_does_not_stop_the_rest(self):
        self.threads()
        for failing in ("comments/1/replies", "T1", "issues/1/comments"):
            with self.subTest(failing=failing):
                self.fixture["fail"] = [failing]
                self.assertEqual([p["path"] for p in self.apply(self.ACTIONS, status=1)], self.ALL)

    def assert_left_open(self):
        self.assertEqual([p["path"] for p in self.apply(self.ACTIONS, status=1)], self.OPEN)

    def test_the_pull_request_head_must_be_the_jobs_head(self):
        self.threads()
        for remote in (self.start, "0" * 40, None):
            with self.subTest(remote=remote):
                self.fixture["remote"] = remote
                self.assert_left_open()

    def test_the_branch_name_is_not_put_in_a_url(self):
        text = step("Reply to and resolve the threads")
        self.assertNotIn("HEAD_REF", text)
        self.assertNotIn("/compare/", text)

    def test_rewritten_history_leaves_threads_open(self):
        self.threads(fix=())
        self.commit({"a.py": "fixed", "b.py": "fixed"}, "--amend")
        self.assert_left_open()

    def test_anything_uncommitted_or_untracked_leaves_threads_open(self):
        self.threads()
        for name, text in (("a.py", "more"), ("new.py", "helper"), ("new.log", "ignored"),
                           ("CLAUDE.md", "not what the base has")):
            with self.subTest(name=name):
                before = (self.dir / name).read_text() if (self.dir / name).exists() else None
                self.write({name: text})
                self.assert_left_open()
                if before is None:
                    (self.dir / name).unlink()
                else:
                    self.write({name: before})
        self.assertEqual(self.resolved(), ["T1", "T3"])

    def test_staged_changes_leave_threads_open(self):
        self.threads()
        self.write({"a.py": "staged"})
        self.git("add", "a.py")
        self.write({"a.py": "fixed"})
        self.assert_left_open()
        self.git("reset", "-q")
        # A restored path looks like the base branch's, but has a staged edit.
        self.write({"CLAUDE.md": "staged"})
        self.git("add", "CLAUDE.md")
        (self.dir / "CLAUDE.md").unlink()
        self.assert_left_open()

    def test_a_thread_needs_a_published_change_to_its_file(self):
        self.threads(fix=("a.py",))
        self.assertEqual(self.resolved(), ["T1"])

    def test_nothing_published_resolves_nothing(self):
        self.threads(fix=())
        self.assertEqual(self.resolved(), [])
        self.commit({}, "--allow-empty")
        self.assertEqual(self.resolved(), [])
        self.commit({"a.py": "fixed"})
        self.commit({"a.py": "start"})
        self.assertEqual(self.resolved(), [])

    def test_a_new_or_edited_comment_keeps_its_thread_open(self):
        self.threads()
        seen = self.fixture["review_comments"]
        later = dict(comment(9, "me", "OWNER", "still wrong"), in_reply_to_id=1)
        for comments in (seen + [later], [dict(seen[0], body="edited")] + seen[1:]):
            with self.subTest(comments=len(comments)):
                self.fixture["review_comments"] = comments
                self.assertEqual(self.resolved(), ["T3"])

    def test_restored_config_does_not_count_as_uncommitted(self):
        # The base has its own CLAUDE.md, the branch another: the action puts
        # the base's in the checkout without committing it.
        self.commit({"CLAUDE.md": "base"})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.commit({"CLAUDE.md": "head"})
        self.threads()
        self.write({"CLAUDE.md": "base"})
        (self.dir / ".claude-pr").mkdir()
        self.write({".claude-pr/CLAUDE.md": "head"})
        self.assertEqual(self.resolved(), ["T1", "T3"])

    def test_a_restored_path_must_match_in_mode_and_type_too(self):
        self.commit({"CLAUDE.md": "base"})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.commit({"CLAUDE.md": "head"})
        self.threads()
        path = self.dir / "CLAUDE.md"
        self.write({"CLAUDE.md": "base"})
        path.chmod(0o755)
        self.assert_left_open()
        path.unlink()
        path.symlink_to("base")
        self.assert_left_open()

    def test_a_restored_executable_that_matches_the_base_is_accepted(self):
        (self.dir / ".husky").mkdir()
        script = self.dir / ".husky" / "pre-commit"
        self.write({".husky/pre-commit": "base"})
        script.chmod(0o755)
        self.commit({".husky/pre-commit": "base"})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.commit({".husky/pre-commit": "head"})
        self.threads()
        self.write({".husky/pre-commit": "base"})
        self.assertEqual(self.resolved(), ["T1", "T3"])

    def test_an_uncommitted_agents_file_leaves_threads_open(self):
        self.commit({"AGENTS.md": "base"})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.threads()
        self.write({"AGENTS.md": "edited, not committed"})
        self.assert_left_open()

    def test_restored_paths_suit_the_pinned_action(self):
        # v1.0.247 does not restore AGENTS.md; v1.0.298 does.
        restores_agents = {"2dca132ff0e0c4094ce6048b422c6915a071210b": False,
                           "bbf0250c9672175517039bce8e01e0ec1dfc7b23": True}
        pin = re.search(r"claude-code-action@([0-9a-f]{40})", WORKFLOW.read_text()).group(1)
        self.assertEqual("AGENTS.md" in restored().split(), restores_agents[pin])

    def test_ignored_entries_are_reported(self):
        self.threads()
        posts = self.apply({"replies": [{"comment_id": 7, "body": "x"}], "resolve": ["T9"]})
        self.assertEqual(posts, [])
        self.assertIn("::warning title=Entries ignored::2 ", self.log)

    def test_actions_are_asked_for_even_with_nothing_to_push(self):
        text = " ".join(WORKFLOW.read_text().split())
        self.assertIn("Write it even when you fix and push nothing", text)
        self.assertNotIn("just stop", text)

    def test_git_is_allowed_by_subcommand_only(self):
        allowed = WORKFLOW.read_text().split("--allowedTools")[1].split("--disallowedTools")[0]
        self.assertNotIn("Bash(git:*)", allowed)
        self.assertEqual(re.findall(r"Bash\(git (\w+):\*\)", allowed),
                         "status diff log show add rm mv commit push".split())


if __name__ == "__main__":
    unittest.main()
