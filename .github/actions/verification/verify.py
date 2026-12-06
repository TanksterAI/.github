#!/usr/bin/env python3
"""Verification checks for a pull request, from git alone: no model, no network.

Two checks, each a pure function of the diff between the merge base of the
base and the head, and the head:

risk-tier
    A pull request is high risk when it touches a path that decides what the
    code is allowed to do or how it is checked: authentication, permissions
    and secrets; CI, agent and test-runner configuration; dependencies;
    deployment and infrastructure; database migrations and schemas;
    architecture decisions; the verification policy itself; and any existing
    test, snapshot or fixture, or any conftest. The tier comes from the paths
    alone, by the rules in this file and the repository's policy read from the
    BASE commit, so neither the author of a change nor the change itself can
    set its scrutiny. A reviewer may only ever raise a tier
    (``--raise-to high``), never lower it.

test-integrity
    Tests are never weakened to make a change pass. It finds, in what a pull
    request adds or removes:
      - a test switched off or narrowed (skip, only, todo, xfail, ignore,
        skipIf/runIf, x/f-prefixed blocks, pytestmark, SkipTest, @Disabled...);
      - test definitions or assertions removed without as many added;
      - assertions that cannot fail added (assert True, expect(true)...);
      - an early return, or a block comment opened, in an existing test file;
      - an existing test file deleted, or moved where it is no longer a test;
      - an existing snapshot, fixture or golden file changed or deleted (an
        agent can regenerate a snapshot to match broken output without
        touching any test).

Shadow mode (the default) reports and exits 0. ``--enforce`` exits 1 when
test-integrity finds anything; risk-tier never fails a run on its own, it
reports the tier for a person or a ruleset to act on. A git error (a shallow
clone, a missing commit) exits 2 with git's own message.

Policy file (optional, JSON, read from the base commit):
    {"high": ["glob", ...], "not_high": ["glob", ...]}
``high`` adds paths to the high-risk rules. ``not_high`` can only exempt a
path from the general name rules (auth, token, policy...) where a repository
has, say, a ``docs/auth.md``: it never exempts the core rules. A glob without
"/" matches the file name anywhere; one with "/" matches the whole path.

Usage:
    verify.py risk-tier --base SHA --head SHA [--raise-to high]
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

POLICY_PATH = ".github/verification.json"

# --- paths ------------------------------------------------------------------

DOC_EXT = re.compile(r"\.(md|mdx|rst|txt|adoc)$", re.IGNORECASE)
TEST_PATH = re.compile(
    r"(^|/)(tests?|__tests__|spec|specs|e2e|cypress|test[-_]?utils?|test[-_]?helpers?|testing)/"
    r"|(^|/)[^/]*\.(test|spec|e2e-spec|cy)\.[^/]+$"
    r"|(^|/)test_[^/]*\.py$|(^|/)[^/]*_test\.(py|go)$|(^|/)tests\.py$"
    r"|(^|/)conftest\.py$",
    re.IGNORECASE,
)
# Expected outputs a test compares against: changing one changes what "pass" means.
EXPECTED_OUTPUT_PATH = re.compile(
    r"(^|/)(__snapshots__|snapshots?|fixtures?|golden|goldens|testdata|expected)/"
    r"|\.snap$|\.golden$",
    re.IGNORECASE,
)
CONFTEST = re.compile(r"(^|/)conftest\.py$")


def is_test(path: str) -> bool:
    return bool(TEST_PATH.search(path)) and not DOC_EXT.search(path)


def is_expected(path: str) -> bool:
    return bool(EXPECTED_OUTPUT_PATH.search(path))


# Core rules: a repository's policy can add to these, never take them away.
CORE_HIGH = [
    ("the verification policy", [POLICY_PATH]),
    ("repository attributes", [".gitattributes", ".gitmodules"]),
    ("CI configuration", [".github/workflows/*", ".github/actions/*", ".github/rulesets/*", "action.yml", "action.yaml",
                          ".gitlab-ci.yml", ".circleci/*", "Jenkinsfile", ".buildkite/*", "cloudbuild*.y*ml",
                          ".pre-commit-config.yaml", ".husky/*", "lefthook.y*ml", "Makefile", "Taskfile.y*ml",
                          "justfile"]),
    ("agent configuration", ["CLAUDE.md", "AGENTS.md", "GEMINI.md", ".gemini/*", ".github/instructions/*",
                             ".claude/*", "*/.claude/*", ".cursor/*", ".cursorrules",
                             ".mcp.json", "mcp.json", ".coderabbit.y*ml", ".github/copilot-instructions.md",
                             "renovate.json", "renovate.json5", ".renovaterc*", ".github/dependabot.yml",
                             "CODEOWNERS", "settings.yml"]),
    ("test-runner configuration", ["vitest.config.*", "vitest.workspace.*", "vite.config.*", "jest.config.*",
                                   "jest.setup.*", "playwright.config.*", "cypress.config.*", ".mocharc*",
                                   "karma.conf.*", "pytest.ini", "tox.ini", "setup.cfg", "noxfile.py",
                                   ".nycrc*", "codecov.y*ml", ".coveragerc", "phpunit.xml*", ".config/nextest.toml",
                                   "nextest.toml"]),
    ("dependencies", ["package.json", "package-lock.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock",
                      "bun.lock", "bun.lockb", ".npmrc", ".yarnrc*", "pyproject.toml", "uv.lock", "poetry.lock",
                      "requirements*.txt", "Pipfile", "Pipfile.lock", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum",
                      "Gemfile", "Gemfile.lock", "composer.json", "composer.lock", ".nvmrc", ".node-version",
                      ".python-version", ".tool-versions", "rust-toolchain*", "pom.xml", "build.gradle", "build.gradle.kts",
                      "settings.gradle", "settings.gradle.kts", "gradle.properties", "libs.versions.toml",
                      "gradle-wrapper.properties"]),
    ("deployment and infrastructure", ["Dockerfile", "Dockerfile.*", "*.dockerfile", "docker-compose*.y*ml",
                                       "compose*.y*ml", "wrangler.toml", "wrangler.json", "wrangler.jsonc", "*.tf",
                                       "*.tfvars", "deploy/*", "*/deploy/*", "infra/*", "k8s/*", "helm/*",
                                       "fly.toml", "vercel.json", "netlify.toml", "Procfile"]),
    ("secrets", [".env", ".env.*", "*.env", ".dev.vars*", "*.pem", "*.p12", "*.pfx", "*secrets*", "secret.*",
                 "*[._-]secret.*", "*credentials*", "credential.*", "id_rsa*", "id_ed25519*"]),
    ("database migrations and schemas", ["migrations/*", "*/migrations/*", "*.sql", "*.prisma", "schema.*",
                                         "*/schema.*", "alembic/*", "*/alembic/*"]),
    ("architecture decisions", ["docs/adr/*", "*/docs/adr/*", "adr/*", "docs/decisions/*"]),
]

# Names that usually decide who may do what. A stem counts at the start of a
# word: after a separator or at a camelCase step (AuthService.ts, useAuth.ts,
# authentication.py, oauth2.ts, password.ts), never inside one (designer,
# assignIn, avoidCollision, useAuthor). Where a stem must end a word, an
# uppercase letter ends it too (apiKeyStore.ts, mfaStore.ts), so those
# lookaheads are case-sensitive. Common words need a separator on both
# sides. Repositories may exempt false hits, and *.key files (often locale
# files) are judged here, where they can be exempted, not as a core rule.
NAME_LABEL = "authentication, permissions or secrets"
WORD_START = r"(?:^|(?<=[/_.\-])|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]))"
NAME_STRONG = re.compile(
    WORD_START + r"(?i:auth(?!or(?:s|ship)?(?-i:(?![a-z])))|reauth|passw(?:or)?d|jwt|oauth|oidc|saml|credential|secret(?!ar)|permission|rbac|"
    r"webauthn|passkey|keymaster|crypto|signer|login|logout|signin|signup|csrf|"
    r"api[_-]?keys?(?-i:(?![a-z]))|access[_-]?control|mfa(?-i:(?![a-z]))|totp(?-i:(?![a-z]))|two[_-]?factor|2fa(?-i:(?![a-z])))"
)
NAME_WORD = re.compile(
    r"(?:^|[/_.-])(?:acl|sso|cors|otp|roles?|tokens?|polic(?:y|ies)|guards?|gates?|approvals?|signing|signatures?|"
    r"middleware|sandbox)(?:[/_.-]|$)",
    re.IGNORECASE,
)
NAME_GLOBS = ["*.key"]


def _glob_hit(path: str, globs: list[str]) -> bool:
    name = path.rsplit("/", 1)[-1]
    for g in globs:
        target = path if "/" in g else name
        if fnmatch.fnmatchcase(target, g) or fnmatch.fnmatchcase(target.lower(), g.lower()):
            return True
    return False


@dataclass
class Change:
    status: str  # A, M, D, T, R, C (renames and copies carry the old path)
    path: str
    old_path: str | None = None


@dataclass
class Report:
    check: str
    tier: str | None = None
    reasons: list[tuple[str, str]] = field(default_factory=list)  # (path, why)
    findings: list[tuple[str, str]] = field(default_factory=list)  # (path, what)
    notes: list[tuple[str, str]] = field(default_factory=list)  # reported, never failing


# --- git ----------------------------------------------------------------------

class GitError(Exception):
    pass


def git(*args: str, ok_missing: bool = False) -> str | None:
    # Literal pathspecs: a file named "test/[ab].test.js" is that file, not a pattern.
    p = subprocess.run(["git", "--literal-pathspecs", *args], capture_output=True, text=True, check=False,
                       encoding="utf-8", errors="replace")
    if p.returncode != 0:
        if ok_missing:
            return None
        raise GitError(f"git {' '.join(args[:3])} failed: {(p.stderr or p.stdout).strip() or p.returncode}")
    return p.stdout


# Every byte as text, whatever the pull request's .gitattributes says: a
# "*.test.js -diff" or textconv line would otherwise hide every test change.
DIFF_FLAGS = ("--no-color", "--text", "--no-textconv", "--no-ext-diff")


def merge_base(base: str, head: str) -> str:
    return git("merge-base", base, head).strip()


def content_at(rev: str, path: str) -> str | None:
    """A file's bytes at a commit (no filters, no textconv), or None if absent."""
    out = git("cat-file", "blob", f"{rev}:{path}", ok_missing=True)
    return out


