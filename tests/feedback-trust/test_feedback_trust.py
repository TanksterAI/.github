"""Who claude-address-feedback trusts, what Claude can do, and what gets published.

The workflow's own step scripts run against a stand-in for gh and local repositories. FEEDBACK_WORKFLOW
points the same tests at a vendored copy.
"""

import base64
import json
import os
import re
import shutil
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
if any("vnd.github.diff" in a for a in args):
    print("diff --git a/a.py b/a.py")
    sys.exit(0)
if path.endswith("/pulls/1"):
    head = data.get("remote", "job")
    if head is None:
        sys.exit(1)
    if head == "job":
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    payload = {"state": data.get("state", "open"),
               "head": {"sha": head, "ref": data.get("branch", "fix/x"),
                        "repo": {"full_name": data.get("repo", "o/r")}},
               "base": {"ref": "main"}}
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
sys.exit(subprocess.run(["jq", "-rc", opt("--jq") or "."], input=json.dumps(payload), text=True).returncode)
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


# The paths each pinned claude-code-action restores from the base branch (its
# SENSITIVE_PATHS). A new pin needs its own entry, read from that commit.
RESTORES = {
    "2dca132ff0e0c4094ce6048b422c6915a071210b":  # v1.0.247
        ".claude .mcp.json .claude.json .gitmodules .ripgreprc CLAUDE.md CLAUDE.local.md .husky",
    "bbf0250c9672175517039bce8e01e0ec1dfc7b23":  # v1.0.298
        ".claude .mcp.json .claude.json .gitmodules .ripgreprc CLAUDE.md CLAUDE.local.md AGENTS.md .husky",
}


def pinned_restores():
    pin = re.search(r"anthropics/claude-code-action@([0-9a-f]{40})", WORKFLOW.read_text()).group(1)
    return RESTORES[pin].split()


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


