"""Tests for .github/actions/node-stable, the one place that decides which Node
"current" means: the latest stable Current release.

They run its script against recorded index shapes with a fake curl on PATH
(offline), and check that no other file in this repository resolves Node
versions itself:

    python3 -m unittest discover -s tests/node-current -v

Standard library only: the YAML is read with PyYAML when it is installed,
else converted to JSON with yq v4, as the other tests here do.
"""

import json
import os
import re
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
ACTION = ".github/actions/node-stable/action.yml"



# setup-node's node-version, or an input's default, set to an alias that
# setup-node resolves to the first entry of index.json (pre-releases included).
# "default: node" is the runtime-gate workflow's `setup` input, not a version.
# Quotes, case and a trailing comment do not hide it.
FLOATING = re.compile(
    r"^\s*(?:node-version:\s*[\"']?(current|latest|node)|default:\s*[\"']?(current|latest))"
    r"[\"']?\s*(?:#.*)?$",
    re.M | re.I,
)

def load(path):
    if yaml is not None:
        with open(path) as fh:
            return yaml.safe_load(fh)
    # mikefarah yq v4 first; the Python yq (a jq wrapper) prints JSON by default.
    proc = subprocess.run(["yq", "-o=json", ".", path], capture_output=True, text=True)
    if proc.returncode != 0:
        proc = subprocess.run(["yq", ".", path], check=True, capture_output=True, text=True)
    return json.loads(proc.stdout)


def resolve(index, script):
    """Runs the step's script with curl answering `index` (a list, or raw text)."""
    with tempfile.TemporaryDirectory() as tmp:
        body = os.path.join(tmp, "index.json")
        with open(body, "w") as fh:
            fh.write(index if isinstance(index, str) else json.dumps(index or []))
        curl = os.path.join(tmp, "curl")
        with open(curl, "w") as fh:
            if index is None:  # curl -f on an HTTP error: exit 22, no output
                fh.write("#!/usr/bin/env bash\nexit 22\n")
            else:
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
        steps = load(os.path.join(ROOT, ACTION))["runs"]["steps"]
        runs = [step["run"] for step in steps if "run" in step]
        self.assertEqual(len(runs), 1)
        self.script = runs[0]

    def test_no_other_file_resolves_node_versions_itself(self):
        # One copy of the rule: everything else uses node-stable.
        others = []
        for base, _, files in os.walk(os.path.join(ROOT, ".github")):
            for name in files:
                path = os.path.join(base, name)
                if not name.endswith((".yml", ".yaml")) or path.endswith(ACTION):
                    continue
                with open(path) as fh:
                    if "nodejs.org/dist/index.json" in fh.read():
                        others.append(os.path.relpath(path, ROOT))
        self.assertEqual(others, [])

    def test_no_setup_node_takes_a_floating_alias(self):
        # setup-node's own aliases are what broke CI: "current", "latest" and
        # "node" take the first entry of the index, pre-releases included.
        # Every node-version must come from node-stable, a version file or an
        # explicit version. The two places that still pass "current" are
        # listed here until the next change moves them onto node-stable, so
        # this list can only shrink.
        known = {
            (".github/actions/runtime-gate/action.yml", "current"),
            (".github/workflows/runtime-gate.yml", "current"),
        }
        found = set()
        # setup-node's node-version, and an input's default of current or
        # latest ("default: node" is the runtime-gate workflow's `setup` input).
        pattern = FLOATING
        for base, _, files in os.walk(os.path.join(ROOT, ".github")):
            for name in files:
                if not name.endswith((".yml", ".yaml")):
                    continue
                path = os.path.join(base, name)
                with open(path) as fh:
                    for groups in pattern.findall(fh.read()):
                        found.add((os.path.relpath(path, ROOT), (groups[0] or groups[1]).lower()))
        self.assertLessEqual(found, known, "setup-node given a floating alias")

    def test_the_floating_alias_pattern_matches_every_spelling(self):
        # The guard above is only as good as this pattern.
        for line in (
            "node-version: current",
            "  node-version: 'latest'",
            'node-version: "node"',
            "node-version: current # pinned",
            "node-version: Current",
            "default: latest  # floating",
            "default: 'CURRENT'",
        ):
            self.assertTrue(FLOATING.search(line), line)
        for line in (
            "node-version: 26.14.0",
            "node-version: ${{ steps.stable.outputs.version }}",
            "node-version: currently",
            "default: node",
            "# node-version: current",
        ):
            self.assertFalse(FLOATING.search(line), line)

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

    def test_a_failed_download_fails_closed_with_an_error(self):
        code, out, log = resolve(None, self.script)
        self.assertNotEqual(code, 0)
        self.assertEqual(out, "")
        self.assertIn("could not read", log)

    def test_an_unreadable_index_fails_closed(self):
        code, out, _ = resolve("<html>gateway timeout</html>", self.script)
        self.assertNotEqual(code, 0)
        self.assertEqual(out, "")


if __name__ == "__main__":
    unittest.main()
