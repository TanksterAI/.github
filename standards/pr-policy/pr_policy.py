#!/usr/bin/env python3
"""Trunk-based development and XP checks on a pull request, from git alone.

Plain standard library: no install, no network, no model. The same file runs
locally (`python3 standards/pr-policy/pr_policy.py check --base origin/main
--head HEAD --lane advisory`) and in the reusable workflow
.github/workflows/pr-policy.yml, so "it passes here" means it passes there.

The checks (limits live in limits.json; a repository overrides them in
.github/pr-policy.json, read from the BASE commit so a pull request cannot
loosen the bar it is judged by):

  size               hand-written source lines at most max_source_lines, and every
                     changed line at most the max_changed_lines ceiling. Files under
                     `exclude` count for neither; files matching a `non_source` glob (tests,
                     fixtures, snapshots, docs, generated, lockfiles) count for the ceiling
                     only; anything unrecognised is source
  branch-age         oldest commit on the branch at most max_branch_age_days
                     old (limit in limits.json), by author date, so a rebase does not
                     reset it
  tests-with-change  a change to source code changes a test file too
  coverage           measured coverage is not below the repo's floor, and not
                     below the base's measurement; the floor itself only ever
                     rises (`ratchet` raises it, never lowers it)
  tdd-evidence       a weak signal: tests committed before or with the source.
                     Only ever a note; it never fails any lane.

Lane (off | advisory | enforce): `off` does nothing at all, not even a git
call. `advisory` reports everything and exits 0. `enforce` exits 1 on any
violation (2 if the checks themselves could not run). The lane is the stricter
of --lane and --lane-var (the org variable); anything unrecognised means off.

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
MAX_TDD_COMMITS = 200

# Copied from .github/actions/verification/verify.py (not imported: that file is
# high-risk and this one must run alone). Keep the two in step by eye.
DOC_EXT = re.compile(r"\.(md|mdx|rst|txt|adoc)$", re.IGNORECASE)
TEST_PATH = re.compile(
    r"(^|/)(tests?|__tests__|spec|specs|e2e|cypress|test[-_]?utils?|test[-_]?helpers?|testing)/"
    r"|(^|/)[^/]*\.(test|spec|e2e-spec|cy)\.[^/]+$"
    r"|(^|/)test_[^/]*\.py$|(^|/)[^/]*_test\.(py|go|rs)$|(^|/)tests\.py$"
    r"|(^|/)conftest\.py$",
    re.IGNORECASE,
)
RUST_TEST_LINE = re.compile(r"^\+\s*#\[\s*(?:cfg\s*\(\s*test\s*\)|(?:\w+::)*test\b)")
SAFE_REV = re.compile(r"^(?!-)[A-Za-z0-9][A-Za-z0-9._/@^~{}-]{0,199}$")

# Keys a repository's .github/pr-policy.json may set, with their types.
CONFIG_TYPES = {
    "max_changed_lines": (int,), "max_source_lines": (int,), "max_changed_files": (int, type(None)), "max_branch_age_days": (int, float),
    "require_test_change": (bool,), "tdd_evidence": (bool,), "trunk": (bool,),
    "coverage_floor": (int, float, type(None)), "extra_exclude": (list,), "exempt_authors": (list,),
}



# Limits a repository may only tighten: a value above the org's is ignored, with a note.
TIGHTEN_ONLY = ("max_changed_lines", "max_source_lines", "max_changed_files", "max_branch_age_days")


class PolicyError(Exception):
    pass


def is_test(path: str) -> bool:
    return bool(TEST_PATH.search(path)) and not DOC_EXT.search(path)


def clean(text: object, limit: int = 80) -> str:
    """Printable, single-line, short: safe to put in a log or a workflow command."""
    s = re.sub(r"[^\x20-\x7e]", "?", str(text))
    return s if len(s) <= limit else s[: limit - 1] + "…"


INVISIBLE_CATEGORIES = ("Cc", "Cf", "Zs", "Zl", "Zp")


def meaningful(text: str) -> str:
    """The text with control, format (zero-width), separator and whitespace characters removed."""
    return "".join(c for c in text if unicodedata.category(c) not in INVISIBLE_CATEGORIES and not c.isspace())


def strip_hidden(body: str) -> str:
    """The pull request body without what a reviewer does not read as prose: fenced code blocks
    (an unterminated one runs to the end), HTML comments (an unterminated one too) and
    lines indented four spaces or a tab."""
    kept, fence = [], None
    for line in body.splitlines():
        m = re.match(r" {0,3}(`{3,}|~{3,})", line)
        if fence is None:
            if m:
                fence = m.group(1)[0]
                continue
            kept.append(line)
        elif m and m.group(1)[0] == fence:
            fence = None
    text = "\n".join(kept)
    text = re.sub(r"<!--.*?(?:-->|\Z)", "", text, flags=re.DOTALL)
    return "\n".join(ln for ln in text.splitlines() if not ln.startswith(("    ", "\t")))


def waiver_reason(body: str, prefix: str, min_chars: int, placeholders: set[str],
                  min_distinct: int = 1) -> tuple[str | None, str]:
    """The first usable `waiver-reason: <text>` line of a pull request body, or (None, why not).
    Usable: at least min_chars meaningful characters (measured on the original text, so zero-width and
    other invisible characters do not count), at least min_distinct different ones, not one repeated
    word, and not a template placeholder (`<reason>`, `TODO`, ...). Lines inside code fences, HTML
    comments and indented blocks are ignored. The text is data; callers print it only through clean()."""
    problem = "no waiver-reason line"
    for line in strip_hidden(body).splitlines():
        s = line.strip()
        if not s.lower().startswith(prefix.lower()):
            continue
        raw = s[len(prefix):].strip()
        text = clean(raw, 300)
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
    a slash (or a leading one) is anchored at the root, `*` stays inside one segment and `**` crosses them."""
    is_dir = pattern.endswith("/")
    body = pattern.rstrip("/").lstrip("/")
    anchored = "/" in body or pattern.startswith("/")
    out, i = [], 0
    while i < len(body):
        c = body[i]
        if body.startswith("**", i):
            out.append(".*")
            i += 2
            if body.startswith("/", i):
                i += 1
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
    head = "^" if anchored else "(?:^|.*/)"
    tail = "(?:/.*)?$" if is_dir else "$"
    return re.compile(head + core + tail)


