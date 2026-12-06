#!/usr/bin/env python3
"""Verification checks for a pull request, from git alone: no model, no network.

Two checks, each a pure function of the diff between the base and the head:

risk-tier
    A pull request is high risk when it touches a path that decides what the
    code is allowed to do or how it is checked: authentication and
    permissions, secrets, CI and agent configuration, dependencies, database
    migrations and schemas, architecture decisions, and any existing test,
    snapshot or fixture. The tier comes from the paths alone, by rules in this
    file and in the repository's own policy file, so the agent that wrote the
    change cannot set its own scrutiny. A model, or a person, may only ever
    raise a tier (``--raise-to high``), never lower it.

test-integrity
    Tests are never weakened to make a change pass. It finds, in the lines a
    pull request adds or removes:
      - a test switched off or narrowed (skip, only, todo, xfail, ignore,
        x/f-prefixed blocks, node:test skip/only options);
      - assertions removed from an existing test file without as many added;
      - an existing test file deleted;
      - an existing snapshot, fixture or golden file changed or deleted (an
        agent can regenerate a snapshot to match broken output without
        touching any test).

Shadow mode (the default) reports and exits 0. ``--enforce`` exits 1 when
test-integrity finds anything; risk-tier never fails a run on its own, it
reports the tier for a person or a ruleset to act on.

Policy file (optional, JSON, in the repository being checked):
    {"high": ["glob", ...], "not_high": ["glob", ...]}
``high`` adds paths to the high-risk rules. ``not_high`` can only exempt a
path from the general-name rules (auth, token, secret...) where a repository
has, say, a ``docs/auth.md``: it never exempts tests, CI, agent config,
dependencies, migrations or decisions, so a repository cannot use it to
switch the core rules off.

Usage:
    verify.py risk-tier --base SHA --head SHA [--policy FILE] [--raise-to high]
    verify.py test-integrity --base SHA --head SHA [--enforce]
Writes a Markdown summary to $GITHUB_STEP_SUMMARY and `tier=` / `findings=` to
$GITHUB_OUTPUT when those are set, and annotations to stdout.

Standard library only (Python 3.9+).
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field

# --- paths ------------------------------------------------------------------

TEST_PATH = re.compile(
    r"(^|/)(tests?|__tests__|spec|specs|e2e)/"
    r"|(^|/)[^/]*\.(test|spec)\.[^/]+$"
    r"|(^|/)test_[^/]*\.py$|(^|/)[^/]*_test\.(py|go)$"
    r"|(^|/)conftest\.py$",
    re.I,
)
# Expected outputs a test compares against: changing one changes what "pass" means.
EXPECTED_OUTPUT_PATH = re.compile(
    r"(^|/)(__snapshots__|snapshots?|fixtures?|golden|goldens|testdata|expected)/"
    r"|\.snap$|\.golden$",
    re.I,
)

# Core rules: a repository's policy can add to these, never take them away.
CORE_HIGH = [
    ("CI configuration", [".github/workflows/*", ".github/actions/*", ".gitlab-ci.yml", ".circleci/*", "Jenkinsfile",
                          ".buildkite/*", "cloudbuild*.y*ml", ".pre-commit-config.yaml"]),
    ("agent configuration", ["CLAUDE.md", "*/CLAUDE.md", "AGENTS.md", "*/AGENTS.md", ".claude/*", ".cursor/*",
                             ".cursorrules", ".coderabbit.yaml", ".coderabbit.yml", ".github/copilot-instructions.md",
                             "renovate.json", ".github/renovate.json", ".github/dependabot.yml", "CODEOWNERS",
                             ".github/CODEOWNERS", "settings.yml", ".github/settings.yml"]),
    ("dependencies", ["package.json", "*/package.json", "package-lock.json", "*/package-lock.json", "pnpm-lock.yaml",
                      "*/pnpm-lock.yaml", "yarn.lock", "*/yarn.lock", "bun.lock", "bun.lockb", "pyproject.toml",
                      "*/pyproject.toml", "uv.lock", "poetry.lock", "requirements*.txt", "*/requirements*.txt",
                      "Pipfile", "Pipfile.lock", "Cargo.toml", "*/Cargo.toml", "Cargo.lock", "go.mod", "go.sum",
                      "Gemfile", "Gemfile.lock", ".nvmrc", ".node-version", ".python-version", ".tool-versions"]),
    ("deployment and infrastructure", ["Dockerfile", "*/Dockerfile", "Dockerfile.*", "*/Dockerfile.*",
                                       "docker-compose*.y*ml", "*/docker-compose*.y*ml", "compose*.y*ml",
                                       "wrangler.toml", "*/wrangler.toml", "wrangler.json", "*/wrangler.json",
                                       "wrangler.jsonc", "*/wrangler.jsonc", "*.tf", "*.tfvars", "deploy/*",
                                       "infra/*", "k8s/*", "helm/*"]),
    ("database migrations and schemas", ["*/migrations/*", "migrations/*", "*.sql", "*schema.prisma",
                                         "*/schema.*", "schema.*", "alembic/*", "*/alembic/*"]),
    ("architecture decisions", ["docs/adr/*", "*/docs/adr/*", "adr/*", "docs/decisions/*"]),
]

# Names that usually decide who may do what. Repositories may exempt false hits.
NAME_HIGH = ("authentication, permissions or secrets", re.compile(
    r"(^|[/_.-])(auth|authn|authz|oauth|oidc|saml|sso|login|session|permissions?|rbac|acl|polic(y|ies)|"
    r"guard|gates?|approvals?|crypto|signer|signing|signature|secrets?|credentials?|token|passkeys?|webauthn|"
    r"keymaster|middleware)([/_.-]|$)",
    re.I,
))


def _match(path: str, globs: list[str]) -> bool:
    # fnmatch's * crosses "/", so "dir/*" covers everything under dir.
    return any(fnmatch.fnmatchcase(path, g) or fnmatch.fnmatchcase(path.lower(), g.lower()) for g in globs)


@dataclass
class Change:
    status: str  # A, M, D, R (renames carry the old path)
    path: str
    old_path: str | None = None


@dataclass
class Report:
    check: str
    tier: str | None = None
    reasons: list[tuple[str, str]] = field(default_factory=list)  # (path, why)
    findings: list[tuple[str, str]] = field(default_factory=list)  # (path, what)


# --- git ----------------------------------------------------------------------

def git(*args: str) -> str:
    out = subprocess.run(["git", *args], check=True, capture_output=True, text=True, encoding="utf-8", errors="replace")
    return out.stdout


def changes(base: str, head: str) -> list[Change]:
    """Files changed between the merge base of base and head, and head."""
    out = git("diff", "--name-status", "-M", "--no-color", "-z", f"{base}...{head}")
    parts = out.split("\0")
    result: list[Change] = []
    i = 0
    while i < len(parts) and parts[i]:
        code = parts[i]
        if code[0] in "RC":
            result.append(Change(code[0], parts[i + 2], parts[i + 1]))
            i += 3
        else:
            result.append(Change(code[0], parts[i + 1]))
            i += 2
    return result


def hunks(base: str, head: str, path: str) -> tuple[list[str], list[str]]:
    """Lines removed and added in one file (no context)."""
    out = git("diff", "-U0", "--no-color", "-M", f"{base}...{head}", "--", path)
    removed, added = [], []
    for line in out.splitlines():
        if line.startswith(("+++", "---")):
            continue
        if line.startswith("+"):
            added.append(line[1:])
        elif line.startswith("-"):
            removed.append(line[1:])
    return removed, added


# --- risk tier -----------------------------------------------------------------

def load_policy(path: str | None) -> dict:
    if not path or not os.path.isfile(path):
        return {"high": [], "not_high": []}
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise SystemExit(f"policy file {path}: must be a JSON object")
    unknown = set(data) - {"high", "not_high"}
    if unknown:
        raise SystemExit(f"policy file {path}: unknown keys {sorted(unknown)}")
    for key in ("high", "not_high"):
        value = data.get(key, [])
        if not isinstance(value, list) or not all(isinstance(g, str) and g for g in value):
            raise SystemExit(f"policy file {path}: {key} must be a list of non-empty glob strings")
        data[key] = value
    return data


def why_high(change: Change, policy: dict) -> str | None:
    paths = [change.path] + ([change.old_path] if change.old_path else [])
    for path in paths:
        existing = change.status != "A" or path == change.old_path
        if TEST_PATH.search(path) and existing:
            return "changes an existing test" if change.status != "D" else "deletes a test"
        if EXPECTED_OUTPUT_PATH.search(path) and existing:
            return "changes an existing snapshot or fixture"
        for label, globs in CORE_HIGH:
            if _match(path, globs):
                return label
        if _match(path, policy.get("high", [])):
            return "the repository's policy"
        if NAME_HIGH[1].search(path) and not _match(path, policy.get("not_high", [])):
            return NAME_HIGH[0]
    return None


def risk_tier(chs: list[Change], policy: dict, raise_to: str | None = None) -> Report:
    rep = Report("risk-tier")
    for ch in chs:
        why = why_high(ch, policy)
        if why:
            rep.reasons.append((ch.path, why))
    tier = "high" if rep.reasons else "low"
    if raise_to == "high" and tier == "low":
        tier = "high"
        rep.reasons.append(("(whole pull request)", "raised to high by a reviewer"))
    rep.tier = tier
    return rep


# --- test integrity -------------------------------------------------------------

SWITCHED_OFF = [
    (re.compile(r"\b(it|test|describe|suite|context|bench)\.(skip|only|todo|fixme|failing)\b"), "a test switched off or narrowed"),
    (re.compile(r"(^|[^\w.])(xit|xtest|xdescribe|xcontext|fit|fdescribe|fcontext)\s*\("), "a test switched off or narrowed"),
    (re.compile(r"\b(skip|only|todo)\s*:\s*(true|['\"`])"), "a test switched off or narrowed (node:test option)"),
    (re.compile(r"\bt\.(skip|todo)\s*\("), "a test switched off at run time"),
    (re.compile(r"@(pytest\.mark\.(skip|skipif|xfail)|unittest\.(skip|skipIf|skipUnless|expectedFailure))\b"), "a test switched off or expected to fail"),
    (re.compile(r"\b(pytest\.(skip|xfail)|self\.skipTest)\s*\("), "a test switched off at run time"),
    (re.compile(r"#\[\s*ignore\b"), "a Rust test ignored"),
    (re.compile(r"\bt\.(Skip|SkipNow|Skipf)\s*\("), "a Go test skipped"),
]

ASSERTION = re.compile(
    r"\b(assert\w*|expect|should|t\.(Error|Errorf|Fatal|Fatalf|Fail)|require\.\w+|"
    r"self\.assert\w*|assert_eq!|assert_ne!|assert!|debug_assert\w*!)\s*[(!.]"
    r"|^\s*assert\s"
)


def _count_assertions(lines: list[str]) -> int:
    return sum(len(ASSERTION.findall(line)) for line in lines if not line.lstrip().startswith(("//", "#")))


def test_integrity(chs: list[Change], diff_of) -> Report:
    rep = Report("test-integrity")
    for ch in chs:
        is_test = bool(TEST_PATH.search(ch.path) or (ch.old_path and TEST_PATH.search(ch.old_path)))
        is_expected = bool(EXPECTED_OUTPUT_PATH.search(ch.path) or (ch.old_path and EXPECTED_OUTPUT_PATH.search(ch.old_path)))
        if is_expected and ch.status != "A":
            what = "deleted" if ch.status == "D" else "changed"
            rep.findings.append((ch.path, f"an existing snapshot or fixture was {what}: check it was not regenerated to match broken output"))
            continue
        if not is_test:
            continue
        if ch.status == "D":
            rep.findings.append((ch.path, "an existing test file was deleted"))
            continue
        removed, added = diff_of(ch.path)
        seen = set()
        for line in added:
            for pattern, what in SWITCHED_OFF:
                if pattern.search(line) and what not in seen:
                    seen.add(what)
                    rep.findings.append((ch.path, f"{what}: `{line.strip()[:120]}`"))
        if ch.status != "A":
            lost = _count_assertions(removed) - _count_assertions(added)
            if lost > 0:
                rep.findings.append((ch.path, f"{lost} assertion{'s' if lost != 1 else ''} removed and not replaced"))
    return rep


# --- output --------------------------------------------------------------------

def _escape(text: str) -> str:
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def emit(rep: Report, enforce: bool) -> int:
    lines: list[str] = []
    if rep.check == "risk-tier":
        lines.append(f"### Risk tier: **{rep.tier}**")
        if rep.reasons:
            lines.append("")
            lines.append("High because the pull request touches:")
            for path, why in rep.reasons:
                lines.append(f"- `{path}`: {why}")
                print(f"::notice file={_escape(path)},title=High risk::{_escape(why)}")
        else:
            lines.append("")
            lines.append("No file matched a high-risk rule.")
        lines.append("")
        lines.append("_Set from the paths alone. A reviewer may raise it, never lower it._")
    else:
        mode = "enforced" if enforce else "shadow (reported, not blocking)"
        lines.append(f"### Test integrity: {'clean' if not rep.findings else f'{len(rep.findings)} finding(s)'} ({mode})")
        level = "error" if enforce else "warning"
        for path, what in rep.findings:
            lines.append(f"- `{path}`: {what}")
            print(f"::{level} file={_escape(path)},title=Test integrity::{_escape(what)}")
    text = "\n".join(lines) + "\n"
    print(text)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as f:
            f.write(text)
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            if rep.tier:
                f.write(f"tier={rep.tier}\n")
            f.write(f"findings={len(rep.findings)}\n")
    return 1 if (enforce and rep.findings) else 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("check", choices=["risk-tier", "test-integrity"])
    ap.add_argument("--base", required=True)
    ap.add_argument("--head", required=True)
    ap.add_argument("--policy", default=".github/verification.json")
    ap.add_argument("--raise-to", choices=["high"], default=None)
    ap.add_argument("--enforce", action="store_true")
    args = ap.parse_args(argv)
    chs = changes(args.base, args.head)
    if args.check == "risk-tier":
        rep = risk_tier(chs, load_policy(args.policy), args.raise_to)
    else:
        rep = test_integrity(chs, lambda p: hunks(args.base, args.head, p))
    return emit(rep, args.enforce)


if __name__ == "__main__":
    sys.exit(main())
