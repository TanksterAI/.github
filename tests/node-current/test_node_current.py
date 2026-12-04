"""Tests for the "Resolve the latest stable Node" steps.

The same script is inlined in .github/actions/runtime-gate/action.yml,
.github/workflows/runtime-gate.yml and .github/workflows/runtime-gate-selftest.yml,
because a reusable workflow cannot run a file from this repository. These tests
hold the copies identical and run the script against recorded index shapes,
with a fake curl on PATH (offline):

    python3 -m unittest discover -s tests/node-current -v

Standard library only: the YAML is read with PyYAML when it is installed,
else converted to JSON with yq v4, as the other tests here do.
"""

import json
import os
import stat
import subprocess
import tempfile
import unittest

try:
    import yaml
except ImportError:  # pragma: no cover - depends on the runner
    yaml = None

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
STEP = "Resolve the latest stable Node"
FILES = [
    ".github/actions/runtime-gate/action.yml",
    ".github/workflows/runtime-gate.yml",
    ".github/workflows/runtime-gate-selftest.yml",
]


def steps(doc):
    if "runs" in doc:
        yield from doc["runs"]["steps"]
    for job in (doc.get("jobs") or {}).values():
        yield from job.get("steps", [])


def scripts():
    out = {}
    for f in FILES:
        path = os.path.join(ROOT, f)
        if yaml is not None:
            with open(path) as fh:
                doc = yaml.safe_load(fh)
        else:
            # mikefarah yq v4 first; the Python yq (a jq wrapper) prints JSON by default.
            proc = subprocess.run(["yq", "-o=json", ".", path], capture_output=True, text=True)
            if proc.returncode != 0:
                proc = subprocess.run(["yq", ".", path], check=True, capture_output=True, text=True)
            doc = json.loads(proc.stdout)
        found = [s["run"] for s in steps(doc) if s.get("name") == STEP]
        out[f] = found
    return out


def resolve(index, script):
    """Runs the step's script with curl answering `index` (a list, or raw text)."""
    with tempfile.TemporaryDirectory() as tmp:
        body = os.path.join(tmp, "index.json")
        with open(body, "w") as fh:
            fh.write(index if isinstance(index, str) else json.dumps(index))
        curl = os.path.join(tmp, "curl")
        with open(curl, "w") as fh:
            fh.write(f'#!/usr/bin/env bash\ncat "{body}"\n')
        os.chmod(curl, stat.S_IRWXU)
        out = os.path.join(tmp, "out")
        open(out, "w").close()
        env = dict(os.environ, PATH=f"{tmp}:{os.environ['PATH']}", GITHUB_OUTPUT=out)
        proc = subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True)
        with open(out) as fh:
            return proc.returncode, fh.read(), proc.stdout + proc.stderr


def rel(v):
    return {"version": v}


class NodeCurrent(unittest.TestCase):
    def setUp(self):
        self.found = scripts()
        self.script = self.found[FILES[0]][0]

    def test_every_file_has_exactly_one_identical_copy(self):
        for f, found in self.found.items():
            self.assertEqual(len(found), 1, f)
            self.assertEqual(found[0], self.script, f"{f} has drifted from {FILES[0]}")

    def test_a_prerelease_at_the_top_is_skipped(self):
        # The shape that broke CI on 4 Dec 2026.
        code, out, _ = resolve([rel("v27.0.0-alpha.0.2.0"), rel("v26.3.1"), rel("v24.12.0")], self.script)
        self.assertEqual(code, 0)
        self.assertEqual(out, "version=26.3.1\n")

    def test_an_lts_patch_published_after_current_is_not_taken(self):
        code, out, _ = resolve([rel("v24.12.1"), rel("v26.3.1"), rel("v26.3.0")], self.script)
        self.assertEqual((code, out), (0, "version=26.3.1\n"))

    def test_versions_compare_as_numbers_not_text(self):
        code, out, _ = resolve([rel("v26.9.0"), rel("v26.10.0"), rel("v9.99.99")], self.script)
        self.assertEqual((code, out), (0, "version=26.10.0\n"))

    def test_release_candidates_and_nightlies_are_skipped(self):
        code, out, _ = resolve(
            [rel("v27.0.0-rc.1"), rel("v27.0.0-nightly20261203abc"), rel("v26.3.1")], self.script
        )
        self.assertEqual((code, out), (0, "version=26.3.1\n"))

    def test_no_stable_release_fails_closed(self):
        code, out, log = resolve([rel("v27.0.0-alpha.1")], self.script)
        self.assertNotEqual(code, 0)
        self.assertEqual(out, "")
        self.assertIn("no stable release", log)

    def test_an_unreadable_index_fails_closed(self):
        code, out, _ = resolve("<html>gateway timeout</html>", self.script)
        self.assertNotEqual(code, 0)
        self.assertEqual(out, "")


if __name__ == "__main__":
    unittest.main()
