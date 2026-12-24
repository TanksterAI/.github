"""The steps that take a ref from a person must not guess between a tag and a branch.

Runs the real run: scripts of move-major-tag.yml and eval-harness.yml. In the
stand-in for GitHub, as here, `v1` is both a stale branch and a tag.

    python3 -m unittest discover -s tests/refs -v
"""

import base64
import os
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest

WORKFLOWS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".github", "workflows")
MAIN, TAG, STALE, SIDE = ("a" * 40, "b" * 40, "c" * 40, "d" * 40)
BASIC = base64.b64encode(b"x-access-token:t").decode()
HEADER = f"AUTHORIZATION: basic {BASIC}"

GH = f"""#!/bin/bash
echo "$*" >> "$CALLS"
case "$*" in
  *"-X PATCH"*|*"-X POST"*) ;;
  *git/ref/heads/main*) echo "commit {MAIN}" ;;
  *git/ref/tags/v1*"type"*) echo "commit {TAG}" ;;
  *git/ref/tags/v1*) echo {TAG} ;;
  *git/ref/tags/signed*) echo "tag {'e' * 40}" ;;
  *git/ref/tags/outer*) echo "tag {'f' * 40}" ;;
  *git/tags/{'f' * 40}*) echo "tag {'e' * 40}" ;;
  *git/ref/tags/v1.2.3+build*|*git/ref/heads/release+ci*) echo "commit {TAG}" ;;
  *"git/ref/tags/odd%23%25%7Bbranch%7D "*) echo "commit {TAG}" ;;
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

# `git ls-remote` answers from a stand-in for eval-harness; everything else is real git.
# The stand-in is private: it answers only when the headers git would send, those after the last
# empty value, are exactly the one for the token.
GIT = f"""#!/bin/bash
if [ "$1" != "ls-remote" ]; then exec {shutil.which("git")} "$@"; fi
[ -z "${{UNREADABLE:-}}" ] || exit 128
sent=$({shutil.which("git")} config --get-all http.https://github.com/.extraheader | awk '$0 == "" {{ s = ""; next }} {{ s = s $0 ";" }} END {{ printf "%s", s }}')
[ "$sent" = "{HEADER};" ] || exit 128
shift 2
for want in "$@"; do
  case "$want" in
    refs/tags/v1|refs/heads/only-branch|refs/tags/both|refs/heads/both) printf '%s\\t%s\\n' {TAG} "$want" ;;
    refs/tags/nested) printf '%s\\trefs/heads/refs/tags/nested\\n' {STALE} ;;
  esac
