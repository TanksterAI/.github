"""What the Renovate presets promise about the Claude SDK for Rust.

    python3 -m unittest discover -s tests/presets -v
"""

import json
import os
import unittest

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")


class AnthropicCrate(unittest.TestCase):
    def test_both_presets_keep_it_out_of_every_automerge(self):
        for preset in ("default.json", "rust.json"):
            with self.subTest(preset=preset), open(os.path.join(ROOT, preset), encoding="utf-8") as f:
                rules = json.load(f)["packageRules"]
                last = rules[-1]
                self.assertEqual(last["matchPackageNames"], ["anthropic"])
                self.assertIs(last["automerge"], False)
                self.assertIsNone(last["groupName"])
                # Renovate's automerge does not reach auto-merge-gate.yml: its opt-out label does.
                self.assertEqual(last["addLabels"], ["needs-human-review"])


if __name__ == "__main__":
    unittest.main()
