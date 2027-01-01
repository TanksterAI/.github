#!/usr/bin/env python3
"""Trunk-based development and XP checks on a pull request, from git alone.

Plain standard library: no install, no network, no model. The same file runs
locally (`python3 standards/pr-policy/pr_policy.py check --base origin/main
--head HEAD --lane advisory`) and in the reusable workflow
.github/workflows/pr-policy.yml, so "it passes here" means it passes there.

The checks (limits live in limits.json; a repository may only tighten them in
.github/pr-policy.json, read from the BASE commit so a pull request cannot
loosen the bar it is judged by, and the proposed file is held to the same rules):

  size               hand-written source lines at most max_source_lines, and every
                     changed line at most the max_changed_lines ceiling. Blank lines,
                     whitespace-only changes and comment-only lines are not source
                     (a line of code with a trailing comment is); the per-language
                     comment table is comment_syntax in limits.json. Files under
                     `exclude` count for neither; files in a non_source group (snapshots,
                     generated, lockfiles for any file; tests, fixtures and docs for
                     files that are not code) count for the ceiling only; anything
                     unrecognised is source. A test is a test-named file or a file in a
                     root test directory; a generated file is one named *.generated.* or
                     *.gen.* whose first lines carry a generator marker. A file that
                     git calls binary costs nothing only if it is not a source file and
                     is not text; a NUL byte alone does not make a text file binary. A
                     pure rename moves no lines and costs nothing; a deletion costs the
                     lines it removes
  branch-age         oldest commit on the branch at most max_branch_age_days
                     old (limit in limits.json), by author date, so a rebase does not
                     reset it. A release (release_routes: head and base branch, both in
                     this repository) is exempt; anything else needs the waiver
  tests-with-change  a change to source code changes a test file too
  coverage           measured coverage is not below the repo's floor, and not
                     below the base's measurement; the floor itself only ever
                     rises (`ratchet` raises it, never lowers it). A figure that is
                     given but is not a number from 0 to 100 is a violation
  tdd-evidence       a weak signal: tests committed before or with the source.
                     Only ever a note; it never fails any lane.

Lane (off | advisory | enforce): `off` does nothing at all, not even a git
call. `advisory` reports everything and exits 0. `enforce` exits 1 on a
violation of a rule switched on in `enforced_rules` (limits.json) or of `config`; the other rules are reported
as notes. The lane is the stricter of every --lane and --lane-var given and the org variable. Empty means off; any other value is an error (exit 2), so a
misspelt lane cannot quietly switch a check off.

Exit codes: 0 clean, advisory or off; 1 violations in the enforce lane; 2 the
checks could not run (a missing or malformed org limit, a broken repository file
that this pull request does not purely repair, unreadable git data, an unknown
lane, arguments that do not parse while an enforce lane is set). `ratchet` has no lane and exits
2 on any failure.

Pull request text (branch name, author, labels, body) is data: it is only
compared and counted, never executed, and anything printed from it is stripped
of control characters so it cannot forge a workflow command.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import time
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_LIMITS = os.path.join(HERE, "limits.json")
REPO_CONFIG = ".github/pr-policy.json"
LANES = ("off", "advisory", "enforce")
# The rules limits.json may switch to blocking in the enforce lane (`enforced_rules`). A broken repository
# file (`config`) always blocks: every other rule reads it.
RULES = ("size", "tests-with-change", "branch-age", "coverage")
MAX_TDD_COMMITS = 200

# Copied from .github/actions/verification/verify.py (not imported: that file is
# high-risk and this one must run alone). Keep the two in step by eye.
DOC_EXT = re.compile(r"\.(md|mdx|rst|txt|adoc)$", re.IGNORECASE)
# A test is a test-named file, or a file in a test directory at the repository root. A directory name
# alone does not make code a test anywhere else: src/tests/prod.ts and src/testing/helpers.ts are source.
TEST_DIR = re.compile(r"(tests?|__tests__|spec|specs|e2e|cypress)/", re.IGNORECASE)
TEST_NAME = re.compile(
    r"(^|/)[^/]*\.(test|spec|e2e-spec|cy)\.[^/]+$"
    r"|(^|/)test_[^/]*\.py$|(^|/)[^/]*_test\.(py|go|rs)$|(^|/)tests\.py$"
    r"|(^|/)conftest\.py$",
    re.IGNORECASE,
)
# A file is generated when its name says so AND its first lines carry a generator's marker. The name alone
# (api.generated.ts) is not enough: a hand-written file can be called that.
GENERATED_MARKER = re.compile(r"code generated|@generated|auto-?generated|do not edit", re.IGNORECASE)
RUST_TEST_LINE = re.compile(r"^\+\s*#\[\s*(?:cfg\s*\(\s*test\s*\)|(?:\w+::)*test\b)")
SAFE_REV = re.compile(r"^(?!-)[A-Za-z0-9][A-Za-z0-9._/@^~{}-]{0,199}$")

# Keys a repository's .github/pr-policy.json may set, with their types.
CONFIG_TYPES = {
    "max_changed_lines": (int,), "max_source_lines": (int,), "max_changed_files": (int,),
    "max_branch_age_days": (int, float), "coverage_floor": (int, float, type(None)),
}

# Limits a repository may only tighten: a value above the org's is ignored, with a note. Each must be a
# finite number greater than 0.
TIGHTEN_ONLY = ("max_changed_lines", "max_source_lines", "max_changed_files", "max_branch_age_days")

# Keys that used to switch a check off. A repository may only tighten, so they are read and ignored, with a note.
IGNORED_KEYS = ("trunk", "require_test_change", "tdd_evidence", "exempt_authors", "extra_exclude")

HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
BINARY_SNIFF_BYTES = 8000
MARKER_LINES = 20  # a generator writes its marker at the top of the file
MAX_BODY = 70000


class PolicyError(Exception):
    pass


def is_test(path: str) -> bool:
    return bool((TEST_DIR.match(path) or TEST_NAME.search(path)) and not DOC_EXT.search(path))


def clean(text: object, limit: int = 80) -> str:
    """Printable, single-line, short: safe to put in a log or a workflow command."""
    s = re.sub(r"[^\x20-\x7e]", "?", str(text))
    return s if len(s) <= limit else s[: limit - 1] + "…"


INVISIBLE_CATEGORIES = ("Cc", "Cf", "Zs", "Zl", "Zp")


def meaningful(text: str) -> str:
    """The text with control, format (zero-width), separator and whitespace characters removed."""
    return "".join(c for c in text if unicodedata.category(c) not in INVISIBLE_CATEGORIES and not c.isspace())


def text_lines(text: str) -> list[str]:
    """The lines a reviewer sees: \\n, \\r\\n or \\r. Not str.splitlines(), which also splits on vertical tab,
    form feed and the Unicode separators, which a markdown reader does not treat as line breaks."""
    return text.replace("\r\n", "\n").replace("\r", "\n").split("\n")


def strip_hidden(body: str) -> str:
    """The pull request body without what a reviewer does not read as prose: fenced code blocks
    (an unterminated one runs to the end), HTML comments (an unterminated one too) and
    lines indented four spaces or a tab. A fence closes on the same character, at least as long as
    the opener, with only whitespace after it; a fence marker inside a comment opens nothing, and
    a comment marker inside a fence opens nothing."""
    kept: list[str] = []
    fence: tuple[str, int] | None = None
    in_comment = False
    for line in text_lines(body):
        if fence is not None:
            m = re.match(r" {0,3}(`{3,}|~{3,})[ \t]*$", line)
            if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= fence[1]:
                fence = None
            continue
        if not in_comment:
            m = re.match(r" {0,3}(`{3,}|~{3,})", line)
            if m:
                fence = (m.group(1)[0], len(m.group(1)))
                continue
        out, i = [], 0
        while i < len(line):
            if in_comment:
                j = line.find("-->", i)
                if j == -1:
                    i = len(line)
                else:
                    in_comment, i = False, j + 3
            else:
                j = line.find("<!--", i)
                if j == -1:
                    out.append(line[i:])
                    i = len(line)
                else:
                    out.append(line[i:j])
                    in_comment, i = True, j + 4
        kept.append("".join(out))
    return "\n".join(ln for ln in kept if not ln.startswith(("    ", "\t")))


def waiver_reason(body: str, prefix: str, min_chars: int, placeholders: set[str],
                  min_distinct: int = 1) -> tuple[str | None, str]:
    """The first usable `waiver-reason: <text>` line of a pull request body, or (None, why not).
    Usable: at least min_chars meaningful characters (measured on the original text, so zero-width and
    other invisible characters do not count), at least min_distinct different ones, not one repeated
    word, and not a template placeholder (`<reason>`, `TODO`, ...). Lines inside code fences, HTML
    comments and indented blocks are ignored. The text is data; callers print it only through clean()."""
    problem = "no waiver-reason line"
    for line in text_lines(strip_hidden(body)):
        s = line.strip()
        if not s.lower().startswith(prefix.lower()):
            continue
        raw = s[len(prefix):].strip()
        text = clean(raw, MAX_BODY)
        bare = re.sub(r"[^a-z/]", "", raw.lower())
        solid = meaningful(raw)
        if not solid:
            problem = "the waiver-reason line is empty"
        elif re.fullmatch(r"<[^<>]*>", raw) or bare in placeholders:
            problem = "the waiver-reason line is a placeholder"
        elif len(solid) < min_chars:
            problem = f"the waiver-reason line is under {min_chars} meaningful characters"
        elif len(set(solid.lower())) < min_distinct:
            problem = f"the waiver-reason line has fewer than {min_distinct} different characters"
        elif is_repeated(raw):
            problem = "the waiver-reason line repeats one word or character"
        else:
            return text, ""
    return None, problem


def is_repeated(raw: str) -> bool:
    """One word said again and again, or a short unit repeated to fill the space."""
    ws = [w.lower() for w in re.split(r"\s+", "".join(c for c in raw if unicodedata.category(c) != "Cf")) if w]
    if len(ws) > 1 and len(set(ws)) == 1:
        return True
    solid = meaningful(raw).lower()
    for size in range(1, len(solid) // 2 + 1):
        if len(solid) % size == 0 and solid == solid[:size] * (len(solid) // size):
            return True
    return False


def glob_re(pattern: str) -> re.Pattern:
    """A small gitignore-style glob: `dir/` matches a directory anywhere, a pattern with
    a slash (or a leading one) is anchored at the root, `*` stays inside one segment, `**/` is zero or more
    whole directories and `**` otherwise crosses segments. A directory pattern matches what is below it, not a
    file of the same name."""
    is_dir = pattern.endswith("/")
    body = pattern.rstrip("/").lstrip("/")
    anchored = "/" in body or pattern.startswith("/")
    out, i = [], 0
    while i < len(body):
        c = body[i]
        if body.startswith("**/", i):
            out.append("(?:.*/)?")  # zero or more whole directory components
            i += 3
        elif body.startswith("**", i):
            out.append(".*")
            i += 2
        elif c == "*":
            out.append("[^/]*")
            i += 1
        elif c == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(c))
            i += 1
    core = "".join(out)
    head = r"\A" if anchored else r"(?:\A|.*/)"
    tail = r"/.+\Z" if is_dir else r"\Z"  # a directory pattern needs something below it
    return re.compile(head + core + tail, re.DOTALL)


def any_match(path: str, patterns: list[re.Pattern]) -> bool:
    return any(p.search(path) for p in patterns)


# --- git ----------------------------------------------------------------------

def git_argv(*args: str) -> list[bytes]:
    """Paths that are not UTF-8 travel as surrogates and go back to git as the bytes they were."""
    return [a.encode("utf-8", "surrogateescape") for a in ("git", "--literal-pathspecs", *args)]


def git(*args: str, ok_missing: bool = False, cwd: str | None = None) -> str | None:
    p = subprocess.run(git_argv(*args), capture_output=True, check=False, encoding="utf-8",
                       errors="surrogateescape", cwd=cwd)
    if p.returncode != 0:
        if ok_missing:
            return None
        raise PolicyError(f"git {args[0]} failed: {clean((p.stderr or p.stdout).strip() or p.returncode, 120)}")
    return p.stdout


def safe_rev(value: str, what: str) -> str:
    if not isinstance(value, str) or not SAFE_REV.match(value) or ".." in value:
        raise PolicyError(f"{what} is not a plain revision")
    return value


DIFF_FLAGS = ("--no-color", "--text", "--no-textconv", "--no-ext-diff")


def numstat(base: str, head: str) -> list[tuple[str, int, str, bool]]:
    """(path, added+deleted, old path, dash) for each file. `dash` is set where git printed `-`: a genuinely
    binary file, or text that a `-diff` attribute hides; the caller decides which from the content."""
    out = git("diff", *DIFF_FLAGS, "--numstat", "-z", "-M", f"{base}...{head}") or ""
    parts = out.split("\0")
    rows, i = [], 0
    while i < len(parts) and parts[i]:
        a, d, path = parts[i].split("\t", 2)
        old = path
        if path == "":  # rename: the next two fields are old and new
            old, path = parts[i + 1], parts[i + 2]
            i += 3
        else:
            i += 1
        dash = a == "-" or d == "-"
        rows.append((path, 0 if dash else int(a) + int(d), old, dash))
    return rows


def name_status(base: str, head: str) -> list[tuple[str, str]]:
    out = git("diff", *DIFF_FLAGS, "--name-status", "-z", "-M", f"{base}...{head}") or ""
    parts = out.split("\0")
    rows, i = [], 0
    while i < len(parts) and parts[i]:
        code = parts[i][0]
        if code in "RC":
            rows.append((code, parts[i + 2]))
            i += 3
        else:
            rows.append((code, parts[i + 1]))
            i += 2
    return rows


def added_lines(base: str, head: str, path: str) -> list[str]:
    out = git("diff", *DIFF_FLAGS, "-U0", f"{base}...{head}", "--", path, ok_missing=True) or ""
    return [ln for ln in out.split("\n") if ln.startswith("+") and not ln.startswith("+++")]


def author_times(base: str, head: str) -> list[int]:
    out = git("log", "--format=%at", f"{base}..{head}") or ""
    return [int(x) for x in out.split()]


def commit_touches(base: str, head: str) -> list[list[tuple[str, str]]]:
    revs = (git("rev-list", "--reverse", "--no-merges", f"{base}..{head}") or "").split()
    if len(revs) > MAX_TDD_COMMITS:
        raise PolicyError("too many commits for the test-first signal")
    result = []
    for rev in revs:
        out = git("diff-tree", "--no-commit-id", "--name-status", "-r", "-z", "--no-renames", "--root", rev) or ""
        parts = out.split("\0")
        rows = [(parts[i][0], parts[i + 1]) for i in range(0, len(parts) - 1, 2) if parts[i]]
        result.append(rows)
    return result


def foreign_commits(base: str, head: str, author: str) -> int:
    """Commits not written by the bot `author` (its GitHub noreply address) or committed by someone other than it
    or GitHub itself, so a commit pushed on top of a bot's branch, or an amended one, is not exempt."""
    bot = re.compile(rf"(?:\d+\+)?{re.escape(author)}@users\.noreply\.github\.com", re.IGNORECASE)
    rows = [ln.split("\0") for ln in (git("log", "--format=%ae%x00%ce", f"{base}..{head}") or "").split("\n") if ln]
    return sum(1 for a, c in rows if not bot.fullmatch(a) or not (bot.fullmatch(c) or c == "noreply@github.com"))


