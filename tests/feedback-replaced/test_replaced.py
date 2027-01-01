"""What claude-address-feedback's hook keeps out of Claude's commits.

claude-code-action leaves the base branch's copies of some files in the working
tree. The workflow's own hook runs here against a real repository in that state.
"""

import json
import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

WORKFLOW = Path(__file__).parents[2] / ".github/workflows/claude-address-feedback.yml"


def step_script(name):
    lines = WORKFLOW.read_text().splitlines()
    start = lines.index(f"      - name: {name}")
    run = lines.index("        run: |", start)
    block = []
    for line in lines[run + 1 :]:
        if line and not line.startswith(" " * 10):
            break
        block.append(line)
    return textwrap.dedent("\n".join(block))


def hook_command():
    lines = WORKFLOW.read_text().splitlines()
    block = []
    for line in lines[lines.index("          settings: >-") + 1 :]:
        if not line.startswith(" " * 12):
            break
        block.append(line.strip())
    settings = json.loads(" ".join(block))
    return settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]


class ReplacedFiles(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name, "repo")
        self.repo.mkdir()
        self.env = dict(
            os.environ, RUNNER_TEMP=tmp.name, CLAUDE_PROJECT_DIR=str(self.repo),
            GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
            GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t",
            GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t",
        )
        self.sh("git init -q")
        self.write("package.json", "pull request")
        self.write("CLAUDE.md", "added by the pull request")
        self.write("app.js", "bug")
        self.sh("git add -A && git commit -qm pr")
        subprocess.run(
            ["bash", "-c", step_script("Write the replaced-files hook")],
            env=self.env, check=True,
        )
        # What the action leaves: a file replaced, one removed, one added.
        self.write("package.json", "base")
        (self.repo / "CLAUDE.md").unlink()
        self.write(".claude/[base] only.json", "base")

    def sh(self, command):
        return subprocess.run(
            ["bash", "-c", command], cwd=self.repo, env=self.env,
            check=True, capture_output=True, text=True,
        ).stdout

    def write(self, path, text):
        (self.repo / path).parent.mkdir(exist_ok=True)
        (self.repo / path).write_text(text + "\n")

    def committed(self, command):
        self.sh(command)
        return sorted(self.sh("git show --name-only --format= HEAD").splitlines())

    def test_without_the_hook_the_replacements_are_committed(self):
        self.write("app.js", "fixed")
        self.assertEqual(
            self.committed("git add -A && git commit -qm fix"),
            [".claude/[base] only.json", "CLAUDE.md", "app.js", "package.json"],
        )

    def test_broad_staging_commits_only_claudes_work(self):
        for command in (
            "git add -A && git commit -qm fix",
            "git add . && git commit -qm fix",
            "git add new.js && git commit -qam fix",
        ):
            with self.subTest(command=command):
                self.setUp()
                self.sh(hook_command())
                self.write("app.js", "fixed")
                self.write("new.js", "new")
                # A later tool call must not hide Claude's own edits.
                self.sh(hook_command())
                self.assertEqual(self.committed(command), ["app.js", "new.js"])

    def test_a_hook_that_fails_blocks_the_tool(self):
        self.env["CLAUDE_PROJECT_DIR"] = "/nonexistent"
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            self.sh(hook_command())
        self.assertEqual(failure.exception.returncode, 2)


if __name__ == "__main__":
    unittest.main()