def changes(base: str, head: str) -> list[Change]:
    """Files changed between the merge base of base and head, and head."""
    out = git("diff", *DIFF_FLAGS, "--name-status", "-M", "-z", f"{base}...{head}")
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


def hunks(base: str, head: str, change: Change) -> tuple[list[str], list[str]]:
    """Lines removed and added in one file; a rename is compared with its old path."""
    paths = [change.old_path, change.path] if change.old_path else [change.path]
    out = git("diff", *DIFF_FLAGS, "-U0", "-M", f"{base}...{head}", "--", *paths)
    removed, added = [], []
    in_hunk = False
    for line in out.splitlines():
        if line.startswith("diff --git "):
            in_hunk = False
        elif line.startswith("@@"):
            in_hunk = True
        elif in_hunk and line.startswith("+"):
            added.append(line[1:])
        elif in_hunk and line.startswith("-"):
            removed.append(line[1:])
    return removed, added


def policy_at(base: str) -> str | None:
    """The policy file as the base commit has it: never the pull request's copy."""
    return content_at(base, POLICY_PATH)


# --- risk tier -----------------------------------------------------------------

def load_policy(text: str | None, where: str) -> dict:
    if text is None:
        return {"high": [], "not_high": []}
    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        raise SystemExit(f"policy file {where}: not JSON ({e})")
    if not isinstance(data, dict):
        raise SystemExit(f"policy file {where}: must be a JSON object")
    unknown = set(data) - {"high", "not_high"}
    if unknown:
        raise SystemExit(f"policy file {where}: unknown keys {sorted(unknown)}")
    for key in ("high", "not_high"):
        value = data.get(key, [])
        if not isinstance(value, list) or not all(isinstance(g, str) and g for g in value):
            raise SystemExit(f"policy file {where}: {key} must be a list of non-empty glob strings")
        data[key] = value
    return data