def file_at(rev: str, path: str) -> str | None:
    return git("cat-file", "blob", f"{rev}:{path}", ok_missing=True)


def blob_bytes(rev: str, path: str) -> bytes | None:
    """The file's exact bytes at a revision, or None if it cannot be read."""
    p = subprocess.run(git_argv("cat-file", "blob", f"{rev}:{path}"), capture_output=True, check=False)
    return p.stdout if p.returncode == 0 else None


def hunks(base: str, head: str, old: str, path: str, ignore_space: bool) -> list[tuple[int, int, int, int]]:
    """(old start, old count, new start, new count) of every hunk of one file, from a zero-context text diff.
    --text so that a `-diff` attribute cannot hide text. With ignore_space, whitespace-only changes do not appear."""
    flags = ["-w"] if ignore_space else []
    specs = [path] if old == path else [old, path]
    out = git("diff", *DIFF_FLAGS, "-U0", *flags, "-M", f"{base}...{head}", "--", *specs) or ""
    found = []
    for ln in out.split("\n"):  # not splitlines(): a stray \r in the content must not start a line
        m = HUNK.match(ln)
        if m:
            found.append((int(m.group(1)), int(m.group(2) or 1), int(m.group(3)), int(m.group(4) or 1) if m.group(4) != "0" else 0))
    return found