class Steps(unittest.TestCase):
    """A checkout of a pull request branch, and the steps run in it."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.temp = Path(tmp.name)
        own_settings(self, self.temp)
        self.dir = self.temp / "checkout"
        self.dir.mkdir()
        (self.temp / "gh").write_text(FAKE_GH)
        (self.temp / "gh").chmod(0o755)
        self.fixture = {"issue_comments": [], "review_comments": [], "reviews": [],
                        "threads": [], "permissions": {}}
        self.git("init", "-q", "-b", "main")
        self.commit({"a.py": "start\n", "b.py": "start\n", "CLAUDE.md": "base\n"})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("checkout", "-qb", "fix/x")

    def git(self, *args, cwd=None):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args],
                              cwd=cwd or self.dir, check=True, capture_output=True, text=True).stdout

    def write(self, files):
        for name, text in files.items():
            (self.dir / name).parent.mkdir(parents=True, exist_ok=True)
            (self.dir / name).write_text(text)

    def commit(self, files):
        self.write(files)
        self.git("add", "-f", "-A")
        self.git("commit", "-qm", "c", "--allow-empty")
        return self.git("rev-parse", "HEAD").strip()

    def run_step(self, name, status=0, cwd=None, **extra):
        (self.temp / "fixture.json").write_text(json.dumps(self.fixture))
        env = dict(os.environ, PATH=f"{self.temp}:{os.environ['PATH']}",
                   FIXTURE=str(self.temp / "fixture.json"), POSTS=str(self.temp / "posts"),
                   RUNNER_TEMP=str(self.temp), GITHUB_WORKSPACE=str(cwd or self.dir),
                   REPO="o/r", PR="1", RESTORED=restored(),
                   GITHUB_OUTPUT=str(self.temp / "output"),
                   GITHUB_STEP_SUMMARY=str(self.temp / "summary"), **extra)
        (self.temp / "output").write_text("")
        done = subprocess.run(["bash", "-c", step(name)], cwd=cwd or self.dir, env=env,
                              capture_output=True, text=True)
        self.log = done.stdout + done.stderr
        if status is not None:
            self.assertEqual(done.returncode, status, self.log)
        self.code = done.returncode
        return (self.temp / "output").read_text()

    def posts(self):
        log = self.temp / "posts"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def trusted(self):
        return "trusted=true" in self.run_step(trust_step_name())


class Trust(Steps):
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


def job(name):
    text = WORKFLOW.read_text()
    start = text.index(f"\n  {name}:\n") + 1
    after = re.search(r"\n  [a-z-]+:\n", text[start + 3:])
    return text[start:start + 3 + after.start()] if after else text[start:]


class Jobs(unittest.TestCase):
    """What each job is given."""

    def test_the_job_that_runs_claude_cannot_write(self):
        address = job("address")
        permissions = re.search(r"\n    permissions:\n((?:      .*\n)+)", address).group(1)
        self.assertEqual(sorted(permissions.split()),
                         sorted("contents: read pull-requests: read issues: read".split()))
        self.assertIn("github_token: ${{ github.token }}", address)
        self.assertIn("persist-credentials: false", address)
        self.assertNotIn("persist-credentials: true", address)

    def test_claude_has_file_tools_only(self):
        args = job("address").split("claude_args: >-")[1].split("\n\n")[0]
        for flag in ('--tools "Read,Edit,Write,Glob,Grep"', '--allowedTools "Edit(./**)"',
                     "--permission-mode dontAsk", "--setting-sources user", "--strict-mcp-config"):
            self.assertIn(flag, args)
        for absent in ("Bash", "mcp__", "WebFetch"):
            self.assertNotIn(absent, args)

    def test_claude_runs_only_in_that_job(self):
        self.assertEqual(WORKFLOW.read_text().count("anthropics/claude-code-action@"), 1)
        publish = job("publish")
        self.assertIn("needs: address", publish)
        self.assertNotIn("claude-code-action@", publish)
        self.assertNotIn("secrets.", publish)
        self.assertIn("persist-credentials: false", publish)

    def test_nothing_runs_git_after_claude_in_its_job(self):
        after = job("address").split("anthropics/claude-code-action@")[1]
        # Every later step, whole; the Claude step's own inputs end where the next step starts.
        later = after[after.index("\n      - "):]
        self.assertIn("- name: Collect the changes", later)
        self.assertNotRegex(later, r"\bgit\b")

    def test_claude_is_not_asked_what_to_resolve(self):
        text = " ".join(WORKFLOW.read_text().split())
        self.assertIn("you never resolve a thread", text)
        self.assertNotIn('"resolve":', text)
        self.assertNotIn("resolveReviewThread", text)

    def test_actions_are_asked_for_even_with_nothing_to_change(self):
        self.assertIn("Write it even when you change nothing", " ".join(WORKFLOW.read_text().split()))

    def test_exactly_what_the_action_restores_is_listed(self):
        self.assertEqual(sorted(restored().split()), sorted(pinned_restores()))


class Handover(Steps):
    """What leaves the job Claude ran in."""

    def setUp(self):
        super().setUp()
        self.commit({"CLAUDE.md": "branch\n", "tool.sh": "x\n"})
        (self.dir / "link").symlink_to("a.py")
        self.start = self.commit({})
        self.fixture["review_comments"] = [comment(1, "me", "OWNER", "vetted\nbody")]
        self.fixture["threads"] = [{"id": "T1", "comment_id": 1}, {"id": "T2", "comment_id": 2}]
        self.assertTrue(self.trusted())

    def hand_over(self):
        output = self.run_step("Hand Claude the snapshot")
        self.assertEqual(output.strip(), f"start={self.start}")

    def collect(self, status=0, **env):
        self.run_step("Collect the changes", status, **env)
        if status:
            return None
        return json.loads((self.temp / "handoff/changes.json").read_text())

    def files(self, handoff):
        return {f["path"]: (f["mode"], base64.b64decode(f["content"]).decode()) for f in handoff["files"]}

    def test_later_comments_and_edits_are_not_in_the_snapshot(self):
        self.fixture["review_comments"] = [comment(1, "me", "OWNER", "edited"),
                                           comment(2, "late", "NONE", "later")]
        self.assertTrue((self.temp / "feedback/feedback.json").exists())
        self.hand_over()
        snapshot = json.loads((self.dir / ".claude-feedback/feedback.json").read_text())
        self.assertEqual([c["body"] for c in snapshot["review_comments"]], ["vetted\nbody"])
        self.assertEqual([t["id"] for t in snapshot["threads"]], ["T1"])
        self.assertIn("diff --git", (self.dir / ".claude-feedback/changes.diff").read_text())

    def test_the_snapshot_review_comment_ids_are_handed_over(self):
        self.fixture["review_comments"] += [comment(2, "me", "OWNER", "later")]
        self.hand_over()
        self.write({".claude-feedback/feedback.json": '{"review_comments": [{"id": 9}]}'})
        self.assertEqual(self.collect()["review_comments"], [1])

    def test_only_what_changed_is_handed_over(self):
        self.hand_over()
        self.assertEqual(self.files(self.collect()), {})
        self.write({"a.py": "fixed\n", "deep/new.py": "new\n", ".claude-pr/CLAUDE.md": "kept\n",
                    ".claude-feedback/actions.json": '{"comment": "c"}'})
        (self.dir / "tool.sh").chmod(0o755)
        handoff = self.collect()
        self.assertEqual(self.files(handoff), {"a.py": ("100644", "fixed\n"),
                                               "deep/new.py": ("100644", "new\n"),
                                               "tool.sh": ("100755", "x\n")})
        self.assertEqual(handoff["actions"], {"comment": "c"})

    def test_what_the_action_restores_from_the_base_is_not_a_change(self):
        self.hand_over()
        self.write({"CLAUDE.md": "base\n"})
        self.assertEqual(self.files(self.collect()), {})
        self.write({"CLAUDE.md": "neither\n"})
        self.assertEqual(list(self.files(self.collect())), ["CLAUDE.md"])

    def test_agents_md_set_to_the_base_version_is_a_change_unless_the_action_restores_it(self):
        self.git("checkout", "-q", "main")
        self.commit({"AGENTS.md": "base\n"})
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("checkout", "-q", "fix/x")
        self.start = self.commit({"AGENTS.md": "branch\n"})
        self.hand_over()
        self.write({"AGENTS.md": "base\n"})
        expected = [] if "AGENTS.md" in pinned_restores() else ["AGENTS.md"]
        self.assertEqual(list(self.files(self.collect())), expected)

    def test_links_and_nested_repository_files_are_handed_over_to_be_refused(self):
        self.hand_over()
        (self.dir / "new-link").symlink_to(self.temp)
        self.write({"inner/.git/config": "x\n"})
        handed = self.files(self.collect())
        self.assertEqual(handed["new-link"][0], "120000")
        self.assertIn("inner/.git/config", handed)

    def test_a_credential_is_never_handed_over(self):
        self.hand_over()
        for name in ("ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "JOB_TOKEN"):
            for target, text in (("a.py", "x fake-secret-1 y\n"),
                                 (".claude-feedback/actions.json", '{"comment": "fake-secret-1"}')):
                with self.subTest(name=name, target=target):
                    self.write({"a.py": "start\n", ".claude-feedback/actions.json": "{}"})
                    self.write({target: text})
                    self.collect(status=1, **{name: "fake-secret-1"})
                    self.assertFalse((self.temp / "handoff/changes.json").exists())


class Publishing(Steps):
    """The second job, against a local bare repository."""

    def setUp(self):
        super().setUp()
        (self.dir / "link").symlink_to("a.py")
        (self.dir / "folder-link").symlink_to(self.temp)
        self.commit({"sub/c.py": "c\n", ".gitattributes": "*.bin filter=probe\n"})
        self.start = self.git("rev-parse", "HEAD").strip()
        self.remote = self.temp / "remote.git"
        self.git("init", "-q", "--bare", str(self.remote))
        self.git("push", "-q", str(self.remote), "main", "fix/x")
        self.fresh = self.temp / "fresh"
        self.git("clone", "-q", "-b", "fix/x", str(self.remote), str(self.fresh))
        self.main = self.tip("main")

    def tip(self, branch):
        return self.git("--git-dir", str(self.remote), "rev-parse", branch).strip()

    def hand(self, *files, actions=None, snapshot=()):
        (self.temp / "handoff").mkdir(exist_ok=True)
        entries = [{"path": p, "mode": m, "content": base64.b64encode(c.encode()).decode()}
                   for p, m, c in files]
        (self.temp / "handoff/changes.json").write_text(
            json.dumps({"files": entries, "actions": actions, "review_comments": list(snapshot)}))

    def publish(self, status=0, branch="fix/x"):
        self.run_step("Publish the changes", status, cwd=self.fresh, START=self.start,
                      BRANCH=branch, DEFAULT_BRANCH="main", PUSH_URL=str(self.remote), TOKEN="")

    def test_changes_become_one_commit_on_the_branch(self):
        self.hand(("a.py", "100644", "fixed\n"), ("new/dir/n.sh", "100755", "n\n"))
        self.publish()
        tip = self.tip("fix/x")
        self.assertEqual(self.git("--git-dir", str(self.remote), "rev-parse", f"{tip}~1").strip(), self.start)
        changed = self.git("--git-dir", str(self.remote), "diff", "--raw", "--abbrev=4", self.start, tip)
        self.assertEqual([line.split()[-1] for line in changed.splitlines()], ["a.py", "new/dir/n.sh"])
        self.assertEqual(self.git("--git-dir", str(self.remote), "show", f"{tip}:a.py"), "fixed\n")
        self.assertEqual(self.tip("main"), self.main)
        self.assertEqual(self.git("status", "--porcelain", cwd=self.fresh), "")

    def test_nothing_changed_makes_no_commit(self):
        for files in ((), (("a.py", "100644", "start\n"),)):
            self.hand(*files)
            self.publish()
            self.assertEqual(self.tip("fix/x"), self.start)

    def assert_refused(self, *entry):
        with self.subTest(entry=entry[:2]):
            # One refused file stops the others too.
            self.hand(("a.py", "100644", "fixed\n"), entry)
            self.publish(status=1)
            self.assertIn("::error title=Changes not published::", self.log)
            self.assertEqual(self.tip("fix/x"), self.start)

    def test_configuration_paths_are_refused(self):
        for path in (".git/config", "sub/.git/config", "sub/.GIT", "git~1/config", ".github/workflows/w.yml",
                     ".claude/settings.json", "sub/.claude/settings.json", ".mcp.json", ".husky/pre-commit",
                     ".gitmodules", ".gitattributes", "sub/.gitattributes", "CLAUDE.md", "sub/claude.md",
                     "AGENTS.md", ".claude.json", ".ripgreprc", "bunfig.toml", ".env", ".npmrc",
                     ".vscode/tasks.json", "lefthook.yml", "x/action.yml", "sub/HEAD"):
            self.assert_refused(path, "100644", "x\n")

    def test_reviewer_and_scanner_settings_are_refused(self):
        for name in (".coderabbit.yaml", ".coderabbit.yml", ".CodeRabbit.YAML", ".CODERABBIT.yml",
                     ".gitleaks.toml", ".gitleaksignore", "osv-scanner.toml", "rust-toolchain",
                     "rust-toolchain.toml", ".semgrepignore", ".trivyignore", ".SemgrepIgnore", ".TRIVYIGNORE"):
            for path in (name, f"sub/deeper/{name}"):
                self.assert_refused(path, "100644", "x\n")

    def test_reviewer_instruction_files_are_refused(self):
        for name in (".cursorrules", ".windsurfrules", ".clinerules", "GEMINI.md", "AGENT.md", "REVIEW.md",
                     ".CursorRules", "gemini.MD", "Agent.md", "review.md"):
            for path in (name, f"sub/deeper/{name}"):
                self.assert_refused(path, "100644", "x\n")
        for folder in (".clinerules", ".rules", ".gemini", ".greptile", ".agents", ".Gemini", ".AGENTS"):
            for path in (f"{folder}/a.md", f"sub/deeper/{folder}/a.md"):
                self.assert_refused(path, "100644", "x\n")

    def test_the_yarn_folder_is_refused(self):
        for path in (".yarn", ".yarn/releases/yarn.cjs", "sub/deeper/.Yarn/plugins/p.cjs"):
            self.assert_refused(path, "100644", "x\n")

    def test_codex_settings_are_refused(self):
        for path in (".codex", ".codex/config.toml", "sub/deeper/.Codex/a.md"):
            self.assert_refused(path, "100644", "x\n")

    def test_a_path_differing_only_in_case_from_one_on_the_branch_is_refused(self):
        for path in ("A.py", "Sub/new.py", "sub/C.py", "SUB"):
            self.assert_refused(path, "100644", "x\n")

    def test_published_paths_differing_only_in_case_are_refused(self):
        for first, second in (("new.py", "NEW.py"), ("tmp/a.txt", "Tmp/b.txt"), ("d/e/f", "d/E")):
            with self.subTest(first=first, second=second):
                self.hand((first, "100644", "x\n"), (second, "100644", "y\n"))
                self.publish(status=1)
                self.assertIn("::error title=Changes not published::", self.log)
                self.assertEqual(self.tip("fix/x"), self.start)

    def test_names_already_differing_only_in_case_can_still_be_edited(self):
        self.start = self.commit({"Twin.py": "1\n", "twin.py": "2\n"})
        self.git("push", "-q", str(self.remote), "fix/x")
        self.git("pull", "-q", cwd=self.fresh)
        self.hand(("twin.py", "100644", "fixed\n"), ("sub/new.py", "100644", "n\n"))
        self.publish()
        self.assertEqual(self.git("--git-dir", str(self.remote), "show", "fix/x:twin.py"), "fixed\n")

    def test_anything_but_a_plain_relative_path_is_refused(self):
        for path in ("/etc/x", "../x", "sub/../../x", "sub//x", "./x", "x/", "a\nb", "a\\b", ".git ", "x."):
            self.assert_refused(path, "100644", "x\n")

    def test_links_and_repositories_are_refused(self):
        for path, mode in (("l", "120000"), ("m", "160000"), ("link", "100644"),
                           ("folder-link/x", "100644"), ("a.py/x", "100644"), ("sub", "100644")):
            self.assert_refused(path, mode, "x\n")
        self.assertFalse((self.temp / "x").exists())

    def test_no_filter_runs(self):
        marker = self.temp / "ran"
        self.git("config", "--global", "filter.probe.clean", f"touch {marker}; cat")
        self.assert_refused("data.bin", "100644", "x\n")
        self.assertFalse(marker.exists())

    def test_filter_names_that_read_like_no_filter_are_refused(self):
        names = ("unspecified", "unset")
        self.start = self.commit({".gitattributes": "".join(f"*.{n} filter={n}\n" for n in names)})
        self.git("push", "-q", str(self.remote), "fix/x")
        self.git("pull", "-q", cwd=self.fresh)
        for name in names:
            marker = self.temp / f"ran-{name}"
            self.git("config", "--global", f"filter.{name}.clean", f"touch {marker}; cat")
            self.assert_refused(f"data.{name}", "100644", "x\n")
            self.assertFalse(marker.exists())
            self.git("config", "--global", "--unset", f"filter.{name}.clean")

    def test_no_hook_runs(self):
        marker = self.temp / "ran"
        for name in ("post-index-change", "pre-push", "reference-transaction"):
            hook = self.fresh / ".git/hooks" / name
            hook.parent.mkdir(exist_ok=True)
            hook.write_text(f"#!/bin/sh\necho {name} >> {marker}\n")
            hook.chmod(0o755)
        self.hand(("a.py", "100644", "fixed\n"))
        self.publish()
        self.assertNotEqual(self.tip("fix/x"), self.start)
        # The receiving repository has no hooks, so any entry comes from the publishing side.
        self.assertEqual(marker.read_text() if marker.exists() else "", "")

    def test_too_much_is_refused(self):
        self.assert_refused("big", "100644", "x" * 4_000_001)

    def test_the_default_branch_is_never_pushed(self):
        self.hand(("a.py", "100644", "fixed\n"))
        self.publish(status=1, branch="main")
        self.assertEqual(self.tip("main"), self.main)

    def test_a_branch_that_moved_is_not_overwritten(self):
        other = self.commit({"b.py": "someone else\n"})
        self.git("push", "-q", str(self.remote), "fix/x")
        self.hand(("a.py", "100644", "fixed\n"))
        self.publish(status=1)
        self.assertEqual(self.tip("fix/x"), other)

    def heads(self):
        return self.git("--git-dir", str(self.remote), "for-each-ref", "--format=%(refname)", "refs/heads").split()

    def test_a_deleted_branch_is_not_recreated(self):
        self.git("--git-dir", str(self.remote), "update-ref", "-d", "refs/heads/fix/x")
        self.hand(("a.py", "100644", "fixed\n"))
        self.publish(status=1)
        self.assertEqual(self.heads(), ["refs/heads/main"])

    def test_a_rewound_branch_is_not_moved_forward_again(self):
        self.git("--git-dir", str(self.remote), "update-ref", "refs/heads/fix/x", self.main)
        self.hand(("a.py", "100644", "fixed\n"))
        self.publish(status=1)
        self.assertEqual(self.tip("fix/x"), self.main)

    def test_a_closed_pull_request_gets_no_commit(self):
        self.fixture["state"] = "closed"
        self.hand(("a.py", "100644", "fixed\n"))
        self.publish(status=1)
        self.assertEqual(self.tip("fix/x"), self.start)
        self.fixture["remote"] = self.start
        self.run_step("Check the branch", status=1, START=self.start)

    def test_the_push_is_not_given_the_job_token(self):
        seen = self.temp / "seen"
        # A stand-in for git, first on PATH, records what the push is given.
        wrapper = self.temp / "git"
        wrapper.write_text(f'#!/bin/sh\ncase " $* " in *" push "*) env > {seen};; esac\n'
                           f'exec {shutil.which("git")} "$@"\n')
        wrapper.chmod(0o755)
        self.hand(("a.py", "100644", "fixed\n"))
        with mock.patch.dict(os.environ, {"GH_TOKEN": "fake-job-token"}):
            self.publish()
        self.assertNotIn("fake-job-token", seen.read_text())

    def test_the_branch_is_looked_up_again(self):
        env = {"START": self.start}
        self.fixture["remote"] = self.start
        self.assertEqual(self.run_step("Check the branch", **env).strip(), "ref=fix/x")
        for change in ({"remote": "0" * 40}, {"repo": "fork/r"}, {"remote": None}):
            with self.subTest(change=change):
                fixture = dict(self.fixture)
                self.fixture.update(change)
                self.run_step("Check the branch", status=None, **env)
                self.assertNotEqual(self.code, 0)
                self.fixture = fixture

    ACTIONS = {"replies": [{"comment_id": 2, "body": "a"}, {"comment_id": 3, "body": "b"}],
               "comment": "c"}
    ALL = ["repos/o/r/pulls/1/comments/1/replies", "repos/o/r/pulls/1/comments/3/replies",
           "repos/o/r/issues/1/comments"]

    def reply(self, actions, status=0, published="success", snapshot=(1, 2, 3)):
        self.fixture["review_comments"] = [
            comment(1, "me", "OWNER"), dict(comment(2, "me", "OWNER"), in_reply_to_id=1),
            comment(3, "me", "OWNER", path="b.py")]
        self.hand(actions=actions, snapshot=snapshot)
        (self.temp / "posts").write_text("")
        self.run_step("Post the replies", status, PUBLISHED=published)
        return self.posts()

    def bodies(self, posts):
        return [json.loads(p["body"])["body"] for p in posts]

    def test_replies_go_to_the_top_comment_as_written(self):
        posts = self.reply(self.ACTIONS)
        self.assertEqual([p["path"] for p in posts], self.ALL)
        self.assertEqual(self.bodies(posts), ["a", "b", "c"])

    def test_replies_for_unpublished_work_are_replaced(self):
        for outcome in ("failure", "skipped", ""):
            with self.subTest(outcome=outcome):
                posts = self.reply(self.ACTIONS, published=outcome)
                self.assertEqual([p["path"] for p in posts], self.ALL)
                for body in self.bodies(posts):
                    self.assertIn("were not published to this pull request", body)

    def test_only_this_pull_requests_comments_are_replied_to(self):
        posts = self.reply({"replies": [{"comment_id": 1, "body": "@/etc/passwd"},
                                        {"comment_id": 9, "body": "no"}]})
        self.assertEqual([p["path"] for p in posts], self.ALL[:1])
        self.assertEqual(self.bodies(posts), ["@\u200b/etc/passwd"])
        self.assertIn("::warning title=Entries ignored::1 ", self.log)

    def test_only_comments_in_the_snapshot_are_replied_to(self):
        # Comment 3 is on the pull request but was not in what Claude was given.
        posts = self.reply(self.ACTIONS, snapshot=(1, 2))
        self.assertEqual([p["path"] for p in posts], [self.ALL[0], self.ALL[2]])
        self.assertIn("::warning title=Entries ignored::1 ", self.log)

    def test_no_snapshot_ids_means_no_replies(self):
        posts = self.reply(self.ACTIONS, snapshot=())
        self.assertEqual([p["path"] for p in posts], self.ALL[2:])
        self.assertIn("::warning title=Entries ignored::2 ", self.log)

    def test_mentions_are_neutralised(self):
        text = ("@coderabbitai resolve\n`@claude` x@y.z @@org/team "
                "&#64;a &#064;b &#x40;c &#X040;d &commat;e")
        quiet = ("@\u200bcoderabbitai resolve\n`@\u200bclaude` x@\u200by.z @\u200b@\u200borg/team "
                 "@\u200ba @\u200bb @\u200bc @\u200bd @\u200be")
        posts = self.reply({"replies": [{"comment_id": 1, "body": text}], "comment": text})
        self.assertEqual(self.bodies(posts), [quiet, quiet])

    def test_mentions_written_without_a_semicolon_are_neutralised(self):
        text = "&#64a &#064b &#x40g &#X040z"
        quiet = "@\u200ba @\u200bb @\u200bg @\u200bz"
        posts = self.reply({"replies": [{"comment_id": 1, "body": text}], "comment": text})
        self.assertEqual(self.bodies(posts), [quiet, quiet])

    def test_other_character_references_are_left_alone(self):
        text = "&#640; &#x40a; &#x400; &#6; &commat"
        posts = self.reply({"replies": [{"comment_id": 1, "body": text}]})
        self.assertEqual(self.bodies(posts), [text])

    def test_a_reply_that_is_not_a_string_carries_nothing(self):
        posts = self.reply({"replies": [{"comment_id": 1, "body": ["@claude"]}]})
        self.assertEqual(self.bodies(posts), [None])

    def test_one_failure_does_not_stop_the_rest(self):
        for failing in ("comments/1/replies", "issues/1/comments"):
            with self.subTest(failing=failing):
                self.fixture["fail"] = [failing]
                self.assertEqual([p["path"] for p in self.reply(self.ACTIONS, status=1)], self.ALL)

    def test_a_comment_that_is_not_a_string_is_not_posted(self):
        for value in (True, 0, ["x"], {"a": 1}):
            with self.subTest(value=value):
                self.assertEqual(self.reply({"comment": value}, status=1), [])
        for actions in ({"comment": None}, {"comment": ""}, None, "text"):
            self.assertEqual(self.reply(actions), [])


if __name__ == "__main__":
    unittest.main()
