"""A job that gives a model the checkout ends by removing the checkout's git data.

Runs the last step's own script over a stand-in workspace.

    python3 -m unittest discover -s tests/checkout-cleanup -v
"""

import os
import re
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github" / "workflows"
NAME = "Remove the checkout's git data"


def last_step(workflow):
    """The last step of the file's last job, which is the one that runs the model."""
    text = (WORKFLOWS / workflow).read_text()
    steps = text[text.rindex("\n    steps:\n"):]
    assert "anthropics/claude-code-action@" in steps, workflow
    return re.split(r"\n      - ", steps)[-1]


class CheckoutCleanup(unittest.TestCase):
    JOBS = ("claude-address-feedback.yml", "conflict-sweep.yml")

    def test_it_is_the_last_step_and_always_runs(self):
        for workflow in self.JOBS:
            with self.subTest(workflow=workflow):
                step = last_step(workflow)
                self.assertTrue(step.startswith(f"name: {NAME}\n"), step)
                self.assertIn("\n        if: always()\n", step)

    def test_it_removes_the_git_data_and_keeps_the_rest(self):
        for workflow in self.JOBS:
            with self.subTest(workflow=workflow), tempfile.TemporaryDirectory() as tmp:
                workspace, temp = Path(tmp, "workspace"), Path(tmp, "temp")
                (workspace / ".git").mkdir(parents=True)
                (workspace / ".git" / "config").write_text("[core]\n")
                (workspace / "kept").write_text("x\n")
                temp.mkdir()
                (temp / "git-credentials-0a1b.config").write_text("x\n")
                (temp / "other").write_text("x\n")
                script = textwrap.dedent(last_step(workflow).split("run: |\n", 1)[1])
                subprocess.run(
                    ["bash", "-c", script],
                    cwd=workspace,
                    env={**os.environ, "GITHUB_WORKSPACE": str(workspace), "RUNNER_TEMP": str(temp)},
                    check=True,
                )
                self.assertEqual(os.listdir(workspace), ["kept"])
                self.assertEqual(os.listdir(temp), ["other"])


if __name__ == "__main__":
    unittest.main()