# --- comment-aware counting ----------------------------------------------------------

SPEC_LISTS = ("extensions", "line", "quotes", "multiline_quotes", "char_literal", "source_first_line", "jsx_extensions",
              "unsure_patterns")
SPEC_FLAGS = ("regex_literals", "raw_strings", "heredoc", "template_interpolation", "unsure_open_quotes")
JSX_TAG = re.compile(r"<[A-Za-z_$>]")


def build_comment_table(limits: dict) -> dict[str, dict]:
    """extension -> comment syntax, from the `comment_syntax` table in limits.json (the only place it is stated).
    A missing table means no language is known, so every line counts as source."""
    table = limits.get("comment_syntax")
    if table is None:
        return {}
    if not isinstance(table, dict):
        raise PolicyError("limits file: comment_syntax is not an object")
    by_ext: dict[str, dict] = {}
    for name, spec in table.items():
        if str(name).startswith("_"):
            continue
        where = f"limits file: comment_syntax.{clean(name, 40)}"
        if not isinstance(spec, dict):
            raise PolicyError(f"{where} is not an object")
        for key in spec:
            if key not in SPEC_LISTS + ("block", "nested_block") + SPEC_FLAGS:
                raise PolicyError(f"{where} has an unknown key {clean(key, 40)}")
        norm: dict = {}
        for key in SPEC_LISTS:
            v = spec.get(key, [])
            if not isinstance(v, list) or not all(isinstance(x, str) and x for x in v):
                raise PolicyError(f"{where}.{key} must be a list of non-empty strings")
            norm[key] = v
        if not norm["extensions"] or not all(e.startswith(".") for e in norm["extensions"]):
            raise PolicyError(f"{where}.extensions must be a non-empty list of extensions starting with a dot")
        block = spec.get("block", [])
        if not isinstance(block, list) or not all(
                isinstance(b, list) and len(b) == 2 and all(isinstance(x, str) and x for x in b) for b in block):
            raise PolicyError(f"{where}.block must be a list of [open, close] pairs")
        norm["block"] = block
        nested = spec.get("nested_block", False)
        if not isinstance(nested, bool):
            raise PolicyError(f"{where}.nested_block must be true or false")
        norm["nested_block"] = nested
        for flag in SPEC_FLAGS:
            value = spec.get(flag, False)
            if not isinstance(value, bool):
                raise PolicyError(f"{where}.{flag} must be true or false")
            norm[flag] = value
        try:
            norm["unsure_patterns"] = [re.compile(p) for p in norm["unsure_patterns"]]
        except re.error:
            raise PolicyError(f"{where}.unsure_patterns must hold regular expressions")
        norm["multiline_quotes"] = sorted(norm["multiline_quotes"], key=len, reverse=True)
        for ext in norm["extensions"]:
            by_ext[ext.lower()] = {**norm, "jsx": ext in norm["jsx_extensions"]}
    return by_ext


REGEX_PRECEDERS = set("(,=:[!&|?{};+-*%<>~^")
REGEX_KEYWORDS = ("return", "typeof", "case", "do", "else", "in", "of", "void", "yield", "await", "throw", "new",
                  "delete", "instanceof")
CHAR_LITERAL = re.compile(r"'(?:\\[^']+|[^'\\])'")
RAW_OPEN = re.compile(r'b?r(#*)"')  # r"..", r#".."#, and the byte forms br"..", br#".."#
HEREDOC = re.compile(r"<<(-?)[ \t]*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\2")


def regex_allowed(tail: str) -> bool:
    """Whether a slash here starts a regex literal: after an operator or keyword, not after a value."""
    if not tail:
        return True
    if tail[-1] in REGEX_PRECEDERS:
        return True
    word = re.search(r"([A-Za-z_]+)$", tail)
    return bool(word and word.group(1) in REGEX_KEYWORDS)


def regex_end(line: str, i: int) -> int | None:
    """Index just past the regex literal that starts at line[i], or None if it does not close on this line."""
    j, n, in_class = i + 1, len(line), False
    while j < n:
        c = line[j]
        if c == "\\":
            j += 2
            continue
        if in_class:
            if c == "]":
                in_class = False
        elif c == "[":
            in_class = True
        elif c == "/":
            return j + 1
        j += 1
    return None