def any_match(path: str, patterns: list[re.Pattern]) -> bool:
    return any(p.search(path) for p in patterns)


# --- git ----------------------------------------------------------------------

def git(*args: str, ok_missing: bool = False, cwd: str | None = None) -> str | None:
    p = subprocess.run(["git", "--literal-pathspecs", *args], capture_output=True, text=True, check=False,
                       encoding="utf-8", errors="replace", cwd=cwd)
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


def numstat(base: str, head: str) -> list[tuple[str, int]]:
    """(path, added+deleted) for each file; binary files count 0."""
    out = git("diff", *DIFF_FLAGS, "--numstat", "-z", "-M", f"{base}...{head}") or ""
    parts = out.split("\0")
    rows, i = [], 0
    while i < len(parts) and parts[i]:
        a, d, path = parts[i].split("\t", 2)
        if path == "":  # rename: the next two fields are old and new
            path = parts[i + 2]
            i += 3
        else:
            i += 1
        n = 0 if a == "-" or d == "-" else int(a) + int(d)
        rows.append((path, n))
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
    return [ln for ln in out.splitlines() if ln.startswith("+") and not ln.startswith("+++")]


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


def file_at(rev: str, path: str) -> str | None:
    return git("cat-file", "blob", f"{rev}:{path}", ok_missing=True)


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


