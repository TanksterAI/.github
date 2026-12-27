#!/usr/bin/env python3
# ruff: noqa: E501, EXE001, FURB167, RUF100, TRY004  # reason: managed file, linted in the standards
# fmt: off
"""Fail when `unsafe` appears in a file the allow-list does not name.

Standard library only. Reads, on standard input, the JSON that ast-grep prints
for the unsafe rule (the unsafe-allowlist command in commands.toml filters and
pipes it) and the allow-list file named on the command line.

Each allow-list line is `path  # reason`. A line with no reason, a path that
holds no unsafe code any more, and unsafe code in an unlisted file are all
failures: the list can only name what is there and say why. A missing file is
an empty list. Exit codes: 0 fine, 1 a rule broken, 2 usage or input error.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ARGS = 2  # the program name and the allow-list file


def norm(path: str) -> str:
    path = path.replace("\\", "/")
    while path.startswith("./"):
        path = path[2:]
    return path


def read_allowlist(path: Path) -> tuple[dict[str, str], list[str]]:
    entries: dict[str, str] = {}
    problems: list[str] = []
    if not path.is_file():
        return entries, problems
    for number, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        name, _, reason = line.partition("#")
        if not reason.strip():
            problems.append(f"{path}:{number}: {name.strip()} has no reason after '#'")
        if norm(name.strip()) in entries:
            problems.append(f"{path}:{number}: {name.strip()} is listed twice")
        entries[norm(name.strip())] = reason.strip()
    return entries, problems


def files_with_unsafe(report: str) -> set[str]:
    # A finished scan prints at least "[]": nothing at all means it did not run.
    findings = json.loads(report)
    return {norm(item["file"]) for item in findings}


def main(argv: list[str]) -> int:
    if len(argv) != ARGS:
        sys.stderr.write("usage: unsafe-allowlist.py ALLOWLIST < ast-grep-json\n")
        return 2
    try:
        found = files_with_unsafe(sys.stdin.read())
    except (ValueError, KeyError, TypeError) as exc:
        sys.stderr.write(f"unsafe-allowlist: cannot read the ast-grep report: {exc}\n")
        return 2
    allowed, problems = read_allowlist(Path(argv[1]))
    listed = set(allowed)
    unlisted = sorted(found - listed)
    problems += [f"{name}: unsafe code, but not in the allow-list" for name in unlisted]
    stale = sorted(listed - found)
    problems += [f"{name}: in the allow-list, but holds no unsafe code" for name in stale]
    for problem in problems:
        sys.stderr.write(f"unsafe-allowlist: {problem}\n")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