def why_high(change: Change, policy: dict) -> str | None:
    paths = [change.path] + ([change.old_path] if change.old_path else [])
    for path in paths:
        # A path this change creates is new; anything else (the old side of a
        # rename, a modified or deleted file) existed before.
        new = change.status == "A" or (change.status in "RC" and path == change.path)
        if CONFTEST.search(path):
            return "adds or changes a conftest, which can change how every test runs"
        if is_test(path) and not new:
            return "deletes a test" if change.status == "D" else "changes an existing test"
        if is_expected(path) and not new:
            return "changes an existing snapshot or fixture"
        for label, globs in CORE_HIGH:
            if _glob_hit(path, globs):
                return label
        if _glob_hit(path, policy.get("high", [])):
            return "the repository's policy"
        named = NAME_STRONG.search(path) or NAME_WORD.search(path) or _glob_hit(path, NAME_GLOBS)
        if named and not _glob_hit(path, policy.get("not_high", [])):
            return NAME_LABEL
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

# How a test is switched off or narrowed, on a line the pull request adds.
# Each is anchored to a test (a test function as the receiver, a test name as
# the first argument, a test call's options) so that ordinary code that skips
# rows or lists todos (iter.skip(1), { skip: 10 }, todo: "buy milk") is quiet.
TEST_FN = r"\b(?:it|test|describe|suite|context|bench|specify)"
SWITCHED_OFF = [
    (re.compile(TEST_FN + r"(?:\.\w+)*\.(?:skip|only|todo|fixme|failing|skipIf|runIf)\b"), "a test switched off or narrowed"),
    (re.compile(r"\.(?:skip|only|todo|fixme|failing)\s*\(\s*[\"'`]"), "a test switched off or narrowed"),
    (re.compile(r"(?:^|[^\w.$])(?:xit|xtest|xdescribe|xcontext|xsuite|xspecify|fit|fdescribe|fcontext|ftest)\s*[(.]"), "a test switched off or narrowed"),
    (re.compile(TEST_FN + r"(?:\.\w+)*\s*\(\s*(?:([\"'`])(?:\\.|(?!\1)[^\\])*\1|[\w$.\[\]]+)\s*,\s*\{(?:[^{}]|\{[^{}]*\})*?\b(?:skip|only|todo)\s*:(?!\s*(?:false|0|undefined|null)\b)"), "a test switched off or narrowed (test option)"),
    (re.compile(r"\bt\.(?:skip|todo)\s*\("), "a test switched off at run time"),
    (re.compile(r"\bmark\.(?:skip|skipif|xfail)\b|\bunittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b"), "a test switched off or expected to fail"),
    (re.compile(r"^\s*@(?:skip|skipIf|skipUnless|expectedFailure|xfail)\b"), "a test switched off or expected to fail"),
    (re.compile(r"^\s*pytestmark\s*="), "a whole module's tests marked (pytestmark)"),
    (re.compile(r"^\s*__test__\s*=\s*False\b"), "a whole module or class excluded from collection (__test__ = False)"),
    (re.compile(r"\b(?:pytest\.(?:skip|xfail|importorskip)|self\.skipTest)\s*\(|\braise\s+(?:unittest\.)?SkipTest\b"), "a test switched off at run time"),
    (re.compile(r"#\[\s*(?:ignore\b|cfg_attr\s*\(.*\bignore\b)"), "a Rust test ignored"),
    (re.compile(r"\bt\.(?:Skip|SkipNow|Skipf)\s*\("), "a Go test skipped"),
    (re.compile(r"@(?:Disabled|Ignore)\b"), "a JVM test disabled"),
]
CANNOT_FAIL = re.compile(
    r"\bassert\s+(?:True|1)\s*(?:$|[#,;])|\bassert(?:\.ok)?\s*\(\s*(?:true|1)\s*\)"
    r"|expect\s*\(\s*(?:true|1)\s*\)\s*\.\s*(?:toBe|toEqual|toBeTruthy)"
    r"|\bassertTrue\s*\(\s*(?:True|true)\s*\)|\bassert!\s*\(\s*true\s*\)"
)
EARLY_RETURN = re.compile(r"^\s*return\s*;?\s*$")
# What makes a test run: counted in the whole file at the merge base and at the
# head, so deleting a #[test], renaming class TestX to X or dropping its
# TestCase base is a test lost, whatever else the change adds.
TEST_DEFS = [
    re.compile(r"^\s*(?:async\s+)?def\s+test\w*\s*\("),
    re.compile(r"^\s*class\s+Test\w*"),
    re.compile(r"^\s*class\s+\w+\s*\([^)]*\bTestCase\b"),
    re.compile(TEST_FN + r"(?:\.\w+)*\s*\(\s*[\"'`]"),
    re.compile(r"^\s*func\s+(?:Test|Benchmark|Fuzz)\w*\s*\("),
    re.compile(r"#\[\s*(?:\w+::)*test\b"),
    re.compile(r"@(?:Test|ParameterizedTest)\b"),
    re.compile(r"\[\s*(?:Fact|Theory|Test|TestMethod|TestCase)\b"),
]
ASSERTION = re.compile(
    r"\b(?:assert\w*|expect|t\.(?:Error|Errorf|Fatal|Fatalf|Fail)|require\.\w+|"
    r"self\.assert\w*|assert_eq!|assert_ne!|assert!|debug_assert\w*!)\s*[(!.]"
    r"|\.should\b|(?:^|;)\s*assert\s|\bAssert\.\w+\s*(?:<[^<>()]*>)?\s*\("
)

C_LIKE = re.compile(r"\.(?:[cm]?[jt]sx?|go|rs|java|kts?|cs|swift|c|cc|cpp|h|hpp|php|scala|dart|groovy)$", re.IGNORECASE)
HASH = re.compile(r"\.(?:py|pyi|rb|sh|bash|pl|r|ex|exs)$", re.IGNORECASE)
RUST_CHAR = re.compile(r"'(?:\\.|\\u\{[0-9a-fA-F]+\}|[^\\'\n])'")
RUST_RAW = re.compile(r'[bc]?r(#*)"')
JS_FILE = re.compile(r"\.[cm]?[jt]sx?$", re.IGNORECASE)
# Where a "/" starts a regular expression rather than a division: after one of
# these, or at the start of a line, or after these keywords.
JS_REGEX_AFTER = set("(,=:[!&|?{};+-*%<>~^")
JS_REGEX_KEYWORDS = ("return", "typeof", "case", "do", "else", "in", "of", "void", "yield", "await")