def classify_text(text: str, spec: dict | None) -> list[str]:
    """One of 'blank', 'comment' or 'source' for every line of a file.

    Blank is whitespace only. Comment is a line with a comment and no code. Everything else is source: a line
    with code and a trailing comment, a line inside a string, a regex literal, a heredoc or a raw string, and any
    line of a language the table does not know. State is carried across lines (block comments, multi-line
    strings, heredocs), so a changed line inside an unchanged block comment is a comment.

    The classifier fails conservative. If it cannot be sure what a line is, the line and everything after it are
    source: a block comment or string still open at the end of the file, a block opened after code on its line, the
    first JSX tag (its text may look like a comment) and, where the table says so (unsure_open_quotes,
    unsure_patterns), a string that runs past its line or a heredoc all make the rest of the file source."""
    lines = [ln.rstrip("\r") for ln in text.split("\n")]
    if lines and lines[-1] == "":
        lines.pop()
    kinds: list[str] = []
    state = None  # ("block", opener, closer, depth, start) | ("str", closer, start, escapes) | ("heredoc", word, dash, start)
    tail = ""  # recent code characters, across lines, for the regex decision
    uncertain_from: int | None = None
    templates: list[list[int]] = []  # open `${` interpolations: [brace depth, line the template started on]
    for no, line in enumerate(lines):
        if not line.strip():
            kinds.append("blank")
            continue
        if spec is None:
            kinds.append("source")
            continue
        if no == 0 and any(line.startswith(p) for p in spec["source_first_line"]):
            kinds.append("source")
            continue
        has_code = has_comment = False
        i, n = 0, len(line)
        while i < n:
            if state is not None:
                kind = state[0]
                if kind == "block":
                    _, opener, closer, depth, start = state
                    has_comment = True
                    j = line.find(closer, i)
                    k = line.find(opener, i) if spec["nested_block"] else -1
                    if k != -1 and (j == -1 or k < j):
                        state, i = ("block", opener, closer, depth + 1, start), k + len(opener)
                    elif j != -1:
                        i = j + len(closer)
                        state = None if depth <= 1 else ("block", opener, closer, depth - 1, start)
                    else:
                        i = n
                    continue
                if kind == "str":
                    _, closer, start, escapes = state
                    has_code = True
                    while i < n:
                        if escapes and line[i] == "\\":
                            i += 2
                        elif line.startswith(closer, i):
                            i += len(closer)
                            state = None
                            break
                        elif spec["template_interpolation"] and closer == "`" and line.startswith("${", i):
                            templates.append([0, start])
                            i += 2
                            state = None
                            tail = "{"
                            break
                        else:
                            i += 1
                    if state is not None:
                        i = n
                    elif not tail.endswith(('"', "{")):
                        tail += '"'
                    continue
                # heredoc: every body line is data, and the terminator line is code
                _, word, dash, start = state
                has_code = True
                body = line.lstrip("\t") if dash else line
                if body == word:
                    state = None
                i = n
                continue
            ch = line[i]
            if ch.isspace():
                i += 1
                continue
            if any(line.startswith(p, i) for p in spec["line"]):
                has_comment = True
                break
            pair = next((b for b in spec["block"] if line.startswith(b[0], i)), None)
            if pair is not None:
                has_comment = True
                if has_code and uncertain_from is None:
                    uncertain_from = no  # a block opened after code: not sure what follows is code
                state = ("block", pair[0], pair[1], 1, no)
                i += len(pair[0])
                continue
            if uncertain_from is None and (
                    any(p.match(line, i) for p in spec["unsure_patterns"])
                    or (spec["jsx"] and regex_allowed(tail) and JSX_TAG.match(line, i))):
                uncertain_from = no
            if templates and ch in "{}":
                if ch == "}" and templates[-1][0] == 0:
                    has_code = True
                    state = ("str", "`", templates.pop()[1], True)
                    tail = ""
                    i += 1
                    continue
                templates[-1][0] += 1 if ch == "{" else -1
            if spec["regex_literals"] and ch == "/" and regex_allowed(tail):
                end = regex_end(line, i)
                if end is not None:
                    has_code = True
                    tail += '"'
                    i = end
                    continue
            if spec["raw_strings"] and ch in "rb" and not (i and (line[i - 1].isalnum() or line[i - 1] == "_")):
                m = RAW_OPEN.match(line, i)
                if m:
                    has_code = True
                    tail += '"'
                    state = ("str", '"' + m.group(1), no, False)
                    i = m.end()
                    continue
            if spec["heredoc"] and line.startswith("<<", i):
                m = HEREDOC.match(line, i)
                if m:
                    has_code = True
                    tail += "x"
                    state = ("heredoc", m.group(3), m.group(1) == "-", no)
                    i = m.end()
                    continue
            delim = next((d for d in spec["multiline_quotes"] if line.startswith(d, i)), None)
            if delim is not None:
                has_code = True
                state = ("str", delim, no, True)
                i += len(delim)
                continue
            has_code = True
            if ch in spec["quotes"]:
                i += 1
                while i < n and line[i] != ch:
                    i += 2 if line[i] == "\\" else 1
                if i > n:  # a backslash at the end of the line: the string goes on
                    state = ("str", ch, no, True)
                elif i == n and spec["unsure_open_quotes"] and uncertain_from is None:
                    uncertain_from = no
                i += 1
                tail += '"'
            elif ch in spec["char_literal"]:
                m = CHAR_LITERAL.match(line, i)
                if m:
                    i = m.end()
                    tail += "x"
                else:
                    i += 1
                    tail += ch
            else:
                i += 1
                tail += ch
            tail = tail[-40:]
        kinds.append("source" if has_code else "comment" if has_comment else "source")
    if state is not None or templates:
        start = templates[0][1] if templates else state[3] if state[0] == "heredoc" else state[4 if state[0] == "block" else 2]
        uncertain_from = start if uncertain_from is None else min(uncertain_from, start)
    if uncertain_from is not None:
        for k in range(uncertain_from, len(kinds)):
            if kinds[k] != "blank":
                kinds[k] = "source"
    return kinds


def kinds_at(rev: str, path: str, spec: dict | None, max_bytes: int) -> list[str] | None:
    """Line kinds of a file at a revision, or None if it cannot be read, is too big or is not UTF-8."""
    data = blob_bytes(rev, path)
    if data is None or len(data) > max_bytes:
        return None
    try:
        return classify_text(data.decode("utf-8-sig"), spec)
    except UnicodeDecodeError:
        return None


def count_changes(base: str, head: str, mb: str, files: list[tuple[str, str, int]], table: dict, max_bytes: int
                  ) -> tuple[int, int, int]:
    """(source, comment, blank) changed lines, added and removed, of the given (path, old path, numstat) files.
    Lines come from a zero-context text diff that ignores whitespace-only changes; each is looked up in the
    classification of the file at the head (added) or at the merge base (removed). Anything that cannot be
    classified counts as source, and a file whose lines cannot be found counts its numstat figure."""
    counts = {"source": 0, "comment": 0, "blank": 0}
    for path, old, total in files:
        found = hunks(base, head, old, path, True)
        if not found and sum(b + d for _, b, _, d in hunks(base, head, old, path, False)) != total:
            counts["source"] += total  # not merely whitespace: the lines were not found
            continue
        added = [ln for _, _, c, d in found for ln in range(c, c + d)]
        removed = [ln for a, b, _, _ in found for ln in range(a, a + b)]
        spec = table.get(os.path.splitext(path)[1].lower())
        for lines_, rev, name in ((added, head, path), (removed, mb, old)):
            if not lines_:
                continue
            kinds = kinds_at(rev, name, spec, max_bytes)
            for ln in lines_:
                kind = kinds[ln - 1] if kinds is not None and 0 < ln <= len(kinds) else "source"
                counts[kind] += 1
    return counts["source"], counts["comment"], counts["blank"]


def is_utf8(data: bytes) -> bool:
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        return False
    return True


def text_lines_changed(base: str, head: str, mb: str, path: str, old: str, code: bool) -> tuple[int, bool]:
    """For a file git printed `-` for: (changed lines, is it genuinely binary). git's own test is a NUL byte near the
    start, and it also fires on a text file that contains one, so that alone is not enough: a file of a source
    extension is always text, and so is any file that decodes as UTF-8. Only a non-code file with a NUL that is
    not text costs nothing. Anything else that git hid (a `-diff` attribute) is counted line by line."""
    if not code:
        for rev, name in ((head, path), (mb, old)):
            data = blob_bytes(rev, name)
            if data is not None and b"\0" in data[:BINARY_SNIFF_BYTES] and not is_utf8(data):
                return 0, True
    found = hunks(base, head, old, path, False)
    return sum(b + d for _, b, _, d in found), False


