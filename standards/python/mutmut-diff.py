#!/usr/bin/env python3
"""Generate a diff-scoped mutmut config from `git diff --name-only -z`.

mutmut 3 has no "only the changed files" flag. It reads `only_mutate` (glob
patterns) from `[tool.mutmut]` in pyproject.toml. This script computes that list
from git and puts it into a managed block of the config:

    # >>> mutmut-diff (managed by mutmut-diff.py; keep empty in git)
    only_mutate = []
    # <<< mutmut-diff

Usage (run from the repository root):

    mutmut-diff.py --base origin/main              print the TOML line, change nothing
    mutmut-diff.py --base origin/main --write      fill the block in pyproject.toml
    mutmut-diff.py --restore                       empty the block again
    mutmut-diff.py --base origin/main --run        write, `mutmut run`, report, restore
    mutmut-diff.py --files src/a.py src/b.py       use these names instead of git

Exit codes: 0 done, 1 survivors above --max-survivors (with --run), 2 usage or
config error, 3 nothing to mutate (no changed source file). Exit 3 prints and
writes nothing, because an empty `only_mutate` would mutate everything.

Only Python files under `source_paths` (read from `[tool.mutmut]`, default
`src`) are kept; deleted files, tests and `do_not_mutate` matches are dropped.
Paths are taken relative to the directory the script runs in (`git diff
--relative`), so they match `source_paths` even when `pyproject.toml` is in a
subdirectory of the repository; changes outside that directory are ignored.
`--run` puts back only the managed block, never the rest of the file, so edits
made to the config while mutmut runs are kept.
Needs the Python floor in versions.toml (tomllib) and git. Standard library only.
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import re
import subprocess
import sys
import tomllib
from pathlib import Path

BEGIN = "# >>> mutmut-diff"
END = "# <<< mutmut-diff"
EXIT_USAGE = 2
EXIT_NOTHING = 3
_BLOCK = re.compile(
    rf"(?P<begin>^{re.escape(BEGIN)}[^\n]*\n)(?P<body>.*?)(?P<end>^{re.escape(END)}[^\n]*$)",
    re.S | re.M,
)
_SURVIVORS = re.compile(r"^\s*\S+: survived\s*$", re.M)


def out(text: str, *, end: str = "\n") -> None:
    sys.stdout.write(text + end)


def err(text: str) -> None:
    sys.stderr.write(text + "\n")


def glob_escape(path: str) -> str:
    """Make a literal path safe as an fnmatch pattern ([, * and ? lose their meaning)."""
    return re.sub(r"([*?\[])", r"[\1]", path)


def _norm(path: str) -> str:
    path = path.replace("\\", "/")
    while path.startswith("./"):
        path = path[2:]
    return path.rstrip("/")


def select_files(
    changed: list[str], *, source_paths: list[str], do_not_mutate: list[str]
) -> list[str]:
    """Changed names -> the Python source files mutmut should mutate, sorted, unique."""
    roots = [_norm(p) for p in source_paths]
    out: set[str] = set()
    for raw in changed:
        name = _norm(raw)
        if not name.endswith(".py") or name.endswith("/__init__.py") or name == "__init__.py":
            continue
        if not any(name == r or name.startswith(r + "/") for r in roots):
            continue
        if any(fnmatch.fnmatch(name, pat) for pat in do_not_mutate):
            continue
        out.add(name)
    return sorted(out)


def render_only_mutate(files: list[str]) -> str:
    """The TOML line for the block. Strings are JSON-style quoted, which TOML accepts."""
    items = ", ".join(json.dumps(glob_escape(f)) for f in files)
    return f"only_mutate = [{items}]\n"


def git(*args: str) -> str:
    r = subprocess.run(  # noqa: S603  # reason: fixed argv, no shell
        ["git", *args],  # noqa: S607  # reason: git is found on PATH by design
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if r.returncode != 0:
        err(f"mutmut-diff: git {' '.join(args)} failed: {r.stderr.strip()}")
        raise SystemExit(EXIT_USAGE)
    return r.stdout


def check_base(base: str) -> str:
    """Refuse a base git would read as an option (for example `--output=/tmp/x`)."""
    if not base or base.startswith("-"):
        err(f"mutmut-diff: --base must be a ref, not an option: {base!r}")
        raise SystemExit(EXIT_USAGE)
    return base


def _nul_split(output: str) -> list[str]:
    return [n for n in output.split("\0") if n]


def changed_files(base: str, *, worktree: bool) -> list[str]:
    # ACMR: added, copied, modified, renamed. Deleted files have nothing to mutate.
    # -z: NUL-separated, never quoted, so non-ASCII, quote and newline names survive.
    # --relative: names are relative to the working directory (and limited to it), the
    # same base `source_paths` uses, whether or not pyproject.toml is at the repo root.
    opts = ("--name-only", "-z", "--relative", "--diff-filter=ACMR")
    names = _nul_split(git("diff", *opts, f"{check_base(base)}...HEAD"))
    if worktree:
        names += _nul_split(git("diff", *opts, "HEAD"))
    return names


def read_config(path: Path) -> tuple[list[str], list[str]]:
    if not path.is_file():
        return ["src"], []
    table = tomllib.loads(path.read_text(encoding="utf-8")).get("tool", {}).get("mutmut", {})
    return list(table.get("source_paths", ["src"])), list(table.get("do_not_mutate", []))


def _missing_block(path: Path) -> SystemExit:
    err(f"mutmut-diff: no '{BEGIN}' ... '{END}' block in {path}. "
        "Copy the [tool.mutmut] table from standards/python/pyproject.repo.toml.")
    return SystemExit(EXIT_USAGE)


def read_block(path: Path) -> str:
    """The text between the markers (what `--run` must put back)."""
    text = path.read_text(encoding="utf-8") if path.is_file() else ""
    m = _BLOCK.search(text)
    if not m:
        raise _missing_block(path)
    return m["body"]


def write_block(path: Path, body: str) -> None:
    text = path.read_text(encoding="utf-8") if path.is_file() else ""
    if not _BLOCK.search(text):
        raise _missing_block(path)
    new = _BLOCK.sub(lambda m: m["begin"] + body + m["end"], text, count=1)
    path.write_text(new, encoding="utf-8")


def count_survivors(results_output: str) -> int:
    return len(_SURVIVORS.findall(results_output))


def run_mutmut(config: Path, body: str, *, max_survivors: int | None) -> int:
    # Only the block is saved and put back: the rest of the file may be edited by the
    # user while mutmut runs, and a whole-file restore would undo those edits.
    original = read_block(config)
    try:
        write_block(config, body)
        run = subprocess.run([sys.executable, "-m", "mutmut", "run"], check=False)
        if run.returncode != 0:
            err(f"mutmut-diff: mutmut run exited {run.returncode}")
            return run.returncode
        res = subprocess.run(
            [sys.executable, "-m", "mutmut", "results"],
            capture_output=True,
            text=True,
            check=False,
        )
        out(res.stdout, end="")
        survivors = count_survivors(res.stdout)
        out(f"mutmut-diff: survivors: {survivors}")
        if max_survivors is not None and survivors > max_survivors:
            err(f"mutmut-diff: more than {max_survivors} survivors")
            return 1
        return 0
    finally:
        try:
            write_block(config, original)
        except SystemExit:
            err(f"mutmut-diff: could not put the managed block back in {config}")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    p.add_argument("--base", default="origin/main", help="branch or ref to diff against")
    p.add_argument("--config", default="pyproject.toml", type=Path)
    p.add_argument("--worktree", action="store_true", help="also include uncommitted changes")
    p.add_argument("--files", nargs="+", metavar="PATH", help="skip git, use these names")
    p.add_argument("--write", action="store_true", help="fill the managed block in --config")
    p.add_argument("--restore", action="store_true", help="empty the managed block and exit")
    p.add_argument("--run", action="store_true", help="write, mutmut run, report, restore")
    p.add_argument("--max-survivors", type=int, default=None, help="with --run: fail above N")
    args = p.parse_args(argv)

    if args.restore:
        write_block(args.config, "only_mutate = []\n")
        return 0

    source_paths, do_not_mutate = read_config(args.config)
    names = args.files if args.files else changed_files(args.base, worktree=args.worktree)
    files = select_files(names, source_paths=source_paths, do_not_mutate=do_not_mutate)
    if not files:
        err("mutmut-diff: no changed source files to mutate")
        return EXIT_NOTHING
    body = render_only_mutate(files)

    if args.run:
        return run_mutmut(args.config, body, max_survivors=args.max_survivors)
    if args.write:
        write_block(args.config, body)
        out(body, end="")
        return 0
    out(body, end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