def js_template_end(text: str, i: int) -> tuple[int, bool]:
    """The end of a JS/TS template literal starting at i (a backtick), and
    whether it closes: ${...} may hold strings and templates of its own."""
    n, j = len(text), i + 1
    while j < n:
        c = text[j]
        if c == "\\":
            j += 2
            continue
        if c == "`":
            return j + 1, True
        if text.startswith("${", j):
            k, depth = j + 2, 1
            while k < n and depth:
                c = text[k]
                if c == "`":
                    k, ok = js_template_end(text, k)
                    if not ok:
                        return n, False
                    continue
                if text.startswith("//", k):  # a comment: its braces do not count
                    e = text.find("\n", k)
                    k = n if e < 0 else e
                    continue
                if text.startswith("/*", k):
                    e = text.find("*/", k + 2)
                    if e < 0:
                        return n, False
                    k = e + 2
                    continue
                if c in "\"'":
                    q, k = c, k + 1
                    while k < n and text[k] not in (q, "\n"):
                        k += 2 if text[k] == "\\" else 1
                elif c == "{":
                    depth += 1
                elif c == "}":
                    depth -= 1
                k += 1
            if depth:
                return n, False
            j = k
            continue
        j += 1
    return n, False


def scan(path: str, text: str, keep_strings: bool = False) -> tuple[list[str], bool]:
    """The file's lines as code alone, and whether the scan ended cleanly.

    Comments are removed and string, character and regular-expression
    contents blanked, in one pass that knows each language's literals:
    JS/TS regular expressions and template literals, Go raw strings (no
    escapes), Rust strings (which span lines) and raw strings (r#"..."#),
    Python triple quotes. Quotes and every line break are kept, so test names
    stay recognisable (test('', ...)) and lines keep their places. "Clean" is
    false when the file ends inside an unclosed literal or comment: the scan
    misread something, and the caller does not trust its counts. With
    keep_strings, only comments are removed: literals stay as written (Rust
    cfg values such as target_os = "linux" must be compared)."""
    c_like = bool(C_LIKE.search(path))
    hashed = bool(HASH.search(path))
    if not (c_like or hashed):
        return text.splitlines(), True
    low = path.lower()
    rust, go, js = low.endswith(".rs"), low.endswith(".go"), bool(JS_FILE.search(path))
    python = low.endswith((".py", ".pyi"))
    csharp = low.endswith(".cs")
    out: list[str] = []
    clean = True
    i, n = 0, len(text)

    def blank(start: int, end: int, open_q: str, close_q: str) -> None:
        if keep_strings:
            out.append(text[start:end])
        else:
            out.append(open_q + "\n" * text.count("\n", start, end) + close_q)

    def prev_significant() -> str:
        """The code just before here, up to its last line break, without
        trailing blanks; a line break if there is none on this line."""
        tail = "".join(out[-64:])
        line = tail.rsplit("\n", 1)
        if len(line) == 1 and len(out) > 64:
            line = ["", tail]
        recent = line[-1].rstrip(" \t")
        return recent if recent else "\n"

    while i < n:
        ch = text[i]
        two = text[i:i + 2]
        if c_like and two == "//":
            j = text.find("\n", i)
            i = n if j < 0 else j
            continue
        if c_like and two == "/*":
            j = text.find("*/", i + 2)
            if j < 0:
                clean = False
            end = n if j < 0 else j + 2
            out.append("\n" * text.count("\n", i, end))
            i = end
            continue
        if js and ch == "/":
            before = prev_significant()
            last = before[-1]
            word = re.search(r"([A-Za-z_$][\w$]*)$", before)
            if last == "\n" or last in JS_REGEX_AFTER or (word and word.group(1) in JS_REGEX_KEYWORDS):
                j, in_class = i + 1, False
                while j < n and text[j] != "\n":
                    c = text[j]
                    if c == "\\":
                        j += 2
                        continue
                    if c == "[":
                        in_class = True
                    elif c == "]":
                        in_class = False
                    elif c == "/" and not in_class:
                        break
                    j += 1
                if j < n and text[j] == "/":
                    out.append("//")
                    i = j + 1
                    while i < n and text[i].isalpha():  # flags
                        i += 1
                    continue
            out.append(ch)
            i += 1
            continue
        if hashed and ch == "#":
            j = text.find("\n", i)
            i = n if j < 0 else j
            continue
        if python and text[i:i + 3] in ('"""', "'''"):
            q = text[i:i + 3]
            j = text.find(q, i + 3)
            if j < 0:
                clean = False
            end = n if j < 0 else j + 3
            blank(i, end, q, q)
            i = end
            continue
        if rust:
            m = RUST_RAW.match(text, i)
            if m:
                closing = '"' + m.group(1)
                j = text.find(closing, m.end())
                if j < 0:
                    clean = False
                end = n if j < 0 else j + len(closing)
                blank(i, end, '"', '"')
                i = end
                continue
            if ch == "'":
                m = RUST_CHAR.match(text, i)
                if m:
                    out.append(m.group(0) if keep_strings else "''")
                    i = m.end()
                else:  # a lifetime
                    out.append(ch)
                    i += 1
                continue
        if ch == "`" and go:
            j = text.find("`", i + 1)  # raw string: no escapes
            if j < 0:
                clean = False
            end = n if j < 0 else j + 1
            blank(i, end, "`", "`")
            i = end
            continue
        if ch == "`" and js:
            end, closed = js_template_end(text, i)
            if not closed:
                clean = False
            blank(i, end, "`", "`" if closed else "")
            i = end
            continue
        if csharp and ch in "@$":
            m = re.compile(r'(?:@\$?|\$@)"').match(text, i)
            if m:  # a verbatim string: spans lines, "" is a quote
                j = m.end()
                while j < n and not (text[j] == '"' and text[j + 1:j + 2] != '"'):
                    j += 2 if text[j] == '"' else 1
                if j >= n:
                    clean = False
                end = min(n, j + 1)
                blank(i, end, '"', '"')
                i = end
                continue
        if ch in "\"'`":
            spans = ch == "`" or (rust and ch == '"')
            j = i + 1
            while j < n and text[j] != ch:
                if text[j] == "\\":
                    j += 1
                elif text[j] == "\n" and not spans:
                    break  # an unclosed quote ends with its line
                j += 1
            closed = j < n and text[j] == ch
            if not closed and spans:
                clean = False
            end = j + 1 if closed else j
            blank(i, end, ch, ch if closed else "")
            i = end
            continue
        out.append(ch)
        i += 1
    return "".join(out).splitlines(), clean


