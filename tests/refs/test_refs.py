"""The steps that take a ref from a person must not guess between a tag and a branch.

Runs the real run: scripts of move-major-tag.yml and eval-harness.yml. In the
stand-in for GitHub, as here, `v1` is both a stale branch and a tag.

    python3 -m unittest discover -s tests/refs -v
"""

import os
import re
import subprocess
import tempfile
import textwrap
import unittest

WORKFLOWS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".github", "workflows")
MAIN, TAG, STALE, SIDE = ("a" * 40, "b" * 40, "c" * 40, "d" * 40)

GH = f"""#!/bin/bash
echo "$*" >> "$CALLS"
case "$*" in
  *"-X PATCH"*|*"-X POST"*) ;;
  *git/ref/heads/main*) echo "commit {MAIN}" ;;
  *git/ref/tags/v1*"type"*) echo "commit {TAG}" ;;
  *git/ref/tags/v1*) echo {TAG} ;;
  *git/ref/tags/signed*) echo "tag {'e' * 40}" ;;
  *git/tags/{'e' * 40}*) echo "commit {TAG}" ;;
  *git/ref/heads/v1*) echo "commit {STALE}" ;;
  *git/ref/heads/side*) echo "commit {SIDE}" ;;
  *commits/bbbbbbb*) echo {TAG} ;;
  *commits/v1*|*commits/ccccccd*) echo {STALE} ;;
  *compare/{SIDE}...*) echo diverged ;;
  *compare/*...{MAIN}*|*compare/*...main*) echo ahead ;;
  *) echo "HTTP 404: $*" >&2; exit 1 ;;
esac
"""


def script(workflow, step):
    with open(os.path.join(WORKFLOWS, workflow), encoding="utf-8") as handle:
        text = handle.read()
    match = re.search(rf"- name: {re.escape(step)}\n(?:.*\n)*?        run: \|\n((?:          .*\n|\n)+)", text)
    return textwrap.dedent(match.group(1))


class Refs(unittest.TestCase):
    def run_step(self, code, **env):
        with tempfile.TemporaryDirectory() as tmp:
            with open(os.path.join(tmp, "gh"), "w", encoding="utf-8") as handle:
                handle.write(GH)
            os.chmod(os.path.join(tmp, "gh"), 0o755)
            files = {k: os.path.join(tmp, k) for k in ("CALLS", "GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY")}
            for path in files.values():
                with open(path, "w", encoding="utf-8"):
                    pass
            p = subprocess.run(["bash", "-c", code], capture_output=True, text=True,
                               env={**files, **env, "PATH": tmp + ":" + os.environ["PATH"]})
            with open(files["CALLS"], encoding="utf-8") as calls, open(files["GITHUB_OUTPUT"], encoding="utf-8") as out:
                return p, calls.read(), out.read()

    def move(self, want):
        p, calls, _ = self.run_step(script("move-major-tag.yml", "Move"), REPO="o/r", TAG="v1", WANT=want)
        moved = re.search(r"-X PATCH \S*/git/refs/tags/v1 -f sha=(\S+)", calls)
        return p, moved and moved.group(1)

    def test_move_major_tag_resolves_by_full_name(self):
        for want, sha in {"": MAIN, "main": MAIN, "refs/tags/v1": TAG, "refs/heads/v1": STALE, "refs/tags/signed": TAG,
                          "bbbbbbb": TAG}.items():
            p, moved = self.move(want)
            self.assertEqual((p.returncode, moved), (0, sha), (want, p.stdout + p.stderr))

    def test_move_major_tag_refuses_what_could_be_two_things(self):
        for want in ("v1", "side", "heads/v1", "refs/pull/1/head", "refs/tags/../heads/v1", "refs/tags/none",
                     "ccccccd",             # a branch named like a short SHA
                     "refs/heads/side"):    # not on main
            p, moved = self.move(want)
            self.assertNotEqual(p.returncode, 0, want)
            self.assertIsNone(moved, want)

    def test_eval_harness_ref(self):
        code = script("eval-harness.yml", "Check the harness ref names one thing")
        for ref, out in {"main": "refs/heads/main", MAIN: MAIN, "refs/tags/v1": "refs/tags/v1",
                         "refs/heads/runs/nightly": "refs/heads/runs/nightly"}.items():
            p, _, output = self.run_step(code, HARNESS_REF=ref)
            self.assertEqual((p.returncode, output), (0, f"ref={out}\n"), (ref, p.stderr))
        for ref in ("v1", "", "a" * 39, "refs/pull/1/head", "main\nref=x", "tags/v1"):
            p, _, output = self.run_step(code, HARNESS_REF=ref)
            self.assertEqual((p.returncode, output), (1, ""), repr(ref))

    def test_the_checkout_uses_the_checked_ref(self):
        with open(os.path.join(WORKFLOWS, "eval-harness.yml"), encoding="utf-8") as handle:
            text = handle.read()
        self.assertEqual(text.count("inputs.harness-ref"), 1)
        self.assertIn("ref: ${{ steps.ref.outputs.ref }}\n", text)


if __name__ == "__main__":
    unittest.main()
