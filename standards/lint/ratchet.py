#!/usr/bin/env python3
# ruff: noqa: E501, EXE001, FURB167, RUF100, TRY004  # reason: managed file, linted in the standards
# fmt: off
"""A per-rule count ratchet: the number of findings of a rule may fall, never rise.

Standard library only (Python 3.11+). It is how WARN-level rules (complexity,
nesting, length) are measured: the tool reports them, this script compares the
counts with a committed baseline file and fails when a count goes up or a rule
appears that the baseline does not hold.

    ruff check --config ruff-ratchet.toml --output-format json --exit-zero . \
        | ratchet.py --format ruff --baseline ratchet-baseline.json
    ratchet.py --format ruff --baseline ratchet-baseline.json --update < report.json

The baseline is a JSON object of rule name to count. `--update` lowers counts
to today's numbers and drops rules that reached zero. It never raises one: if
any count rose or a new rule appeared, `--update` writes nothing at all, so a
baseline is never half-updated. It refuses to create a baseline that is missing
unless `--init` is given (the first run in a repo records what is there, once,
in a reviewed commit).

Input is checked before anything is counted. Empty standard input, output that
is not the shape the format needs, and a clippy run without its
successful `build-finished` line are all usage errors (exit 2): a tool that crashed
or was missing must never read as zero findings. Nor may a file the tool could not
read or parse, which hides every other finding in it: a ruff finding with no code (or
`invalid-syntax`, `E902`), a failed cargo build, and golangci-lint's `typecheck`
issues or report error are input errors too. The command that feeds this script
must also stop when the tool exits non-zero; see the repo's commands.toml.

Exit codes: 0 no count rose, 1 a count rose or a new rule appeared, 2 usage or
input error.

Formats read from standard input: `ruff` (a JSON array of findings with a
`code`), `clippy` (cargo's JSON message lines, `--message-format json`),
`golangci` (golangci-lint's JSON report) and `counts` (a JSON object of
rule to count). For clippy, `--level warning` counts only warnings.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path
from typing import Any


def need_input(text: str) -> str:
    """Empty input is an error: it is what a missing or crashed tool leaves behind."""
    if not text.strip():
        raise ValueError("no input on standard input (the tool crashed or is missing?)")
    return text


# Ruff's codes for a file it could not parse or read. Older releases give no code at all.
RUFF_NOT_LINTED = {"invalid-syntax", "E902"}


def ruff_code(item: dict[str, Any]) -> str:
    code = item.get("code")
    if not isinstance(code, str) or not code or code in RUFF_NOT_LINTED:
        where = item.get("filename", "?")
        raise ValueError(f"ruff could not lint {where}: {item.get('message', 'no rule code')}")
    return code


def count_ruff(text: str) -> Counter[str]:
    data = json.loads(need_input(text))
    if not isinstance(data, list) or not all(isinstance(item, dict) for item in data):
        raise ValueError("ruff output must be a JSON array of findings")
    return Counter(ruff_code(item) for item in data)


def out(text: str) -> None:
    sys.stdout.write(text)


def err(text: str) -> None:
    sys.stderr.write(text + "\n")


def parse_json_line(line: str) -> dict[str, Any] | None:
    """One line of cargo output: a JSON object, or None for anything else."""
    if not line.startswith("{"):
        return None
    try:
        data = json.loads(line)
    except json.JSONDecodeError:
        return None
    return data if isinstance(data, dict) else None


def count_clippy(text: str, level: str | None = None) -> Counter[str]:
    seen: set[tuple[str, str, int, int]] = set()
    counts: Counter[str] = Counter()
    finished = False
    for line in need_input(text).splitlines():
        msg = parse_json_line(line.strip())
        if msg is None:
            continue
        if msg.get("reason") == "build-finished":
            if msg.get("success") is not True:
                raise ValueError("cargo build failed: the findings are incomplete")
            finished = True
        if msg.get("reason") != "compiler-message":
            continue
        body = msg.get("message", {})
        if level is not None and body.get("level") != level:
            continue
        code = (body.get("code") or {}).get("code")
        spans = [s for s in body.get("spans", []) if s.get("is_primary")]
        if not code or not spans:
            continue
        span = spans[0]
        # cargo repeats a finding for each target that compiles the same file
        key = (code, span["file_name"], span["line_start"], span["column_start"])
        if key not in seen:
            seen.add(key)
            counts[code] += 1
    if not finished:
        raise ValueError("clippy output has no build-finished line: cargo did not finish")
    return counts


def count_golangci(text: str) -> Counter[str]:
    data = json.loads(need_input(text))
    if not isinstance(data, dict) or "Issues" not in data:
        raise ValueError("golangci-lint output must be its JSON report with an Issues key")
    error = (data.get("Report") or {}).get("Error")
    if error:
        raise ValueError(f"golangci-lint reported an error: {error}")
    linters = [i.get("FromLinter") for i in (data["Issues"] or [])]
    if not all(linters) or "typecheck" in linters:
        raise ValueError("golangci-lint could not check the code (typecheck, or no linter named)")
    return Counter(linters)


def is_count(value: object) -> bool:
    """A whole number of findings: not negative, not a fraction and not true or false."""
    return type(value) is int and value >= 0


def count_counts(text: str) -> Counter[str]:
    data = json.loads(need_input(text))
    if not isinstance(data, dict):
        raise ValueError("counts input must be a JSON object of rule to count")
    if not all(is_count(v) for v in data.values()):
        raise ValueError("counts input must hold non-negative whole numbers")
    return Counter(data)


FORMATS = {
    "ruff": count_ruff,
    "clippy": count_clippy,
    "golangci": count_golangci,
    "counts": count_counts,
}


def compare(current: Counter[str], baseline: dict[str, int]) -> tuple[list[str], list[str]]:
    """Return (rises, falls) as printable lines."""
    rises: list[str] = []
    falls: list[str] = []
    for rule in sorted(set(current) | set(baseline)):
        now, before = current.get(rule, 0), baseline.get(rule, 0)
        if now > before:
            rises.append(f"{rule}: {before} -> {now}")
        elif now < before:
            falls.append(f"{rule}: {before} -> {now}")
    return rises, falls


def load_baseline(path: Path) -> dict[str, int] | None:
    if not path.exists():
        return None
    data: Any = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not all(is_count(v) for v in data.values()):
        raise ValueError(f"{path} must be a JSON object of rule to a non-negative count")
    return data


def write_baseline(path: Path, counts: dict[str, int]) -> None:
    kept = {k: v for k, v in sorted(counts.items()) if v > 0}
    path.write_text(json.dumps(kept, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def update(
    path: Path,
    *,
    baseline: dict[str, int],
    current: Counter[str],
    rises: list[str],
    falls: list[str],
) -> int:
    """Lower the baseline, all or nothing: any rise writes nothing."""
    if rises:
        for line in rises:
            err(f"ratchet: RISE {line}")
        err("ratchet: nothing written: fix the rises, then run --update again")
        return 1
    lowered = {rule: min(baseline.get(rule, 0), current.get(rule, 0)) for rule in baseline}
    write_baseline(path, lowered)
    for line in falls:
        out(f"ratchet: lowered {line}\n")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("--format", choices=sorted(FORMATS), required=True)
    ap.add_argument("--baseline", type=Path, required=True)
    ap.add_argument(
        "--level",
        help="clippy only: count findings of this level (for example warning); a passing repo "
        "has no others, because the blocking command already denies them",
    )
    ap.add_argument("--update", action="store_true", help="lower the baseline to today's counts")
    ap.add_argument("--init", action="store_true", help="with --update: create a missing baseline")
    args = ap.parse_args(argv)

    if args.level is not None and args.format != "clippy":
        err("ratchet: --level applies to the clippy format only")
        return 2
    try:
        text = sys.stdin.read()
        current = (
            count_clippy(text, args.level)
            if args.format == "clippy"
            else FORMATS[args.format](text)
        )
        baseline = load_baseline(args.baseline)
    except (ValueError, KeyError, TypeError) as exc:  # JSONDecodeError is a ValueError
        err(f"ratchet: cannot read input: {exc}")
        return 2

    if baseline is None:
        if not (args.update and args.init):
            err(f"ratchet: {args.baseline} is missing; record it once with --update --init")
            return 2
        write_baseline(args.baseline, dict(current))
        out(f"ratchet: recorded {sum(current.values())} findings in {len(current)} rules\n")
        return 0

    rises, falls = compare(current, baseline)
    if args.update:
        return update(
            args.baseline, baseline=baseline, current=current, rises=rises, falls=falls
        )
    for line in rises:
        err(f"ratchet: RISE {line}")
    for line in falls:
        out(f"ratchet: fell {line} (run with --update to lock it in)\n")
    return 1 if rises else 0


if __name__ == "__main__":
    sys.exit(main())