def code_only(path: str, text: str) -> list[str]:
    """The file's lines as code alone (see scan)."""
    return scan(path, text)[0]


def tally(lines: list[str]) -> tuple[int, int]:
    asserts = sum(len(ASSERTION.findall(line)) for line in lines)
    defs = sum(len(p.findall(line)) for line in lines for p in TEST_DEFS)
    return asserts, defs


RUST_INLINE_TESTS = re.compile(r"#\[\s*cfg\s*\(\s*test\s*\)\s*\]")

# File names a test runner collects by default. A rename from one of these to
# a name it does not collect switches the tests off without touching a line.
GO_PLATFORMS = ("aix|android|darwin|dragonfly|freebsd|hurd|illumos|ios|js|nacl|netbsd|openbsd|plan9|solaris|"
                "wasip1|windows|zos|386|arm|arm64|armbe|arm64be|loong64|mips|mipsle|mips64|mips64le|ppc|ppc64|"
                "ppc64le|riscv|riscv64|s390|s390x|sparc|sparc64|wasm")
COLLECTED = [
    re.compile(r"\.(?:test|spec|e2e-spec|cy)\.[cm]?[jt]sx?$"),
    re.compile(r"(?:^|/)__tests__/(?:[^/]+/)*[^/]+\.[cm]?[jt]sx?$"),  # Jest's default
    re.compile(r"(?:^|/)test_[^/]*\.py$|_test\.py$|(?:^|/)tests\.py$"),
    re.compile(r"_test\.go$"),
    re.compile(r"(?:^|/)tests/[^/]+\.rs$"),
    re.compile(r"(?:Test|Tests|IT)\.(?:java|kt)$"),
]
GO_PLATFORM_ONLY = re.compile(r"_(?:" + GO_PLATFORMS + r")(?:_(?:" + GO_PLATFORMS + r"))?_test\.go$")


def go_platforms(path: str) -> tuple[str, ...]:
    """The GOOS/GOARCH a Go test file's name restricts it to (empty: none)."""
    m = GO_PLATFORM_ONLY.search(path)
    return tuple(m.group(0)[1:-len("_test.go")].split("_")) if m else ()


def collected(path: str) -> bool:
    if GO_PLATFORM_ONLY.search(path):
        return False
    return any(p.search(path) for p in COLLECTED)


# A condition on a test, added where none was: a Go build constraint, or a
# Rust #[cfg(...)] other than cfg(test) on a test or a tests module (or a
# cfg that still names test but narrows it, like cfg(all(test, any()))).
GO_CONSTRAINT = re.compile(r"^\s*//\s*(?:go:build|\+build)\b", re.MULTILINE)
RUST_ITEM = re.compile(r"((?:#\[[^\]]*\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|mod)\s+(\w+)")
RUST_INNER_CFG = re.compile(r"#!\[\s*cfg\s*\(")
RUST_CFG = re.compile(r"#\[\s*cfg\s*\(((?:[^\[\]]|\[[^\]]*\])*)\)\s*\]")


RUST_TEST_ATTR = re.compile(r"#\[\s*(?:\w+::)*test\b")


def _rust_mod_body(text: str, start: int) -> str:
    """The body of an inline module whose name ends at start ("" for mod x;).
    Expects text with comments removed; braces in strings and chars are
    skipped."""
    k = start
    while k < len(text) and text[k].isspace():
        k += 1
    if k >= len(text) or text[k] != "{":
        return ""
    depth, j = 0, k
    while j < len(text):
        c = text[j]
        if c == '"':  # a string (comments are already gone): skip it whole
            j += 1
            while j < len(text) and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
        elif c == "'":
            m = RUST_CHAR.match(text, j)
            if m:
                j = m.end()
                continue
        elif c in "{}":
            depth += 1 if c == "{" else -1
            if depth == 0:
                return text[k:j + 1]
        j += 1
    return text[k:]


def _keeps_test(cond: str) -> bool:
    """Whether a cfg predicate still compiles the item whenever tests are
    built: test itself, or any(...) with test as one of its alternatives
    (cfg(any(test, feature = "test-utils")) widens, it does not narrow)."""
    if cond == "test":
        return True
    if not (cond.startswith("any(") and cond.endswith(")")):
        return False
    depth, arg, args = 0, "", []
    for c in cond[4:-1]:
        if c == "," and depth == 0:
            args.append(arg)
            arg = ""
            continue
        depth += {"(": 1, ")": -1}.get(c, 0)
        arg += c
    args.append(arg)
    return "test" in args


def rust_test_conditions(text: str) -> dict[str, set[str]]:
    """Each test function and each module that holds tests, by kind and path
    within the file (fn tests::checks),
    and the cfg conditions on it other than plain cfg(test). A module holds
    tests when its name has test or tests as a word (tests, unit_tests, not
    attestation), a cfg on it mentions test, or a test function is
    in its body; production modules (mod unix, mod serde_impl;) are not
    tracked, so a feature or platform cfg on them is not a finding. Pass the
    text with comments removed and literals kept (rust_code), so a comment or
    a doc comment between attributes changes nothing and a changed cfg value
    (target_os = "linux" to "windows") is seen."""
    # Inline modules' spans, so two tests of the same name in different
    # modules (one::checks, two::checks) keep their own conditions.
    spans = []
    for m in RUST_ITEM.finditer(text):
        if m.group(2) == "mod":
            body = _rust_mod_body(text, m.end())
            if body:
                start = text.find("{", m.end())
                spans.append((start, start + len(body), m.group(3)))
    out: dict[str, set[str]] = {}
    for m in RUST_ITEM.finditer(text):
        attrs, kind, name = m.group(1), m.group(2), m.group(3)
        name = "::".join([n for a, b, n in spans if a < m.start() < b] + [name])
        if kind == "fn" and not RUST_TEST_ATTR.search(attrs):
            continue
        if kind == "mod" and not (re.search(r"(?:^|_)tests?(?:_|$)", name.lower())
                                  or any(re.search(r"\btest\b", c) for c in RUST_CFG.findall(attrs))
                                  or RUST_TEST_ATTR.search(_rust_mod_body(text, m.end()))):
            continue
        conds = {c for c in (re.sub(r"\s+", "", c) for c in RUST_CFG.findall(attrs)) if not _keeps_test(c)}
        out[f"{kind} {name}"] = conds
    return out