done
"""


def script(workflow, step):
    with open(os.path.join(WORKFLOWS, workflow), encoding="utf-8") as handle:
        text = handle.read()
    match = re.search(rf"- name: {re.escape(step)}\n(?:.*\n)*?        run: \|\n((?:          .*\n|\n)+)", text)
    return textwrap.dedent(match.group(1))


class Refs(unittest.TestCase):
    def run_step(self, code, **env):
        with tempfile.TemporaryDirectory() as tmp:
            for name, body in (("gh", GH), ("git", GIT)):
                with open(os.path.join(tmp, name), "w", encoding="utf-8") as handle:
                    handle.write(body)
                os.chmod(os.path.join(tmp, name), 0o755)
            files = {k: os.path.join(tmp, k) for k in ("CALLS", "GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY")}
            for path in files.values():
                with open(path, "w", encoding="utf-8"):
                    pass
            # A header a runner already holds for github.com, which must not be sent beside ours.
            config = os.path.join(tmp, "gitconfig")
            with open(config, "w", encoding="utf-8") as handle:
                handle.write('[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic stale\n')
            p = subprocess.run(["bash", "-c", code], capture_output=True, text=True,
                               env={"GIT_CONFIG_GLOBAL": config, "GIT_CONFIG_NOSYSTEM": "1", **files, **env,
                                    "PATH": tmp + ":" + os.environ["PATH"]})
            with open(files["CALLS"], encoding="utf-8") as calls, open(files["GITHUB_OUTPUT"], encoding="utf-8") as out:
                return p, calls.read(), out.read()

    def move(self, want):
        p, calls, _ = self.run_step(script("move-major-tag.yml", "Move"), REPO="o/r", TAG="v1", WANT=want)
        moved = re.search(r"-X PATCH \S*/git/refs/tags/v1 -f sha=(\S+)", calls)
        return p, moved and moved.group(1)

    def test_move_major_tag_resolves_by_full_name(self):
        for want, sha in {"": MAIN, "main": MAIN, "refs/tags/v1": TAG, "refs/heads/v1": STALE, "refs/tags/signed": TAG,
                          "refs/tags/outer": TAG, "refs/tags/v1.2.3+build": TAG, "refs/heads/release+ci": TAG,
                          "refs/tags/odd#%{branch}": TAG, "bbbbbbb": TAG}.items():
            p, moved = self.move(want)
            self.assertEqual((p.returncode, moved), (0, sha), (want, p.stdout + p.stderr))

    def test_move_major_tag_refuses_what_could_be_two_things(self):
        for want in ("v1", "side", "heads/v1", "refs/pull/1/head", "refs/tags/../heads/v1", "refs/tags/none",
                     "ccccccd",             # a branch named like a short SHA
                     "refs/heads/side"):    # not on main
            p, moved = self.move(want)
            self.assertNotEqual(p.returncode, 0, want)
            self.assertIsNone(moved, want)

    def harness_ref(self, ref, **env):
        code = script("eval-harness.yml", "Check the harness ref names one thing")
        p, _, output = self.run_step(code, HARNESS_REF=ref, **{"TOKEN": "t", **env})
        return p.returncode, output, p.stdout + p.stderr

    def test_eval_harness_ref(self):
        for ref, out in {"main": "refs/heads/main", MAIN: MAIN, "refs/tags/v1": "refs/tags/v1",
                         "refs/heads/runs/nightly": "refs/heads/runs/nightly",
                         "refs/tags/v1.2.3+build": "refs/tags/v1.2.3+build",
                         # A short name that only one thing has, as an existing caller passes.
                         "v1": "refs/tags/v1", "only-branch": "refs/heads/only-branch"}.items():
            code, output, log = self.harness_ref(ref)
            self.assertEqual((code, output), (0, f"ref={out}\n"), (ref, log))

    def test_eval_harness_ref_refuses(self):
        for ref in ("both", "neither", "nested", "", "a" * 39, "refs/pull/1/head", "main\nref=x",
                    "refs/tags/../heads/v1", "v1 x", "v*"):
            code, output, log = self.harness_ref(ref)
            self.assertEqual((code, output), (1, ""), (ref, log))

    def test_eval_harness_token_is_masked_before_it_is_used(self):
        code, output, log = self.harness_ref("v1")
        self.assertEqual((code, output), (0, "ref=refs/tags/v1\n"), log)
        self.assertEqual(log, f"::add-mask::{BASIC}\n")
        # A full ref name asks nothing, so no header is made.
        self.assertEqual(self.harness_ref("refs/tags/v1")[2], "")

    def test_eval_harness_sends_no_header_of_its_own_without_a_token(self):
        # The private stand-in refuses the runner's stale one, so nothing is resolved.
        code, output, log = self.harness_ref("v1", TOKEN="")
        self.assertEqual((code, output), (0, "ref=\n"), log)
        self.assertNotIn("add-mask", log)

    def test_eval_harness_short_name_is_not_guessed_when_the_repo_cannot_be_read(self):
        code, output, log = self.harness_ref("v1", UNREADABLE="1")
        self.assertEqual((code, output), (0, "ref=\n"), log)

    def test_the_checkout_uses_the_checked_ref(self):
        with open(os.path.join(WORKFLOWS, "eval-harness.yml"), encoding="utf-8") as handle:
            text = handle.read()
        self.assertEqual(text.count("inputs.harness-ref"), 1)
        self.assertIn("ref: ${{ steps.ref.outputs.ref }}\n", text)
        # No ref means no checkout: an empty ref would take the default branch.
        self.assertIn("if: steps.ref.outputs.ref != ''\n", text)


if __name__ == "__main__":
    unittest.main()