# --- configuration --------------------------------------------------------------

def load_limits(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as e:
        raise PolicyError(f"limits file unreadable: {clean(e)}")
    if not isinstance(data, dict):
        raise PolicyError("limits file is not an object")
    return data


def repo_floor(text: str | None) -> object:
    """The coverage_floor a repository file sets, or None (no file, not JSON, or not set)."""
    if not text:
        return None
    try:
        data = json.loads(text)
    except ValueError:
        return None
    return data.get("coverage_floor") if isinstance(data, dict) else None


def finite_positive(value: object) -> bool:
    """A limit: a finite number greater than 0. An integer too large for a float is not finite either."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(float(value)) and value > 0
    except OverflowError:
        return False


def proper_floor(value: object) -> bool:
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value) and 0 <= value <= 100)


def repo_config_problems(repo: dict) -> tuple[list[str], list[str]]:
    """What is wrong with a repository file: (malformed, not-a-limit). The first are always errors; the second
    are numbers that are not finite and greater than 0, which are errors in enforce and ignored in advisory."""
    malformed, bad_numbers = [], []
    for key, value in repo.items():
        if key.startswith("_") or key in IGNORED_KEYS:
            continue
        kinds = CONFIG_TYPES.get(key)
        if key in TIGHTEN_ONLY and isinstance(value, float) and not math.isfinite(value):
            bad_numbers.append(key)
        elif kinds is None:
            malformed.append(f"has an unknown key: {clean(key, 40)}")
        elif not isinstance(value, kinds) or (isinstance(value, bool) and bool not in kinds):
            malformed.append(f"has a malformed value for {clean(key, 40)}")
        elif key in TIGHTEN_ONLY and not finite_positive(value):
            bad_numbers.append(key)
        elif key == "coverage_floor" and value is not None and not proper_floor(value):
            malformed.append(f"has a malformed value for {clean(key, 40)}")
    return malformed, bad_numbers


def check_org_limits(limits: dict) -> None:
    """A missing or malformed org limit would silently switch its rule off, so it stops the run instead."""
    routes = limits.get("release_routes")
    good = {key: finite_positive(limits.get(key)) and isinstance(limits[key], CONFIG_TYPES[key])
            or (key == "max_changed_files" and key in limits and limits[key] is None) for key in TIGHTEN_ONLY}
    good["coverage_floor"] = "coverage_floor" in limits and (
        limits["coverage_floor"] is None or proper_floor(limits["coverage_floor"]))
    good["release_routes"] = isinstance(routes, list) and all(
        isinstance(x, dict) and set(x) == {"head", "base"} and all(v and isinstance(v, str) for v in x.values())
        for x in routes)
    enforced = limits.get("enforced_rules")
    good["enforced_rules"] = (isinstance(enforced, dict) and enforced.get("size") is True
                              and all(k in RULES and isinstance(v, bool) for k, v in enforced.items()))
    for key, fine in good.items():
        if not fine:
            raise PolicyError(f"limits file: {key} is missing or malformed")


def stated_number(value: object) -> float | None:
    """The number a value plainly means, a quoted one included, or None."""
    try:
        number = None if isinstance(value, bool) else float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError, OverflowError):
        return None
    return number if number is not None and math.isfinite(number) else None


def not_a_repair(limits: dict, base_repo: dict, head_text: str | None, changed: set[str]) -> str | None:
    """Why this pull request may not merge over a broken base file, or None if it only repairs it: nothing else
    changes, the new file is valid, and every limit the old one set is still set and no looser."""
    if changed != {REPO_CONFIG}:
        return "a pull request that repairs it may change nothing else"
    problems = ["it is deleted"] if head_text is None else proposed_config_problems(head_text)
    if problems:
        return f"the repair is not valid: {problems[0]}"
    fixed = json.loads(head_text or "{}")
    for key, value in base_repo.items():
        if key not in CONFIG_TYPES or value is None:
            continue
        new, was, org = fixed.get(key), stated_number(value), limits.get(key)
        if new is None:
            return f"the repair drops {key}"
        cap = org if key in TIGHTEN_ONLY and org is not None else math.inf
        if was is not None and (new < was if key == "coverage_floor" else 0 < min(was, cap) < min(new, cap)):
            return f"the repair loosens {key}"
    return None


def merge_repo_config(limits: dict, text: str | None, findings: "Findings", lane: str = "enforce") -> dict:
    cfg = dict(limits)
    cfg["exclude_globs"] = [g for group in limits.get("exclude", {}).values() for g in group]
    cfg["non_source_groups"] = dict(limits.get("non_source", {}))
    if text is None:
        return cfg
    try:
        repo = json.loads(text)
        if not isinstance(repo, dict):
            raise ValueError("not an object")
    except ValueError:
        findings.note("config", f"{REPO_CONFIG} on the base commit is not valid JSON; the org defaults apply")
        return cfg
    malformed, bad_numbers = repo_config_problems(repo)
    if malformed:
        raise PolicyError(f"{REPO_CONFIG} on the base commit {malformed[0]}")
    if bad_numbers and lane == "enforce":
        raise PolicyError(f"{REPO_CONFIG} on the base commit has a malformed value for {clean(bad_numbers[0], 40)}: "
                          f"a limit must be a finite number greater than 0")
    for key, value in repo.items():
        if key.startswith("_"):
            continue
        if key in IGNORED_KEYS:
            findings.note("config", f"{REPO_CONFIG} sets {key}; a repository may only tighten limits and cannot "
                                    f"exclude files or switch a check off, so it is ignored")
        elif key in TIGHTEN_ONLY:
            org = limits.get(key)
            if not finite_positive(value):
                findings.note("config", f"{REPO_CONFIG} sets {key} to something that is not a finite number "
                                        f"greater than 0; it is ignored and the org value applies")
            elif finite_positive(org) and value > org:
                findings.note("config", f"{REPO_CONFIG} sets {key} above the org limit; a repository may only "
                                        f"tighten it, so the org value applies")
            else:
                cfg[key] = value
        elif key == "coverage_floor":
            org = limits.get("coverage_floor")
            if proper_floor(org) and (value is None or value < org):
                findings.note("config", f"{REPO_CONFIG} sets {key} below the org floor; a repository may only "
                                        f"raise it, so the org value applies")
            else:
                cfg[key] = value
    return cfg


def proposed_config_problems(text: str | None) -> list[str]:
    """What would make the checker reject the proposed repository file once it is the base."""
    if text is None:
        return []
    try:
        repo = json.loads(text)
        if not isinstance(repo, dict):
            raise ValueError("not an object")
    except ValueError:
        return [f"{REPO_CONFIG} is not a valid JSON object"]
    malformed, bad_numbers = repo_config_problems(repo)
    return [f"{REPO_CONFIG} {m}" for m in malformed] + [
        f"{REPO_CONFIG} has a malformed value for {clean(k, 40)}: a limit must be a finite number greater than 0"
        for k in bad_numbers]


# --- findings -------------------------------------------------------------------

class Findings:
    def __init__(self):
        self.items: list[dict] = []
        self.waived: list[dict] = []
        self.skipped: list[dict] = []
        self.stats: dict = {}

    def violation(self, rule: str, message: str):
        self.items.append({"rule": rule, "severity": "violation", "message": message})

    def note(self, rule: str, message: str):
        self.items.append({"rule": rule, "severity": "note", "message": message})

    def waive(self, rule: str, why: str):
        self.waived.append({"rule": rule, "why": why})

    def skip(self, rule: str, why: str):
        self.skipped.append({"rule": rule, "why": why})


def parse_number(text: object) -> float | None:
    try:
        v = float(str(text).strip())
    except ValueError:
        return None
    return v if math.isfinite(v) and 0 <= v <= 100 else None


def floor_down(v: float) -> float:
    return math.floor(v * 10 + 1e-9) / 10


# --- the checks -------------------------------------------------------------------

def run_checks(ctx: dict) -> Findings:
    f = Findings()
    base, head = ctx["base"], ctx["head"]
    check_org_limits(ctx["limits"])
    base_text, head_text = file_at(base, REPO_CONFIG), file_at(head, REPO_CONFIG)
    try:
        cfg = merge_repo_config(ctx["limits"], base_text, f, ctx.get("lane", "enforce"))
    except PolicyError as e:  # a broken file on the base must not block the pull request that repairs it
        names = git("diff", "--name-only", "--no-renames", "-z", f"{base}...{head}") or ""
        why = not_a_repair(ctx["limits"], json.loads(base_text or "{}"), head_text, set(names.split("\0")) - {""})
        if why:
            raise PolicyError(f"{e}; {why}")
        f.note("config", f"this pull request repairs {REPO_CONFIG}, which is broken on the base; it is judged by "
                         f"the repaired file")
        base_text = head_text
        cfg = merge_repo_config(ctx["limits"], base_text, f, ctx.get("lane", "enforce"))
    org_excludes = [glob_re(g) for g in cfg["exclude_globs"]]
    exts = tuple(e.lower() for e in cfg.get("source_extensions", []))
    code_groups = set(cfg.get("non_source_code_groups", []))
    groups = {name: [glob_re(g) for g in globs] for name, globs in cfg["non_source_groups"].items()}
    marker_globs = [glob_re(g) for g in cfg.get("generated_by_marker", [])]
    generated_marked: set[str] = set()  # files whose name and first lines say they are generated
    tests_exempt = [glob_re(g) for g in cfg.get("tests_exempt", [])]
    table = build_comment_table(cfg)
    max_bytes = cfg.get("max_classify_bytes", 0)
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes < 0:
        raise PolicyError("limits file: max_classify_bytes must be a whole number of bytes")
    labels = ctx["labels"]

    def is_code(p: str) -> bool:
        return p.lower().endswith(exts)

    def excluded(p: str) -> bool:
        return any_match(p, org_excludes) or p in generated_marked

    def non_source(p: str) -> bool:
        # Tests, snapshots, generated and lock files are non-source whatever they hold; the other groups
        # (docs, fixtures) only for files that are not code, so src/docs/handler.ts is still source.
        code = is_code(p)
        if p in generated_marked:
            return True
        return any(any_match(p, pats) for name, pats in groups.items() if name in code_groups or not code)

    def no_test_needed(p: str) -> bool:
        return non_source(p) or any_match(p, tests_exempt)
    waive_labels = cfg.get("waive_labels", {})

    if ctx["author"] and ctx["author"] in cfg.get("exempt_authors", []):
        others = foreign_commits(base, head, ctx["author"])
        if not others:
            f.skip("all", "author is on the exempt list")
            return f
        f.note("exempt", f"{others} of the commits are not by {clean(ctx['author'], 40)}, so the pull request is not exempt")

    lane = ctx.get("lane", "enforce")
    for key in ("waiver_reason_prefix", "min_waiver_reason_chars", "min_waiver_reason_distinct_chars",
                "placeholder_reasons"):
        if key not in cfg:
            raise PolicyError(f"limits file is missing {key}")
    reason_prefix = str(cfg["waiver_reason_prefix"])
    reason, reason_problem = waiver_reason(ctx["body"], reason_prefix, int(cfg["min_waiver_reason_chars"]),
                                           {str(w).lower() for w in cfg["placeholder_reasons"]},
                                           int(cfg["min_waiver_reason_distinct_chars"]))

    def waived(rule: str) -> bool:
        label = waive_labels.get(rule)
        if label and label.lower() in labels:
            if reason:
                f.waive(rule, f"label {label}; reason: {reason}")
                return True
            if lane == "enforce":
                f.note(rule, f"the {label} label needs a reason line in the pull request body "
                                  f"(`{reason_prefix} <why>`): {reason_problem}. The waiver does not count")
                return False
            f.note(rule, f"the {label} label has no usable reason ({reason_problem}); it counts in the advisory "
                         f"lane only and would not count in enforce")
            f.waive(rule, f"label {label}; no usable reason")
            return True
        prefix = cfg.get("waive_body_prefix", "")
        if rule == "tests-with-change" and prefix:
            for line in text_lines(strip_hidden(ctx["body"])):
                s = line.strip()
                if s.lower().startswith(prefix.lower()) and s[len(prefix):].strip():
                    if lane == "enforce":
                        f.note(rule, f"a `{prefix}` body line is ignored in enforce; use the label plus "
                                     f"`{reason_prefix}`")
                        return False
                    f.waive(rule, f"body line (advisory only); reason: {clean(s[len(prefix):].strip(), MAX_BODY)}")
                    return True
        return False

    mb = (git("merge-base", base, head) or "").strip()
    stat_rows = numstat(base, head)
    for p, _, _, _ in stat_rows:
        if any_match(p, marker_globs):
            data = blob_bytes(head, p)
            if data is None:
                data = blob_bytes(mb, p)
            if data is not None and GENERATED_MARKER.search(
                    b"\n".join(data[:BINARY_SNIFF_BYTES].split(b"\n")[:MARKER_LINES]).decode("utf-8", "replace")):
                generated_marked.add(p)
    kept, binary = [], set()
    for p, n, old, dash in stat_rows:
        if excluded(p):
            continue
        if dash:  # a `-diff` attribute must not hide text; only genuinely binary files cost nothing
            n, is_binary = text_lines_changed(base, head, mb, p, old, is_code(p))
            if is_binary:
                binary.add(p)
        kept.append((p, n, old))
    changed_lines = sum(n for _, n, _ in kept)
    # Hand-written source: anything not explicitly recognised as a test, fixture, snapshot, doc, generated or
    # lock file; unknown extensions and unknown paths are source. Comment-only, blank and whitespace-only
    # lines are not counted (they still count toward the total above).
    counted = [(p, old, n) for p, n, old in kept if p not in binary and not is_test(p) and not non_source(p)]
    source_lines, comment_lines, blank_lines = count_changes(base, head, mb, counted, table, max_bytes)
    f.stats.update(changed_lines=changed_lines, source_lines=source_lines, comment_lines=comment_lines,
                   blank_lines=blank_lines, changed_files=len(kept), excluded_files=len(stat_rows) - len(kept))

    # size
    problems = []
    source_limit = cfg.get("max_source_lines")
    if source_lines > source_limit:
        problems.append(f"{source_lines} hand-written source lines, limit {source_limit} (comment-only, blank and "
                        f"whitespace-only lines do not count, nor do tests, fixtures, snapshots, docs, generated, "
                        f"lock and vendored files). Split it into smaller pull requests")
    limit = cfg.get("max_changed_lines")
    if changed_lines > limit:
        problems.append(f"{changed_lines} changed lines in total, ceiling {limit} (lockfiles, generated and "
                        f"vendored files excluded). Split it into smaller pull requests")
    files_limit = cfg.get("max_changed_files")
    if files_limit is not None and len(kept) > files_limit:
        problems.append(f"{len(kept)} changed files, limit {files_limit}")
    if problems and not waived("size"):
        for msg in problems:
            f.violation("size", msg)

    # branch age
    if cfg.get("trunk", True):
        times = author_times(base, head)
        if times:
            age_days = (ctx["now"] - min(times)) / 86400
            f.stats["branch_age_days"] = round(age_days, 2)
            max_age = cfg.get("max_branch_age_days")
            route = {"head": ctx["head_ref"], "base": ctx["base_ref"]}
            release = route in cfg["release_routes"] and ctx["head_repo"] and ctx["head_repo"] == ctx["base_repo"]
            if age_days > max_age and release:
                f.skip("branch-age", "a release between the configured long-lived branches")
            elif age_days > max_age and not waived("branch-age"):
                f.violation("branch-age", f"the oldest commit is {age_days:.1f} days old, limit {max_age}. "
                                          f"Merge small and often, or rebase onto the base and split the work")

    # tests with change
    status = [(c, p) for c, p in name_status(base, head)]
    live = [(c, p) for c, p in status if c != "D" and not excluded(p)]
    sources = [p for c, p in live if is_code(p) and not is_test(p) and not no_test_needed(p)]
    test_changed = any(is_test(p) for c, p in live)
    if not test_changed:
        test_changed = any(p.endswith(".rs") and any(RUST_TEST_LINE.match(ln) for ln in added_lines(base, head, p))
                           for p in sources)
    f.stats["source_files"] = len(sources)
    if cfg.get("require_test_change", True) and sources and not test_changed and not waived("tests-with-change"):
        shown = ", ".join(clean(p, 60) for p in sources[:5]) + (", …" if len(sources) > 5 else "")
        f.violation("tests-with-change", f"source changed without a test change: {shown}. Add or update a test, "
                                         f"or add the {waive_labels.get('tests-with-change', 'no-test-needed')} label "
                                         f"and a `{reason_prefix} <why>` line to the body")

    # coverage
    floor = cfg.get("coverage_floor")
    if head_text != base_text:  # the proposed file is judged by the rules the base is judged by
        for problem in proposed_config_problems(head_text):
            f.violation("config", f"{problem}; the checker would reject it once merged")
    head_floor = repo_floor(head_text)
    head_floor_ok = proper_floor(head_floor)
    base_repo = repo_floor(base_text)  # what the base repository file set; an org floor alone is not a repo floor
    if proper_floor(base_repo):
        if not head_floor_ok or head_floor < base_repo:
            f.violation("coverage", f"the coverage floor {base_repo} was lowered or removed; it only ever goes up")
    measured = ctx["coverage"]
    base_measured = ctx["coverage_base"]
    for figure, raw, what in ((measured, ctx["coverage_raw"], "coverage"),
                              (base_measured, ctx["coverage_base_raw"], "base coverage")):
        if raw and figure is None:
            (f.violation if lane == "enforce" else f.note)(
                "coverage", f"the {what} figure is not a number from 0 to 100, so nothing was checked against it")
    if measured is not None:
        f.stats["coverage"] = measured
        if head_floor_ok and head_floor != floor and measured < head_floor:
            f.violation("coverage", f"the proposed coverage floor {head_floor:g}% is above the measured "
                                    f"{measured:g}%; set it at or below the measurement (`ratchet` does)")
        if isinstance(floor, (int, float)) and measured < floor:
            f.violation("coverage", f"coverage {measured:g}% is below the floor {floor:g}%")
        if base_measured is not None and measured < base_measured:
            f.violation("coverage", f"coverage {measured:g}% dropped from {base_measured:g}% on the base")
        if isinstance(floor, (int, float)) and measured > floor + 0.05:
            f.note("coverage", f"coverage {measured:g}% is above the floor {floor:g}%: raise it with "
                               f"`pr_policy.py ratchet --coverage {measured:g}`")
    elif isinstance(floor, (int, float)) and ctx["coverage_raw"] is None:
        f.skip("coverage", f"floor {floor:g}% is set but no coverage figure was supplied")

    # tdd evidence (a note, whatever the lane)
    if cfg.get("tdd_evidence", True) and sources:
        try:
            first_src = first_test = None
            for i, rows in enumerate(commit_touches(base, head)):
                live_rows = [(c, p) for c, p in rows if c != "D" and not excluded(p)]
                if first_src is None and any(is_code(p) and not is_test(p) and not no_test_needed(p)
                                             for c, p in live_rows):
                    first_src = i
                if first_test is None and any(is_test(p) for c, p in live_rows):
                    first_test = i
            if first_src is not None and first_test is not None and first_test > first_src:
                f.note("tdd-evidence", "tests were committed after the source they cover. Weak signal only: "
                                       "write the failing test first (red), then the code (green), then refactor")
        except PolicyError as e:
            f.skip("tdd-evidence", str(e))
    if lane == "enforce":
        for item in f.items:
            rule = item["rule"]
            if item["severity"] == "violation" and rule != "config" and not cfg["enforced_rules"].get(rule):
                item["severity"] = "note"
                item["message"] = f"(not blocking yet) {item['message']}"
    return f


# --- lane, input and output ---------------------------------------------------------

def lane_value(value: object) -> str | None:
    """One lane setting: None when unset (empty), the lane when it is one of the three, and an error otherwise.
    A typo must fail, never quietly mean off."""
    v = str(value or "").strip().lower()
    if v == "":
        return None
    if v not in LANES:
        raise PolicyError(f"the lane {clean(value, 40)!r} is not off, advisory or enforce")
    return v


def effective_lane(*values: object) -> str:
    found = [v for v in (lane_value(x) for x in values) if v]
    return max(found, key=LANES.index) if found else "off"


def parse_labels(raw: str | None) -> set[str]:
    if not raw:
        return set()
    raw = raw.strip()
    try:
        data = json.loads(raw)
        if isinstance(data, list):
            return {str(x).lower() for x in data if isinstance(x, str)}
        return set()
    except ValueError:
        if raw.startswith(("[", "{")):
            return set()
        return {x.strip().lower() for x in raw.split(",") if x.strip()}


def md_inert(text: str) -> str:
    """Make text render as plain text in markdown: no links, images, code, emphasis or HTML."""
    out = []
    for c in text:
        if c == "&":
            out.append("&amp;")
        elif c == "<":
            out.append("&lt;")
        elif c == ">":
            out.append("&gt;")
        elif c in "\\`*_{}[]()#+!|~":
            out.append("\\" + c)
        else:
            out.append(c)
    return "".join(out)


def emit(findings: Findings, lane: str, as_json: bool, effective: str) -> None:
    gha = os.environ.get("GITHUB_ACTIONS") == "true"
    lines = []
    for item in findings.items:
        is_violation = item["severity"] == "violation"
        tag = "advisory" if lane == "advisory" or not is_violation else "enforce"
        msg = clean(item["message"], 300)
        lines.append(f"pr-policy [{tag}] {item['rule']}: {msg}")
        if gha:
            cmd = "notice" if not is_violation else ("error" if lane == "enforce" else "warning")
            print(f"::{cmd} title=pr-policy {item['rule']}::{msg}")
    for w in findings.waived:
        lines.append(f"pr-policy [waived] {w['rule']}: {clean(w['why'], MAX_BODY)}")
    for s in findings.skipped:
        lines.append(f"pr-policy [skipped] {s['rule']}: {clean(s['why'], 200)}")
    if not findings.items and not findings.waived:
        lines.append("pr-policy: clean")
    for ln in lines:
        print(ln)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        try:
            with open(summary, "a", encoding="utf-8") as fh:
                fh.write(f"### PR policy ({lane})\n\n")
                for ln in lines:
                    fh.write(f"- {md_inert(ln)}\n")
        except OSError:
            pass
    if as_json:
        print(json.dumps({"lane": lane, "effective_lane": effective, "findings": findings.items,
                          "waived": findings.waived, "skipped": findings.skipped, "stats": findings.stats}))


class Parser(argparse.ArgumentParser):
    def error(self, message):  # never print usage and exit(2) from inside argparse
        raise PolicyError(f"bad arguments: {clean(message, 120)}")


def build_parser() -> Parser:
    p = Parser(prog="pr_policy.py", description=__doc__.split("\n\n")[0], add_help=True, exit_on_error=False)
    sub = p.add_subparsers(dest="cmd")
    c = sub.add_parser("check", help="run the checks on base...head")
    c.add_argument("--base")
    c.add_argument("--head")
    c.add_argument("--lane", action="append")
    c.add_argument("--lane-var", dest="lane_var", action="append")
    c.add_argument("--limits", default=DEFAULT_LIMITS)
    c.add_argument("--head-ref", dest="head_ref")
    c.add_argument("--author")
    c.add_argument("--labels")
    c.add_argument("--body-file", dest="body_file")
    c.add_argument("--coverage")
    c.add_argument("--coverage-base", dest="coverage_base")
    c.add_argument("--now")
    c.add_argument("--json", action="store_true")
    r = sub.add_parser("ratchet", help="raise coverage_floor in the repo config, never lower it")
    r.add_argument("--coverage", required=True)
    r.add_argument("--config", default=REPO_CONFIG)
    return p


def cmd_ratchet(args) -> int:
    v = parse_number(args.coverage)
    if v is None:
        raise PolicyError("coverage must be a number from 0 to 100")
    new = floor_down(v)
    data: dict = {}
    if os.path.exists(args.config):
        with open(args.config, encoding="utf-8") as fh:
            data = json.load(fh)
    if not isinstance(data, dict):
        raise PolicyError(f"{args.config} is not a JSON object; ratchet will not overwrite it")
    if "coverage_floor" in data and not proper_floor(data["coverage_floor"]):
        raise PolicyError(f"{args.config} has a coverage_floor that is not a number from 0 to 100; "
                          f"ratchet will not overwrite it")
    old = data.get("coverage_floor")
    if proper_floor(old) and old >= new:
        print(f"pr-policy: coverage floor unchanged at {old:g}%")
        return 0
    data["coverage_floor"] = new
    os.makedirs(os.path.dirname(os.path.abspath(args.config)), exist_ok=True)
    with open(args.config, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")
    print(f"pr-policy: coverage floor raised to {new:g}%")
    return 0


def lenient_lane(argv: list[str], env) -> str:
    """The lane, found without the parser, for arguments that do not parse: any `--la...` option (abbreviations
    and `=` forms included) and the environment. Returns "enforce" when an enforce lane or anything that is not
    a lane name was given (a failed parse must not pass an enforced check), else "advisory" or "off"."""
    found = [env.get("PR_POLICY_LANE"), env.get("PR_POLICY_LANE_VAR")]
    for i, a in enumerate(argv):
        if a.startswith("--la"):
            if "=" in a:
                found.append(a.split("=", 1)[1])
            elif i + 1 < len(argv):
                found.append(argv[i + 1])
    values = [str(v or "").strip().lower() for v in found]
    if any(v and v not in LANES for v in values):
        return "enforce"
    return max((v for v in values if v), key=LANES.index, default="off")


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    env = os.environ
    # Arguments are parsed with the real parser before anything else, with no git call and no file read, so
    # the off lane is decided from exactly what the checks would see.
    try:
        args = build_parser().parse_args(argv)
    except Exception as e:  # argparse raises its own error types; none may become a traceback
        is_check = bool(argv) and argv[0] == "check"
        msg = f"pr-policy: could not run the checks: {clean(e, 200)}"
        print(msg, file=sys.stderr)
        if is_check and lenient_lane(argv, env) != "enforce":
            return 0
        return 2
    if args.cmd == "ratchet":
        try:
            return cmd_ratchet(args)
        except Exception as e:  # ratchet has no lane: it never passes quietly
            print(f"pr-policy: could not run the ratchet: {clean(e, 200)}", file=sys.stderr)
            return 2
    if args.cmd != "check":
        print("pr-policy: could not run the checks: expected a command: check or ratchet", file=sys.stderr)
        return 2
    try:
        effective = effective_lane(*(args.lane or [env.get("PR_POLICY_LANE")]),
                                   *(args.lane_var or [env.get("PR_POLICY_LANE_VAR")]))
    except PolicyError as e:
        print(f"pr-policy: could not run the checks: {clean(e, 200)}", file=sys.stderr)
        return 2
    if effective == "off":
        print(json.dumps({"lane": "off", "effective_lane": "off", "findings": [], "waived": [],
                          "skipped": [], "stats": {}}) if args.json else "pr-policy: lane is off; nothing to do")
        return 0
    try:
        base = safe_rev(args.base or "", "--base")
        head = safe_rev(args.head or "", "--head")
        body = ""
        if args.body_file:
            with open(args.body_file, encoding="utf-8", errors="replace") as fh:
                body = fh.read(MAX_BODY)
        else:
            body = env.get("PR_BODY", "")[:MAX_BODY]
        now = float(args.now) if args.now else time.time()
        if not math.isfinite(now):
            raise PolicyError("--now must be a finite number of seconds")
        coverage_raw = args.coverage if args.coverage is not None else env.get("PR_COVERAGE")
        ctx = {
            "base": base, "head": head, "limits": load_limits(args.limits),
            "head_ref": args.head_ref if args.head_ref is not None else env.get("PR_HEAD_REF", ""),
            "author": args.author if args.author is not None else env.get("PR_AUTHOR", ""),
            "lane": effective,
            "labels": parse_labels(args.labels if args.labels is not None else env.get("PR_LABELS")),
            "body": body, "now": now,
            "coverage_raw": coverage_raw, "coverage": parse_number(coverage_raw) if coverage_raw else None,
            "coverage_base": parse_number(args.coverage_base) if args.coverage_base else None,
            "coverage_base_raw": args.coverage_base, "base_ref": env.get("PR_BASE_REF", ""),
            "head_repo": env.get("PR_HEAD_REPO", ""), "base_repo": env.get("PR_BASE_REPO", ""),
        }
        if not coverage_raw:
            ctx["coverage_raw"] = None
        findings = run_checks(ctx)
    except Exception as e:  # any failure is "could not run", never a traceback
        msg = f"pr-policy: could not run the checks: {clean(e, 200)}"
        print(msg, file=sys.stderr)
        if effective == "advisory" and env.get("GITHUB_ACTIONS") == "true":
            print(f"::warning title=pr-policy could not run::{msg}")
        # A broken check must never make an advisory lane red, but must not pass an enforced one.
        return 2 if effective == "enforce" else 0
    emit(findings, effective, args.json, effective)
    if effective == "enforce" and any(i["severity"] == "violation" for i in findings.items):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