def runs_tests(path: str, text: str) -> bool:
    """Whether a test file that lands moved tests is one its runner runs: a
    collected name, a Rust file with a #[cfg(test)] module, or a JVM test
    source with @Test."""
    if collected(path):
        return True
    if path.endswith(".rs") and RUST_INLINE_TESTS.search(text):
        return True
    return is_test(path) and path.endswith((".java", ".kt")) and "@Test" in text


def _depth(code: str) -> int:
    return sum(code.count(c) for c in "([{") - sum(code.count(c) for c in ")]}")


LITERAL = re.compile(r'"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\'|`(?:\\.|[^`\\])*`')


def _statement_key(text: str) -> str:
    """A statement's text with whitespace, and any comma before a closing
    bracket or at the end, removed outside its string literals: a formatter
    re-wrapping the same assertion at a new indentation gives the same key,
    while 'a b' and 'ab' stay different."""
    literals: list[str] = []

    def hold(m: re.Match) -> str:
        literals.append(m.group(0))
        return f"\0{len(literals) - 1}\0"

    key = re.sub(r"\s+", "", LITERAL.sub(hold, text))
    key = re.sub(r",(?=[)\]}])", "", key).rstrip(";,")
    return re.sub(r"\0(\d+)\0", lambda m: literals[int(m.group(1))], key)


RUST_TEST_MODULE = re.compile(r"#\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{")
ATTRIBUTE_ONLY = re.compile(r"^\s*(?:#\[.*\]|@[\w.]+(?:\(.*\))?|\[\w+(?:\(.*\))?\])\s*$")


def rust_test_fn_lines(text: str) -> set[int]:
    """The lines (0-based) of the test functions inside #[cfg(test)]
    modules of a Rust source file, from their attributes to the end of their
    bodies, from code_only text: only these run as tests, not the helpers
    beside them."""
    lines: set[int] = set()
    for mod in RUST_TEST_MODULE.finditer(text):
        start = mod.end() - 1
        body = _rust_mod_body(text, start)
        for m in RUST_ITEM.finditer(body):
            if m.group(2) != "fn" or not RUST_TEST_ATTR.search(m.group(1)):
                continue
            brace = body.find("{", m.end())
            if brace < 0:
                continue
            fn_body = _rust_mod_body(body, brace)
            first = text.count("\n", 0, start + m.start())
            lines.update(range(first, first + text.count("\n", start + m.start(), start + brace) + fn_body.count("\n") + 1))
    return lines


def live_statements(path: str, text: str, only: set[int] | None = None) -> list[tuple[str, int, int]]:
    """The file's live assertions and test definitions, each as (key,
    assertions, tests), from the lines in only when it is given. The key is
    the raw text of the whole statement (see _statement_key):
    - an assertion whose brackets stay open on its first line is joined with
      the lines that close them, because formatters wrap long assertions and
      their first lines (expect(, self.assertEqual(, assert x == {) are the
      same everywhere;
    - a line chained onto it (.toBe(false) on the next line), or a Python
      line ending in a backslash, is joined too;
    - a test attribute on a line of its own (#[test], @Test, [Fact]) is
      joined with the declaration it marks, so two tests are told apart by
      their names.
    Assertions and tests are counted over every joined line. The scan only
    decides what is live, so statements that differ only inside their
    strings stay different."""
    raw = text.splitlines()
    code = code_only(path, text)
    out: list[tuple[str, int, int]] = []
    i = 0
    while i < len(code):
        a, d = tally([code[i]])
        if not (a or d) or (only is not None and i not in only):
            i += 1
            continue
        j = i
        if d:
            # An attribute alone on its line: take the declaration it marks.
            # Blank lines and comments (empty once scanned) may sit between.
            # No line limit: the loop only passes attribute and blank lines.
            while (ATTRIBUTE_ONLY.match(code[j]) or not code[j].strip()) and j + 1 < len(code):
                j += 1
        else:
            depth = _depth(code[i])
            while j + 1 < len(code) and j - i < 50:
                nxt = code[j + 1].lstrip()
                if depth > 0 or code[j].rstrip().endswith("\\") or nxt.startswith((".", "?.")):
                    j += 1
                    depth += _depth(code[j])
                else:
                    break
        a, d = tally(code[i:j + 1])
        out.append((_statement_key(" ".join(raw[i:j + 1])), a, d))
        i = j + 1
    return out


def live_test_lines(path: str, text: str, only: set[int] | None = None) -> dict[str, int]:
    """How often each live statement (see live_statements) occurs, by key."""
    out: dict[str, int] = {}
    for key, _, _ in live_statements(path, text, only):
        out[key] = out.get(key, 0) + 1
    return out


def removed_statements(old_path: str, before: str, path: str, after: str) -> list[tuple[str, int, int]]:
    """The live statements at the base that the head has fewer of, each copy
    once, with its counts."""
    left = live_test_lines(path, after)
    out: list[tuple[str, int, int]] = []
    for key, a, d in live_statements(old_path, before):
        if left.get(key):
            left[key] -= 1
        else:
            out.append((key, a, d))
    return out


def rust_code(path: str, text: str) -> str:
    """Rust text with comments removed and literals kept."""
    return "\n".join(scan(path, text, keep_strings=True)[0])


