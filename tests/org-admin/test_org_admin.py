"""Who may hold ORG_ADMIN_TOKEN here.

Every job that reads it declares the `org-admin` environment, whose deployment
branches are limited to main in the repository's settings. The environment's
secret is then out of reach of a run from any other branch. Nothing prints it.

Standard library only: jobs are read from the workflow text by indentation.
"""

import pathlib
import re
import unittest

WORKFLOWS = pathlib.Path(__file__).resolve().parents[2] / ".github" / "workflows"
READS = re.compile(r"secrets\s*(\.\s*ORG_ADMIN_TOKEN\b|\[\s*'ORG_ADMIN_TOKEN')", re.IGNORECASE)
# Every secret at once, which would include it without naming it.
WHOLESALE = re.compile(r"(?i)(^\s*secrets:\s*inherit\b|tojson\(\s*secrets\s*\))")
# A line that would write the token's value out: an echo or printf of the
# variable that holds it, or a shell trace.
PRINTS = re.compile(r"(\b(echo|printf)\b.*\$\{?GH_TOKEN\b|^\s*set\s+-[a-z]*x)")


def jobs(text):
    """{job id: its block} for the workflow's top-level `jobs:` map."""
    found, current, inside = {}, None, False
    for line in text.splitlines():
        if re.match(r"^\S", line) and not line.startswith("#"):
            inside = line.startswith("jobs:")
            current = None
            continue
        if not inside:
            continue
        head = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if head:
            current = head.group(1)
            found[current] = []
        elif current and not line.lstrip().startswith("#"):
            found[current].append(line)
    return {name: "\n".join(lines) for name, lines in found.items()}


def outside_jobs(text):
    """Lines that read it outside the `jobs:` map, where no environment applies."""
    found, inside = [], False
    for line in text.splitlines():
        if re.match(r"^[^\s#]", line):
            inside = line.startswith("jobs:")
        if not inside and not line.lstrip().startswith("#") and READS.search(line):
            found.append(line)
    return found


def holders():
    for path in sorted(WORKFLOWS.glob("*.y*ml")):
        for name, block in jobs(path.read_text(encoding="utf-8")).items():
            if READS.search(block):
                yield path.name, name, block


class TheDetector(unittest.TestCase):
    """The ways a workflow could reach the token without the tests seeing it."""

    def test_it_is_found_however_the_name_is_cased(self):
        # GitHub's secret names are not case-sensitive.
        for ref in ("secrets.org_admin_token", "secrets['Org_Admin_Token']", "SECRETS.ORG_ADMIN_TOKEN"):
            with self.subTest(ref):
                self.assertTrue(READS.search(ref))

    def test_a_read_outside_any_job_is_reported(self):
        text = "env:\n  GH_TOKEN: ${{ secrets.ORG_ADMIN_TOKEN }}\njobs:\n  a:\n    runs-on: x\n"
        self.assertTrue(outside_jobs(text))

    def test_passing_or_dumping_every_secret_is_reported(self):
        for line in ("    secrets: inherit", "      ALL: ${{ toJSON(secrets) }}"):
            with self.subTest(line):
                self.assertTrue(WHOLESALE.search(line))


class OrgAdminToken(unittest.TestCase):
    def test_nothing_reads_it_outside_a_job(self):
        for path in sorted(WORKFLOWS.glob("*.y*ml")):
            with self.subTest(path.name):
                self.assertEqual(outside_jobs(path.read_text(encoding="utf-8")), [])

    def test_no_workflow_hands_on_every_secret(self):
        for path in sorted(WORKFLOWS.glob("*.y*ml")):
            lines = path.read_text(encoding="utf-8").splitlines()
            with self.subTest(path.name):
                self.assertEqual([l for l in lines if not l.lstrip().startswith("#") and WHOLESALE.search(l)], [])

    def test_the_jobs_that_read_it_are_the_known_ones(self):
        self.assertEqual(
            [(file, job) for file, job, _ in holders()],
            [
                ("draft-reminder.yml", "remind"),
                ("repo-settings-reconcile.yml", "reconcile"),
                ("repo-settings-reconcile.yml", "prune"),
                ("repo-settings-reconcile.yml", "rulesets"),
                ("token-health.yml", "check"),
            ],
        )

    def test_every_job_that_reads_it_declares_the_protected_environment(self):
        for file, job, block in holders():
            with self.subTest(f"{file}:{job}"):
                self.assertRegex(block, r"(?m)^    environment: org-admin$")

    def test_no_job_that_reads_it_runs_on_a_pull_request(self):
        for file in {file for file, _, _ in holders()}:
            text = (WORKFLOWS / file).read_text(encoding="utf-8")
            with self.subTest(file):
                self.assertNotRegex(text, r"(?m)^  pull_request(_target)?:")

    def test_no_job_that_reads_it_prints_it(self):
        for file, job, block in holders():
            with self.subTest(f"{file}:{job}"):
                self.assertEqual([line for line in block.splitlines() if PRINTS.search(line)], [])


if __name__ == "__main__":
    unittest.main()
