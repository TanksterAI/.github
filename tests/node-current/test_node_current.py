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



# Aliases setup-node resolves to the first entry of index.json, which can be a
# pre-release. ("lts/*" never is, so it is not listed here.)
ALIASES = {"current", "latest", "node"}


def floating(doc):
    """Every alias given as a node-version in a loaded workflow or action: a
    setup-node `with`, a matrix list, or an input's default. Reading the YAML
    rather than its lines, quoting, case, comments and flow style cannot hide one."""
    found = []

    def alias(value):
        return isinstance(value, str) and value.strip().lower() in ALIASES

    def walk(node):
        if isinstance(node, dict):
            for key, value in node.items():
                if key == "node-version":
                    values = value if isinstance(value, list) else [value]
                    if isinstance(value, dict):  # an input: its default
                        values = [value.get("default")]
                    found.extend(v.strip().lower() for v in values if alias(v))
                walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(doc)
    return found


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


def rel(v, lts=False):
    # index.json gives "lts" as false or the line's codename.
    return {"version": v, "lts": lts}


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
        # explicit version. Allowed: only the runtime gate's `node-version` input default, which never
        # reaches setup-node as it is: the step before it turns the aliases
        # into node-stable's answer (test_the_runtime_gate_routes_aliases...).
        known = {(".github/workflows/runtime-gate.yml", "current")}
        found = set()
        for base, _, files in os.walk(os.path.join(ROOT, ".github")):
            for name in files:
                if name.endswith((".yml", ".yaml")):
                    path = os.path.join(base, name)
                    found.update((os.path.relpath(path, ROOT), a) for a in floating(load(path)))
        # Equal, not a subset: a site moved onto node-stable must leave this list.
        self.assertEqual(found, known, "setup-node given a floating alias")

    def test_the_runtime_gate_routes_aliases_through_node_stable(self):
        # What makes the allow-listed default above safe: the workflow's own
        # setup-node takes node-stable's version for every alias, and the
        # action's toolkit setup takes node-stable's version too.
        for rel_path in (".github/workflows/runtime-gate.yml", ".github/actions/runtime-gate/action.yml"):
            doc = load(os.path.join(ROOT, rel_path))
            steps = []

            def walk(node):
                if isinstance(node, dict):
                    if isinstance(node.get("steps"), list):
                        steps.extend(node["steps"])
                    for v in node.values():
                        walk(v)
                elif isinstance(node, list):
                    for v in node:
                        walk(v)

            walk(doc)
            stable = [st for st in steps if str(st.get("uses", "")).startswith("TanksterAI/.github/.github/actions/node-stable@")]
            self.assertEqual(len(stable), 1, rel_path)
            self.assertEqual(stable[0].get("id"), "stable", rel_path)
            setups = [st for st in steps if str(st.get("uses", "")).startswith("actions/setup-node@") and st.get("with", {}).get("node-version") != "lts/*"]
            self.assertEqual(len(setups), 1, rel_path)
            setup = setups[0]
            # The setup step comes straight after the resolver.
            self.assertIs(steps[steps.index(stable[0]) + 1], setup, rel_path)
            # Exact strings: a reordered fallback, or an alias added back, is a
            # different string and fails here.
            if rel_path.endswith("runtime-gate.yml"):
                self.assertEqual(
                    str(setup["with"]["node-version"]).strip(),
                    "${{ steps.plan.outputs.node-file == '' && (steps.stable.outputs.version || inputs.node-version) || '' }}",
                )
                self.assertEqual(
                    " ".join(str(stable[0]["if"]).split()),
                    " ".join(str(setup["if"]).split())
                    + " && steps.plan.outputs.node-file == '' && contains(fromJSON('[\"current\",\"latest\",\"node\"]'), inputs.node-version)",
                    "the resolver runs exactly when setup-node does and takes an alias",
                )
            else:
                self.assertEqual(str(setup["with"]["node-version"]).strip(), "${{ steps.stable.outputs.version }}")
                self.assertEqual(stable[0].get("if"), setup.get("if"), "the resolver runs exactly when setup-node does")
                self.assertEqual(setup.get("if"), "steps.node.outputs.ok != 'true'")

    def test_the_guard_sees_every_shape_of_an_alias(self):
        # The guard above is only as good as this finder.
        seen = [
            {"steps": [{"uses": "actions/setup-node@v4", "with": {"node-version": "current"}}]},
            {"with": {"node-version": "Latest"}},
            {"strategy": {"matrix": {"node-version": [24, "node"]}}},
            {"inputs": {"node-version": {"type": "string", "default": "CURRENT"}}},
            [{"node-version": " latest "}],
        ]
        for doc in seen:
            self.assertTrue(floating(doc), doc)
        unseen = [
            {"with": {"node-version": "26.14.0"}},
            {"with": {"node-version": "${{ steps.stable.outputs.version }}"}},
            {"with": {"node-version": "lts/*"}},
            {"with": {"node-version": "currently"}},
            {"inputs": {"setup": {"default": "node"}}},
            {"inputs": {"node-version": {"default": ""}}},
        ]
        for doc in unseen:
            self.assertFalse(floating(doc), doc)

    def test_a_prerelease_at_the_top_is_skipped(self):
        # The shape that broke CI on 4 Dec 2026.
        code, out, _ = resolve([rel("v27.0.0-alpha.0.2.0"), rel("v26.3.1"), rel("v24.12.0")], self.script)
        self.assertEqual(code, 0)
        self.assertEqual(out, "version=26.3.1\n")

    def test_an_lts_patch_published_after_current_is_not_taken(self):
        code, out, _ = resolve([rel("v24.12.1"), rel("v26.3.1"), rel("v26.3.0")], self.script)
        self.assertEqual((code, out), (0, "version=26.3.1\n"))

    def test_the_newest_stable_is_taken_even_when_it_is_lts(self):
        # 4 Dec 2026: v27 has only alphas and v26 has become LTS. The newest
        # stable release is v26's latest, tagged LTS; an older release that is
        # not tagged LTS must not win just because of the tag.
        index = [
            rel("v27.0.0-alpha.0.2.0"),
            rel("v26.14.0", "Lithium"),
            rel("v26.12.1"),
            rel("v24.13.0", "Krypton"),
        ]
        code, out, _ = resolve(index, self.script)
        self.assertEqual((code, out), (0, "version=26.14.0\n"))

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
        # It stops at its own error, not at a later one that happens to fail too.
        self.assertNotIn("no stable release", log)

    def test_an_unreadable_index_fails_closed(self):
        code, out, _ = resolve("<html>gateway timeout</html>", self.script)
        self.assertNotEqual(code, 0)
        self.assertEqual(out, "")


if __name__ == "__main__":
    unittest.main()