def rust_condition_findings(old_path: str, before: str, path: str, after: str, added: list[str],
                            moved_here: set[str]) -> list[tuple[str, str]]:
    """New conditions on Rust tests, test modules or whole test files that
    already existed, as (what, evidence). A new conditional test counts as a
    rename only when a test it could replace is gone from this file and did
    not land, unchanged in name, in another changed file (moved_here)."""
    out: list[tuple[str, str]] = []
    code0, code1 = rust_code(old_path, before), rust_code(path, after)
    was, now = rust_test_conditions(code0), rust_test_conditions(code1)
    gone_tests = {k for k in was if k.startswith("fn ") and "fn " + k.rsplit("::", 1)[-1] not in moved_here} - set(now)
    for item, conds in now.items():
        if item in was and conds - was[item]:
            out.append(("a Rust test compiled only under a condition", f"{item}: #[cfg({', '.join(sorted(conds - was[item]))})]"))
        if item not in was and conds and item.startswith("fn ") and gone_tests:
            out.append(("a Rust test renamed and compiled only under a condition", f"{item}: #[cfg({', '.join(sorted(conds))})]"))
    if len(RUST_INNER_CFG.findall(code1)) > len(RUST_INNER_CFG.findall(code0)):
        out.append(("a whole Rust test file compiled only under a condition", next((x for x in added if "#![" in x), "#![cfg(...)]")))
    return out


def test_integrity(chs: list[Change], diff_of, content_of) -> Report:
    """diff_of(change) gives (removed, added) lines; content_of(side, path) the
    file at the merge base ("base") or the head ("head"), or None.

    Assertions and test definitions are counted over the whole file at the
    merge base and the head, comments and strings set aside. A file's loss is
    excused only for the statements that reappear, the same after whitespace
    is collapsed, as new statements in another test file of the same pull
    request (a split, a move), each used once: then it is a note. A wrapped
    assertion is compared as its whole statement, not its first line. New tests elsewhere
    never excuse a loss. When the scan of either side ends inside an unclosed
    literal or comment, that file is counted from its removed and added lines
    instead."""
    rep = Report("test-integrity")
    pending: list[tuple[str, str, int, int, list[tuple[str, int, int]]]] = []  # (path, old path, assertions lost, tests lost, removed statements)
    # Where a moved test may land: live code (not a comment or a string) that is
    # new in a test file the runner collects, by normalised line.
    landed: dict[str, dict[str, int]] = {}
    # Rust test functions at the head of each changed file, so a test moved
    # to another file is not read as renamed in the one it left.
    rust_heads: dict[str, set[str]] = {}
    for ch in chs:
        if ch.path.endswith(".rs") and ch.status != "D":
            head = content_of("head", ch.path)
            if head is not None:
                rust_heads[ch.path] = {k for k in rust_test_conditions(rust_code(ch.path, head)) if k.startswith("fn ")}
                rust_heads[ch.path] |= {"fn " + k.rsplit("::", 1)[-1] for k in rust_heads[ch.path]}
    for ch in chs:
        was_test = bool(ch.old_path and is_test(ch.old_path))
        now_test = is_test(ch.path)
        if was_test and not now_test:
            rep.findings.append((ch.path, f"a test was moved where it is no longer run as one (from {ch.old_path!r})"))
            continue
        if (ch.old_path and go_platforms(ch.old_path) and go_platforms(ch.path)
                and go_platforms(ch.path) != go_platforms(ch.old_path)):
            rep.findings.append((ch.path, f"a Go test renamed to run on fewer platforms (from {ch.old_path!r})"))
            continue
        if ch.old_path and collected(ch.old_path) and not collected(ch.path):
            rep.findings.append((ch.path, f"a test was renamed so its runner no longer collects it (from {ch.old_path!r})"))
            continue
        if (is_expected(ch.path) or (ch.old_path and is_expected(ch.old_path))) and ch.status != "A":
            what = "deleted" if ch.status == "D" else "changed"
            rep.findings.append((ch.path, f"an existing snapshot or fixture was {what}: check it was not regenerated to match broken output"))
            continue
        old_path = ch.old_path or ch.path
        before = content_of("base", old_path) if ch.status != "A" else None
        after = content_of("head", ch.path) if ch.status != "D" else None
        # Rust keeps unit tests beside the code, in #[cfg(test)] modules.
        inline = (not now_test and ch.path.endswith(".rs")
                  and any(t is not None and RUST_INLINE_TESTS.search(t) for t in (before, after)))
        if not (now_test or inline):
            # A source file with no test marker may still declare an
            # out-of-line test module (mod tests;) that gains a condition.
            if ch.path.endswith(".rs") and before is not None and after is not None:
                elsewhere_rs = set().union(*(v for k, v in rust_heads.items() if k != ch.path))
                for what, line in rust_condition_findings(old_path, before, ch.path, after, diff_of(ch)[1], elsewhere_rs):
                    rep.findings.append((ch.path, f"{what}: {line.strip()[:120]!r}"))
            continue
        if ch.status == "D":
            what = "a source file holding tests was deleted" if inline else "an existing test file was deleted"
            rep.findings.append((ch.path, what))
            continue
        removed, added = diff_of(ch)
        if after is not None and runs_tests(ch.path, after):
            # In a Rust source file only its #[cfg(test)] modules run as tests,
            # so only statements inside them can receive a moved test.
            only1 = rust_test_fn_lines("\n".join(code_only(ch.path, after))) if inline else None
            only0 = rust_test_fn_lines("\n".join(code_only(old_path, before))) if inline and before is not None else None
            fresh = live_test_lines(ch.path, after, only1)
            for key, k in (live_test_lines(old_path, before, only0) if before is not None else {}).items():
                if fresh.get(key):
                    fresh[key] = max(0, fresh[key] - k)
            landed[ch.path] = fresh
        existed = ch.status != "A"
        seen = set()

        def once(what: str, line: str, seen: set = seen, path: str = ch.path) -> None:
            if what not in seen:
                seen.add(what)
                rep.findings.append((path, f"{what}: {line.strip()[:120]!r}"))

        for line in added:
            # Read as code: a rule quoted in a comment switches nothing off.
            # (A string literal is blanked too, keeping its quotes.)
            live = " ".join(code_only(ch.path, line))
            for pattern, what in SWITCHED_OFF:
                if pattern.search(live):
                    once(what, line)
            if CANNOT_FAIL.search(live):
                once("an assertion that cannot fail", line)
            if existed and EARLY_RETURN.search(line):
                once("an early return added to a test file", line)
        if before is None:  # a new file: nothing to lose, and it may be conditional from the start
            continue
        # Conditions on tests that already existed (a new test may be conditional from the start).
        if ch.path.endswith("_test.go"):
            old_c = {re.sub(r"\s+", " ", x.strip()) for x in before.splitlines() if GO_CONSTRAINT.match(x)}
            new_c = [x for x in (after or "").splitlines() if GO_CONSTRAINT.match(x) and re.sub(r"\s+", " ", x.strip()) not in old_c]
            if new_c:
                once("a build constraint added or changed in a Go test file (it runs only where the constraint holds)", new_c[0])
        if ch.path.endswith(".rs"):
            elsewhere_rs = set().union(*(v for k, v in rust_heads.items() if k != ch.path))
            for what, line in rust_condition_findings(old_path, before, ch.path, after or "", added, elsewhere_rs):
                once(what, line)
        lines0, ok0 = scan(old_path, before)
        lines1, ok1 = scan(ch.path, after or "")
        if ok0 and ok1:
            a0, d0 = tally(lines0)
            a1, d1 = tally(lines1)
            lost, gone = max(0, a0 - a1), max(0, d0 - d1)
        else:
            if ok0 and not ok1:
                # The change itself made the file unreadable to the scanner: that
                # is how a comment-out would hide, so it is a finding.
                rep.findings.append((ch.path, ("a line was added that the scanner cannot close (an unpaired quote, backtick or comment); "
                                               "the file could not be counted, so check it was not used to hide a removed test")))
            # Count the diff, each line as code alone, and refuse to let a block
            # comment opened in this file pass unseen.
            ar, dr = tally([x for line in removed for x in code_only(old_path, line)])
            aa, da = tally([x for line in added for x in code_only(ch.path, line)])
            lost, gone = max(0, ar - aa), max(0, dr - da)
            opened = next((x for x in added if not scan(ch.path, x)[1]), None)
            if opened is not None:
                once("a line that opens a comment or string it does not close, in a test file that could not be scanned", opened)
        if lost or gone:
            pending.append((ch.path, old_path, lost, gone, removed_statements(old_path, before, ch.path, after or "")))
    # One ledger for the whole pull request: each landed statement excuses at
    # most one removal, whichever file it came from, and never its own file's.
    unused = {path: dict(fresh) for path, fresh in landed.items()}
    for path, old_path, lost, gone, removed in pending:
        moved_a = moved_d = 0
        for key, a, d in removed:
            if not key:
                continue
            other = next((o for o, fresh in unused.items() if o != path and fresh.get(key, 0) > 0), None)
            if other is None:
                continue
            unused[other][key] -= 1
            moved_a += a
            moved_d += d
        for n, moved, kind in ((lost, moved_a, "assertion"), (gone, moved_d, "test")):
            if not n:
                continue
            shown = min(n, moved)
            left = n - shown
            if shown:
                plural = "s" if shown != 1 else ""
                rep.notes.append((path, f"{shown} {kind}{plural} moved to another test file in this pull request"))
            if left:
                plural = "s" if left != 1 else ""
                tail = "removed, commented out or switched off, and not replaced" if kind == "assertion" else "removed, commented out or no longer collected"
                rep.findings.append((path, f"{left} {kind}{plural} {tail}"))
    return rep