def merge_repo_config(limits: dict, text: str | None, findings: "Findings") -> dict:
    cfg = dict(limits)
    cfg["exclude_globs"] = [g for group in limits.get("exclude", {}).values() for g in group]
    cfg["non_source_globs"] = [g for group in limits.get("non_source", {}).values() for g in group]
    if text is None:
        return cfg
    try:
        repo = json.loads(text)
        if not isinstance(repo, dict):
            raise ValueError("not an object")
    except ValueError:
        findings.note("config", f"{REPO_CONFIG} on the base commit is not valid JSON; the org defaults apply")
        return cfg
    for key, value in repo.items():
        if key.startswith("_"):
            continue
        kinds = CONFIG_TYPES.get(key)
        if kinds is None:
            raise PolicyError(f"{REPO_CONFIG} on the base commit has an unknown key: {clean(key, 40)}")
        if not isinstance(value, kinds) or (isinstance(value, bool) and bool not in kinds):
            raise PolicyError(f"{REPO_CONFIG} on the base commit has a malformed value for {clean(key, 40)}")
        if key == "extra_exclude":
            cfg["exclude_globs"] = cfg["exclude_globs"] + [g for g in value if isinstance(g, str)]
        elif key == "exempt_authors":
            cfg[key] = list(limits.get(key, [])) + [g for g in value if isinstance(g, str)]
        elif key in TIGHTEN_ONLY:
            org = limits.get(key)
            if isinstance(org, (int, float)) and not isinstance(org, bool) and (
                    not isinstance(value, (int, float)) or isinstance(value, bool) or value > org):
                findings.note("config", f"{REPO_CONFIG} sets {key} above the org limit; a repository may only "
                                        f"tighten it, so the org value applies")
            else:
                cfg[key] = value
        else:
            cfg[key] = value
    return cfg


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
    cfg = merge_repo_config(ctx["limits"], file_at(base, REPO_CONFIG), f)
    excludes = [glob_re(g) for g in cfg["exclude_globs"]]
    non_source = [glob_re(g) for g in cfg["non_source_globs"]]
    no_test_needed = non_source + [glob_re(g) for g in cfg.get("tests_exempt", [])]
    exts = tuple(cfg.get("source_extensions", []))
    labels = ctx["labels"]
    waive_labels = cfg.get("waive_labels", {})

    exempt_why = None
    if ctx["author"] and ctx["author"] in cfg.get("exempt_authors", []):
        exempt_why = "author is on the exempt list"
    if exempt_why:
        f.skip("all", exempt_why)
        return f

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
                f.waive(rule, f"label {label}; reason: {clean(reason, 200)}")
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
            for line in strip_hidden(ctx["body"]).splitlines():
                s = line.strip()
                if s.lower().startswith(prefix.lower()) and s[len(prefix):].strip():
                    if lane == "enforce":
                        f.note(rule, f"a `{prefix}` body line is ignored in enforce; use the label plus "
                                     f"`{reason_prefix}`")
                        return False
                    f.waive(rule, f"body line (advisory only); reason: {clean(s[len(prefix):].strip(), 200)}")
                    return True
        return False

    stat_rows = numstat(base, head)
    kept = [(p, n) for p, n in stat_rows if not any_match(p, excludes)]
    changed_lines = sum(n for _, n in kept)
    # Hand-written source: anything not explicitly recognised as a test, fixture, snapshot, doc, generated or
    # lock file. Unknown extensions and unknown paths are source.
    source_lines = sum(n for p, n in kept if not is_test(p) and not any_match(p, non_source))
    f.stats.update(changed_lines=changed_lines, source_lines=source_lines, changed_files=len(kept),
                   excluded_files=len(stat_rows) - len(kept))

    # size
    problems = []
    source_limit = cfg.get("max_source_lines")
    if isinstance(source_limit, int) and source_lines > source_limit:
        problems.append(f"{source_lines} hand-written source lines, limit {source_limit} (tests, fixtures, "
                        f"snapshots, docs, generated, lock and vendored files do not count). Split it into "
                        f"smaller pull requests")
    limit = cfg.get("max_changed_lines")
    if isinstance(limit, int) and changed_lines > limit:
        problems.append(f"{changed_lines} changed lines in total, ceiling {limit} (lockfiles, generated and "
                        f"vendored files excluded). Split it into smaller pull requests")
    files_limit = cfg.get("max_changed_files")
    if isinstance(files_limit, int) and len(kept) > files_limit:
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
            if isinstance(max_age, (int, float)) and age_days > max_age:
                f.violation("branch-age", f"the oldest commit is {age_days:.1f} days old, limit {max_age}. "
                                          f"Merge small and often, or rebase onto the base and split the work")

    # tests with change
    status = [(c, p) for c, p in name_status(base, head)]
    live = [(c, p) for c, p in status if c != "D" and not any_match(p, excludes)]
    sources = [p for c, p in live if p.endswith(exts) and not is_test(p) and not any_match(p, no_test_needed)]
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
    head_floor = None
    head_text = file_at(head, REPO_CONFIG)
    try:
        head_floor = json.loads(head_text).get("coverage_floor") if head_text else None
    except (ValueError, AttributeError):
        head_floor = None
    if isinstance(floor, (int, float)) and not isinstance(floor, bool):
        if not isinstance(head_floor, (int, float)) or head_floor < floor:
            f.violation("coverage", f"the coverage floor {floor} was lowered or removed; it only ever goes up")
    measured = ctx["coverage"]
    base_measured = ctx["coverage_base"]
    if measured is None and ctx["coverage_raw"] is not None:
        f.note("coverage", "the coverage figure was not a number from 0 to 100; ignored")
    if measured is not None:
        f.stats["coverage"] = measured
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
                live_rows = [(c, p) for c, p in rows if c != "D" and not any_match(p, excludes)]
                if first_src is None and any(p.endswith(exts) and not is_test(p) and not any_match(p, no_test_needed)
                                             for c, p in live_rows):
                    first_src = i
                if first_test is None and any(is_test(p) for c, p in live_rows):
                    first_test = i
            if first_src is not None and first_test is not None and first_test > first_src:
                f.note("tdd-evidence", "tests were committed after the source they cover. Weak signal only: "
                                       "write the failing test first (red), then the code (green), then refactor")
        except PolicyError as e:
            f.skip("tdd-evidence", str(e))
    return f


