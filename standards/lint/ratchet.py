#!/usr/bin/env python3
"""A per-rule count ratchet: the number of findings of a rule may fall, never rise.

Standard library only (Python 3.11+). It is how WARN-level rules (complexity,
nesting, length) are measured: the tool reports them, this script compares the
counts with a committed baseline file and fails when a count goes up or a rule
appears that the baseline does not hold.

    ruff check --config ruff-ratchet.toml --output-format json --exit-zero . \
        | ratchet.py --format ruff --baseline ratchet-baseline.json
    ratchet.py --format ruff --baseline ratchet-baseline.json --update < report.json

The baseline is a JSON object of rule name to count. `--update` lowers counts
to today's numbers and drops rules that reached zero; it never raises one, and
it refuses to create a baseline that is missing unless `--init` is given (the
first run in a repo records what is there, once, in a reviewed commit).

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


def count_ruff(text: str) -> Counter[str]:
    data = json.loads(text or "[]")
    return Counter(item["code"] for item in data if item.get("code"))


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
    for line in text.splitlines():
        msg = parse_json_line(line.strip())
        if msg is None or msg.get("reason") != "compiler-message":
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
    return counts


def count_golangci(text: str) -> Counter[str]:
    data = json.loads(text or "{}")
    return Counter(i["FromLinter"] for i in (data.get("Issues") or []) if i.get("FromLinter"))


def count_counts(text: str) -> Counter[str]:
    return Counter({k: int(v) for k, v in json.loads(text or "{}").items()})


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
    if not isinstance(data, dict) or not all(isinstance(v, int) and v >= 0 for v in data.values()):
        raise ValueError(f"{path} must be a JSON object of rule to a non-negative count")
    return data


def write_baseline(path: Path, counts: dict[str, int]) -> None:
    kept = {k: v for k, v in sorted(counts.items()) if v > 0}
    path.write_text(json.dumps(kept, indent=2, sort_keys=True) + "\n", encoding="utf-8")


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

    try:
        text = sys.stdin.read()
        if args.level is not None and args.format != "clippy":
            err("ratchet: --level applies to the clippy format only")
            return 2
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
        lowered = {rule: min(baseline.get(rule, 0), current.get(rule, 0)) for rule in baseline}
        write_baseline(args.baseline, lowered)
        for line in falls:
            out(f"ratchet: lowered {line}\n")
        for line in rises:
            err(f"ratchet: NOT raised {line}")
        return 1 if rises else 0
    for line in rises:
        err(f"ratchet: RISE {line}")
    for line in falls:
        out(f"ratchet: fell {line} (run with --update to lock it in)\n")
    return 1 if rises else 0


if __name__ == "__main__":
    sys.exit(main())