# --- output --------------------------------------------------------------------

def _prop(text: str) -> str:
    """An annotation property value (file=, title=)."""
    return (text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
            .replace(":", "%3A").replace(",", "%2C"))


def _msg(text: str) -> str:
    """An annotation message."""
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def _md(text: str) -> str:
    """Text for one Markdown list item: no code-span breakout, no new lines, no tables."""
    return text.replace("`", "'").replace("\r", " ").replace("\n", " ").replace("|", "\\|")


def emit(rep: Report, enforce: bool) -> int:
    lines: list[str] = []
    if rep.check == "risk-tier":
        lines.append(f"### Risk tier: **{rep.tier}**")
        if rep.reasons:
            lines.append("")
            lines.append("High because the pull request touches:")
            for path, why in rep.reasons:
                lines.append(f"- `{_md(path)}`: {_md(why)}")
                print(f"::notice file={_prop(path)},title=High risk::{_msg(why)}")
        else:
            lines.append("")
            lines.append("No file matched a high-risk rule.")
        lines.append("")
        lines.append("_Set from the paths alone, with the policy read from the base commit. A reviewer may raise it, never lower it._")
    else:
        mode = "enforced" if enforce else "shadow (reported, not blocking)"
        lines.append(f"### Test integrity: {'clean' if not rep.findings else f'{len(rep.findings)} finding(s)'} ({mode})")
        level = "error" if enforce else "warning"
        for path, what in rep.findings:
            lines.append(f"- `{_md(path)}`: {_md(what)}")
            print(f"::{level} file={_prop(path)},title=Test integrity::{_msg(what)}")
        if rep.notes:
            lines.append("")
            lines.append("Notes (not findings):")
        for path, what in rep.notes:
            lines.append(f"- `{_md(path)}`: {_md(what)}")
            print(f"::notice file={_prop(path)},title=Test integrity::{_msg(what)}")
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
    ap.add_argument("--raise-to", choices=["high"], default=None)
    ap.add_argument("--enforce", action="store_true")
    args = ap.parse_args(argv)
    try:
        chs = changes(args.base, args.head)
        if args.check == "risk-tier":
            where = f"{args.base[:12]}:{POLICY_PATH}"
            # An invalid policy is refused in shadow mode too: a policy silently
            # ignored would tier every change as if it had none.
            rep = risk_tier(chs, load_policy(policy_at(args.base), where), args.raise_to)
        else:
            mb = merge_base(args.base, args.head)
            rev = {"base": mb, "head": args.head}
            rep = test_integrity(chs, lambda ch: hunks(args.base, args.head, ch),
                                 lambda side, path: content_at(rev[side], path))
    except GitError as e:
        print(f"::error title=Verification could not read the diff::{_msg(str(e))} "
              "(check out with fetch-depth: 0 so the base and the merge base are present)")
        return 2
    return emit(rep, args.enforce)


if __name__ == "__main__":
    sys.exit(main())