# --- lane, input and output ---------------------------------------------------------

def norm_lane(value: object) -> str:
    v = str(value or "").strip().lower()
    return v if v in LANES else "off"


def effective_lane(*values: object) -> str:
    return max((norm_lane(v) for v in values), key=LANES.index)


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
        lines.append(f"pr-policy [waived] {w['rule']}: {clean(w['why'])}")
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
    c.add_argument("--lane")
    c.add_argument("--lane-var", dest="lane_var")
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
    old = data.get("coverage_floor")
    if isinstance(old, (int, float)) and old >= new:
        print(f"pr-policy: coverage floor unchanged at {old:g}%")
        return 0
    data["coverage_floor"] = new
    os.makedirs(os.path.dirname(os.path.abspath(args.config)), exist_ok=True)
    with open(args.config, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")
    print(f"pr-policy: coverage floor raised to {new:g}%")
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    env = os.environ
    # The off lane is decided before anything else is parsed or run.
    pre = {"lane": env.get("PR_POLICY_LANE"), "lane_var": env.get("PR_POLICY_LANE_VAR")}
    for i, a in enumerate(argv):
        for key, flag in (("lane", "--lane"), ("lane_var", "--lane-var")):
            if a == flag and i + 1 < len(argv):
                pre[key] = argv[i + 1]
            elif a.startswith(flag + "="):
                pre[key] = a.split("=", 1)[1]
    lane_in = pre["lane"]
    is_check = bool(argv) and argv[0] == "check"
    effective = effective_lane(pre["lane"], pre["lane_var"])
    if is_check and effective == "off":
        print(json.dumps({"lane": norm_lane(lane_in), "effective_lane": "off", "findings": [], "waived": [],
                          "skipped": [], "stats": {}}) if "--json" in argv else "pr-policy: lane is off; nothing to do")
        return 0
    try:
        args = build_parser().parse_args(argv)
        if args.cmd == "ratchet":
            return cmd_ratchet(args)
        if args.cmd != "check":
            raise PolicyError("expected a command: check or ratchet")
        base = safe_rev(args.base or "", "--base")
        head = safe_rev(args.head or "", "--head")
        body = ""
        if args.body_file:
            with open(args.body_file, encoding="utf-8", errors="replace") as fh:
                body = fh.read(70000)
        else:
            body = env.get("PR_BODY", "")[:70000]
        coverage_raw = args.coverage if args.coverage is not None else env.get("PR_COVERAGE")
        ctx = {
            "base": base, "head": head, "limits": load_limits(args.limits),
            "head_ref": args.head_ref if args.head_ref is not None else env.get("PR_HEAD_REF", ""),
            "author": args.author if args.author is not None else env.get("PR_AUTHOR", ""),
            "lane": effective,
            "labels": parse_labels(args.labels if args.labels is not None else env.get("PR_LABELS")),
            "body": body, "now": float(args.now) if args.now else time.time(),
            "coverage_raw": coverage_raw, "coverage": parse_number(coverage_raw) if coverage_raw else None,
            "coverage_base": parse_number(args.coverage_base) if args.coverage_base else None,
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
    emit(findings, effective, "--json" in argv, effective)
    if effective == "enforce" and any(i["severity"] == "violation" for i in findings.items):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
