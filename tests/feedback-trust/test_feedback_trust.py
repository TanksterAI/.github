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
if "/compare/" in path:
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


def trust_step_name():
    before = WORKFLOW.read_text().split("        id: trust\n")[0]
    return re.findall(r"^      - name: (.+)$", before, re.M)[-1]


def comment(number, login, association, body="text", kind="User"):
    return {"id": number, "user": {"login": login, "type": kind},
            "author_association": association, "body": body}


class Feedback(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        (self.dir / "gh").write_text(FAKE_GH)
        (self.dir / "gh").chmod(0o755)
        self.fixture = {"issue_comments": [], "review_comments": [], "reviews": [],
                        "threads": [], "permissions": {}, "compare": "identical"}
        (self.dir / ".gitignore").write_text("*\n")
        for args in (["init", "-q"], ["add", "-f", ".gitignore"],
                     ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start"]):
            subprocess.run(["git", *args], cwd=self.dir, check=True)

    def run_step(self, name, status=0):
        (self.dir / "fixture.json").write_text(json.dumps(self.fixture))
        env = dict(os.environ, PATH=f"{self.dir}:{os.environ['PATH']}",
                   FIXTURE=str(self.dir / "fixture.json"), POSTS=str(self.dir / "posts"),
                   RUNNER_TEMP=str(self.dir), REPO="o/r", PR="1", HEAD_REF="topic",
                   GITHUB_OUTPUT=str(self.dir / "output"),
                   GITHUB_STEP_SUMMARY=str(self.dir / "summary"))
        (self.dir / "output").write_text("")
        done = subprocess.run(["bash", "-c", step(name)], cwd=self.dir, env=env,
                              capture_output=True, text=True)
        self.assertEqual(done.returncode, status, done.stdout + done.stderr)
        self.log = done.stdout
        return (self.dir / "output").read_text()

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
        (self.dir / "fixture.json").write_text(json.dumps(self.fixture))
        (self.dir / ".git/info").mkdir(parents=True, exist_ok=True)
        self.run_step("Hand Claude the snapshot")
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
        (self.dir / ".claude-feedback").mkdir()
        (self.dir / ".claude-feedback/actions.json").write_text(json.dumps({
            "replies": [{"comment_id": 1, "body": "@/etc/passwd"}, {"comment_id": 9, "body": "no"}],
            "resolve": ["T1", "T9"], "comment": "behind"}))
        self.run_step("Reply to and resolve the threads")
        posts = [json.loads(line) for line in (self.dir / "posts").read_text().splitlines()]
        self.assertEqual([p["path"] for p in posts],
                         ["repos/o/r/pulls/1/comments/1/replies", "graphql",
                          "repos/o/r/issues/1/comments"])
        self.assertEqual(json.loads(posts[0]["body"]), {"body": "@/etc/passwd"})
        self.assertIn("id=T1", posts[1]["args"])

    def apply(self, actions, status=0):
        (self.dir / ".claude-feedback").mkdir(exist_ok=True)
        (self.dir / ".claude-feedback/actions.json").write_text(json.dumps(actions))
        (self.dir / "posts").write_text("")
        self.run_step("Reply to and resolve the threads", status)
        return [json.loads(line) for line in (self.dir / "posts").read_text().splitlines()]

    def threads(self):
        self.fixture["review_comments"] = [
            comment(1, "me", "OWNER"), dict(comment(2, "me", "OWNER"), in_reply_to_id=1),
            comment(3, "me", "OWNER")]
        self.fixture["issue_comments"] = [comment(7, "me", "OWNER")]
        self.fixture["threads"] = [{"id": "T1", "comment_id": 1}, {"id": "T3", "comment_id": 3}]
        self.assertTrue(self.trusted())

    ACTIONS = {"replies": [{"comment_id": 2, "body": "a"}, {"comment_id": 3, "body": "b"}],
               "resolve": ["T1", "T3"], "comment": "c"}
    ALL = ["repos/o/r/pulls/1/comments/1/replies", "repos/o/r/pulls/1/comments/3/replies",
           "graphql", "graphql", "repos/o/r/issues/1/comments"]

    def test_a_reply_to_a_reply_goes_to_the_top_comment(self):
        self.threads()
        self.assertEqual([p["path"] for p in self.apply(self.ACTIONS)], self.ALL)

    def test_one_failure_does_not_stop_the_rest(self):
        self.threads()
        for failing in ("comments/1/replies", "T1", "issues/1/comments"):
            with self.subTest(failing=failing):
                self.fixture["fail"] = [failing]
                self.assertEqual([p["path"] for p in self.apply(self.ACTIONS, status=1)], self.ALL)

    def test_threads_stay_open_unless_the_branch_has_the_work(self):
        self.threads()
        open_ = [p for p in self.ALL if p != "graphql"]
        for state in ("behind", "diverged", None):
            with self.subTest(state=state):
                self.fixture["compare"] = state
                self.assertEqual([p["path"] for p in self.apply(self.ACTIONS, status=1)], open_)
        self.fixture["compare"] = "ahead"
        self.assertEqual([p["path"] for p in self.apply(self.ACTIONS)], self.ALL)
        (self.dir / ".gitignore").write_text("*\nnot committed\n")
        self.assertEqual([p["path"] for p in self.apply(self.ACTIONS, status=1)], open_)

    def test_restored_config_does_not_count_as_uncommitted(self):
        self.threads()
        (self.dir / "CLAUDE.md").write_text("head")
        subprocess.run(["git", "add", "-f", "CLAUDE.md"], cwd=self.dir, check=True)
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"],
                       cwd=self.dir, check=True)
        (self.dir / "CLAUDE.md").write_text("base")
        self.assertEqual([p["path"] for p in self.apply(self.ACTIONS)], self.ALL)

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
