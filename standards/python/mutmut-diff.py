#!/usr/bin/env python3
"""Generate a diff-scoped mutmut config from `git diff --name-only -z`.

mutmut 3 has no "only the changed files" flag. It reads `only_mutate` (glob
patterns) from `[tool.mutmut]` in pyproject.toml. This script computes that list
from git and puts it into a managed block of the config:

    # >>> mutmut-diff (managed by mutmut-diff.py; keep empty in git)
    only_mutate = []
    # <<< mutmut-diff

Usage (run from the directory that holds pyproject.toml):

    mutmut-diff.py --base origin/main              print the TOML line, change nothing
    mutmut-diff.py --base origin/main --write      fill the block in pyproject.toml
    mutmut-diff.py --restore                       empty the block again
    mutmut-diff.py --base origin/main --run        write, `mutmut run`, report, restore
    mutmut-diff.py --files src/a.py src/b.py       use these names instead of git

Exit codes: 0 done; 1 unkilled mutants above --max-survivors (with --run: every
mutant `mutmut results` lists that is not killed or caught by the type check:
survived, no tests, timeout, suspicious, not checked, and any other status); 2 usage,
config or mutmut error (among them: --run with a --config other than ./pyproject.toml, a
lock held by another run, a saved selection that is pending or cannot be verified or
removed, a failing `mutmut run` or `mutmut results`, and a managed block that could
not be put back); 3 nothing to mutate (no changed
source file that still exists). Exit 3 prints and writes nothing, because an
empty `only_mutate` would mutate everything.

Only Python files under `source_paths` (read from `[tool.mutmut]`, default
`src`) are kept. Deleted files, tests (anything under a `tests/` or `test/`
directory, `test_*.py`, `*_test.py`, `conftest.py`) and `do_not_mutate` matches
are dropped. A source root of "." selects the whole tree. Paths are taken
relative to the directory the script runs in (`git diff --relative`).

One run at a time. Every write takes a lock file beside the config
(`pyproject.toml.mutmut-diff.lock`) and removes it when done. A run killed
outright leaves the lock behind: check that no run is active, then delete it.
An edit made to the config by its owner in the moment between the script's read
and its replace is not protected, so keep the config idle while a run goes.

`--run` puts back only the managed block, never the rest of the file, so edits
made to other tables while mutmut runs are kept.
Needs the Python floor in versions.toml (tomllib) and git. Standard library only.
"""

from __future__ import annotations

import argparse
import contextlib
import fnmatch
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
from collections import Counter
from collections.abc import Iterator
from pathlib import Path

BEGIN = "# >>> mutmut-diff"
END = "# <<< mutmut-diff"
EXIT_USAGE = 2
EXIT_NOTHING = 3
LOCK_SUFFIX = ".mutmut-diff.lock"
FIRST_PRINTABLE = 0x20
DELETE = 0x7F
TMP_SUFFIX = ".mutmut-diff.tmp"
SAVED_SUFFIX = ".mutmut-diff.saved"
_BLOCK = re.compile(
    rf"(?P<begin>^{re.escape(BEGIN)}[^\n]*\n)(?P<body>.*?)(?P<end>^{re.escape(END)}[^\n]*$)",
    re.S | re.M,
)
# `mutmut results` lists every mutant that was not killed (killed ones only with --all), one
# `name: status` line each. The gate fails closed: only a killed mutant passes, so every status
# counts, the named ones ("survived": it got past the tests; "no tests": no test reaches it;
# "timeout", "suspicious", "not checked": no verdict) and any other mutmut adds later.
_RESULT_LINE = re.compile(r"^[ \t]*(\S+): ([^\n]*\S)[ \t]*$", re.M)
_TEST_DIRS = frozenset({"test", "tests"})
_TOML_ESCAPE = {'"': '\\"', "\\": "\\\\"}


def out(text: str, *, end: str = "\n") -> None:
    sys.stdout.write(text + end)


def err(text: str, *, end: str = "\n") -> None:
    sys.stderr.write(text + end)


def glob_escape(path: str) -> str:
    """Make a literal path safe as an fnmatch pattern ([, * and ? lose their meaning)."""
    return re.sub(r"([*?\[])", r"[\1]", path)


def _norm(path: str) -> str:
    """A name with '/' separators. Git always writes '/', so a backslash in a POSIX name is
    part of the name; only the platform's own separator is converted."""
    if os.sep != "/":
        path = path.replace(os.sep, "/")
    while path.startswith("./"):
        path = path[2:]
    return path.rstrip("/")


def _root(path: str) -> str:
    """A source root as a prefix: '.' and './' mean the whole tree (the empty prefix)."""
    norm = _norm(path)
    return "" if norm in ("", ".") else norm


def _under(name: str, root: str) -> bool:
    return root == "" or name == root or name.startswith(root + "/")


def _is_test(name: str) -> bool:
    parts = name.split("/")
    base = parts[-1]
    return (
        any(part in _TEST_DIRS for part in parts[:-1])
        or base.startswith("test_")
        or base.endswith("_test.py")
        or base == "conftest.py"
    )


def select_files(
    changed: list[str], *, source_paths: list[str], do_not_mutate: list[str]
) -> list[str]:
    """Changed names -> the Python source files mutmut should mutate, sorted, unique."""
    roots = [_root(p) for p in source_paths]
    out: set[str] = set()
    for raw in changed:
        name = _norm(raw)
        if not name.endswith(".py") or name.endswith("/__init__.py") or name == "__init__.py":
            continue
        if not any(_under(name, r) for r in roots):
            continue
        if _is_test(name):
            continue
        if any(fnmatch.fnmatch(name, pat) for pat in do_not_mutate):
            continue
        out.add(name)
    return sorted(out)


def toml_string(value: str) -> str:
    """A TOML basic string. Only what TOML forbids is escaped; other characters stay as they are."""
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        err(f"mutmut-diff: a file name is not valid text: {value!r}")
        raise SystemExit(EXIT_USAGE) from None
    out: list[str] = []
    for ch in value:
        if ch in _TOML_ESCAPE:
            out.append(_TOML_ESCAPE[ch])
        elif ord(ch) < FIRST_PRINTABLE or ord(ch) == DELETE:
            out.append(f"\\u{ord(ch):04X}")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def render_only_mutate(files: list[str]) -> str:
    """The TOML line for the block."""
    items = ", ".join(toml_string(glob_escape(f)) for f in files)
    return f"only_mutate = [{items}]\n"


def git(*args: str) -> bytes:
    try:
        r = subprocess.run(  # noqa: S603  # reason: fixed argv, no shell
            ["git", *args],  # noqa: S607  # reason: git is found on PATH by design
            capture_output=True,
            check=False,
        )
    except OSError as exc:
        err(f"mutmut-diff: cannot run git: {exc}")
        raise SystemExit(EXIT_USAGE) from None
    if r.returncode != 0:
        detail = r.stderr.decode("utf-8", errors="replace").strip()
        err(f"mutmut-diff: git {' '.join(args)} failed: {detail}")
        raise SystemExit(EXIT_USAGE)
    return r.stdout


def check_base(base: str) -> str:
    """Refuse a base git would read as an option (for example `--output=/tmp/x`)."""
    if not base or base.startswith("-"):
        err(f"mutmut-diff: --base must be a ref, not an option: {base!r}")
        raise SystemExit(EXIT_USAGE)
    return base


def _nul_split(output: bytes) -> list[str]:
    """NUL-separated names, decoded from bytes: no newline translation, so a name keeps its CR."""
    names: list[str] = []
    for raw in output.split(b"\0"):
        if not raw:
            continue
        try:
            names.append(raw.decode("utf-8"))
        except UnicodeDecodeError:
            err("mutmut-diff: a changed file name is not valid utf-8")
            raise SystemExit(EXIT_USAGE) from None
    return names


def _exists(name: str) -> bool:
    """Whether a changed file is still in the worktree. Path.is_file() answers False for a name
    the filesystem encoding cannot hold, which would drop the file without a word: refuse."""
    try:
        os.fsencode(name)
    except UnicodeEncodeError:
        err(
            f"mutmut-diff: cannot open {name!r} with this filesystem encoding; "
            "run with PYTHONUTF8=1 or a utf8 locale"
        )
        raise SystemExit(EXIT_USAGE) from None
    return Path(name).is_file()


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


def _bad_config(path: Path, why: str) -> SystemExit:
    err(f"mutmut-diff: {path}: {why}")
    return SystemExit(EXIT_USAGE)


def _string_list(
    path: Path, table: dict[str, object], *, key: str, default: list[str]
) -> list[str]:
    value = table.get(key, default)
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise _bad_config(path, f"[tool.mutmut] {key} must be a list of strings")
    return list(value)


def read_config(path: Path) -> tuple[list[str], list[str]]:
    if not path.is_file():
        return ["src"], []
    try:
        document = tomllib.loads(path.read_text(encoding="utf-8"))
    except (tomllib.TOMLDecodeError, UnicodeDecodeError, OSError) as exc:
        err(f"mutmut-diff: cannot read {path}: {exc}")
        raise SystemExit(EXIT_USAGE) from None
    tool = document.get("tool", {})
    if not isinstance(tool, dict):
        raise _bad_config(path, "[tool] must be a table")
    table = tool.get("mutmut", {})
    if not isinstance(table, dict):
        raise _bad_config(path, "[tool.mutmut] must be a table")
    return _string_list(path, table, key="source_paths", default=["src"]), _string_list(
        path, table, key="do_not_mutate", default=[]
    )


def _missing_block(path: Path) -> SystemExit:
    err(
        f"mutmut-diff: no '{BEGIN}' ... '{END}' block in {path}. "
        "Copy the [tool.mutmut] table from standards/python/pyproject.repo.toml."
    )
    return SystemExit(EXIT_USAGE)


@contextlib.contextmanager
def exclusive(config: Path) -> Iterator[None]:
    """One run at a time per config: a lock file made with O_EXCL, removed by its owner."""
    lock = config.with_name(config.name + LOCK_SUFFIX)
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        err(
            f"mutmut-diff: {lock} exists: another run is active, or a killed run left it. "
            "Check that no run is active, then delete it."
        )
        raise SystemExit(EXIT_USAGE) from None
    except OSError as exc:
        err(f"mutmut-diff: cannot create the lock {lock}: {exc}")
        raise SystemExit(EXIT_USAGE) from None
    os.close(fd)
    try:
        yield
    finally:
        try:
            lock.unlink(missing_ok=True)
        except OSError as exc:
            # The lock is kept when it cannot be removed, so the next run still refuses.
            err(f"mutmut-diff: cannot remove the lock {lock}, which is kept: {exc}")
            raise SystemExit(EXIT_USAGE) from None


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
    # Written beside the config, then renamed over it: a failed write leaves the old file whole.
    # mkstemp creates the file exclusively (O_EXCL), so a symlink planted at a guessable name
    # cannot redirect the write.
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=path.name + ".", suffix=TMP_SUFFIX)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(new)
        shutil.copymode(path, tmp)
        os.replace(tmp, path)
    finally:
        with contextlib.suppress(FileNotFoundError):
            tmp.unlink()


def count_unkilled(results_output: str) -> Counter[str]:
    """Every mutant `mutmut results` lists that is not killed, counted by its status.

    "caught by type check" is a kill (the type checker rejected the mutant), so it does not
    count. Every other status does, so an unknown or new status fails closed.
    """
    counts = Counter(status for _name, status in _RESULT_LINE.findall(results_output))
    for passing in ("killed", "caught by type check"):
        counts.pop(passing, None)
    return counts


def count_survivors(results_output: str) -> int:
    """Mutants that ran and survived."""
    return count_unkilled(results_output)["survived"]


def count_uncovered(results_output: str) -> int:
    """Mutants no test reaches."""
    return count_unkilled(results_output)["no tests"]


def saved_path(config: Path) -> Path:
    return config.with_name(config.name + SAVED_SUFFIX)


def _save_original(config: Path, original: str) -> None:
    """Keep the block as it was, so --restore can put it back after an interrupted --run.

    The copy is written beside its final name and then hard-linked to it, so it appears
    complete or not at all, and a file or symlink already at that name makes this fail.
    """
    if "only_mutate" not in original:
        original += "only_mutate = []\n"
    fd, name = tempfile.mkstemp(dir=config.parent, prefix=config.name + ".", suffix=TMP_SUFFIX)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(original)
        os.link(tmp, saved_path(config))
    except FileExistsError:
        _refuse_pending(config)
    finally:
        with contextlib.suppress(FileNotFoundError):
            tmp.unlink()


def _refuse_pending(config: Path) -> None:
    err(
        f"mutmut-diff: {saved_path(config)} exists: an interrupted run left the original "
        "selection there. Run --restore to put it back first."
    )
    raise SystemExit(EXIT_USAGE)


def _saved_selection(config: Path) -> str | None:
    """The block an interrupted run saved, or None when there is none.

    The text goes into a tracked file, so anything but a regular file holding only an
    `only_mutate` list of strings is refused, and the config is left as it is.
    """
    saved = saved_path(config)
    if not os.path.lexists(saved):
        return None
    if saved.is_symlink() or not saved.is_file():
        raise _bad_config(saved, "not a regular file: refusing to restore from it")
    try:
        text = saved.read_text(encoding="utf-8")
        table = tomllib.loads(text)
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as exc:
        raise _bad_config(saved, f"not a saved selection, so nothing was changed: {exc}") from None
    files = table.get("only_mutate")
    if (
        set(table) != {"only_mutate"}
        or not isinstance(files, list)
        or not all(isinstance(f, str) for f in files)
        or not text.endswith("\n")
    ):
        raise _bad_config(saved, "not a saved selection, so nothing was changed")
    return text


def _drop_saved(config: Path) -> bool:
    """Remove the saved selection once the block is back. False (and a message) if it stays."""
    try:
        saved_path(config).unlink(missing_ok=True)
    except OSError as exc:
        err(
            f"mutmut-diff: the managed block in {config} is back, but {saved_path(config)} "
            f"could not be removed: {exc}. Delete it by hand before the next run."
        )
        return False
    return True


def _restore(config: Path, original: str) -> bool:
    """Put the managed block back. False (and a message) when it could not be done.

    The sidecar is kept on failure, so the original selection can still be put back.
    """
    try:
        write_block(config, original)
    except (SystemExit, OSError, UnicodeDecodeError):
        err(
            f"mutmut-diff: could not put the managed block back in {config}: "
            f"the config still holds the mutmut-diff block, and the original selection is kept "
            f"in {saved_path(config)}. Run --restore and check `git diff {config.name}` before "
            "committing."
        )
        return False
    return _drop_saved(config)


def _mutmut_and_gate(max_survivors: int | None) -> int:
    run = subprocess.run([sys.executable, "-m", "mutmut", "run"], check=False)
    if run.returncode != 0:
        err(f"mutmut-diff: mutmut run exited {run.returncode}")
        return EXIT_USAGE
    res = subprocess.run(
        [sys.executable, "-m", "mutmut", "results"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if res.returncode != 0:
        err(f"mutmut-diff: mutmut results exited {res.returncode}")
        err(res.stderr, end="")
        return EXIT_USAGE
    out(res.stdout, end="")
    unkilled = count_unkilled(res.stdout)
    out(f"mutmut-diff: survivors: {unkilled['survived']}")
    out(f"mutmut-diff: no tests: {unkilled['no tests']}")
    for status in sorted(unkilled):
        if status not in ("survived", "no tests"):
            out(f"mutmut-diff: {status}: {unkilled[status]}")
    gated = sum(unkilled.values())
    if max_survivors is not None and gated > max_survivors:
        err(
            f"mutmut-diff: {gated} unkilled mutants (every result but killed and "
            "caught by type check) "
            f"above the limit of {max_survivors}"
        )
        return 1
    return 0


def run_mutmut(config: Path, body: str, *, max_survivors: int | None) -> int:
    """Fill the block, run mutmut, gate, put the block back.

    Exit codes follow commands.md: 0 done, 1 gate tripped, 2 mutmut or config error. A
    failed write or restore is 2 (the restore is still attempted after a failed write, since a
    write can fail after it has replaced the file), and a failed restore is 2 even when the
    run itself passed, because the config is left filled.
    """
    # Only the block is saved and put back: the rest of the file may be edited by the
    # user while mutmut runs, and a whole-file restore would undo those edits.
    try:
        original = read_block(config)
    except (OSError, UnicodeDecodeError) as exc:
        err(f"mutmut-diff: cannot read the managed block in {config}: {exc}")
        return EXIT_USAGE
    code = EXIT_USAGE
    try:
        _save_original(config, original)
    except OSError as exc:
        err(f"mutmut-diff: cannot save the original selection beside {config}: {exc}")
        return EXIT_USAGE
    try:
        try:
            write_block(config, body)
        except (OSError, UnicodeDecodeError) as exc:
            # The replace is atomic, so a failure before it leaves the config as it was.
            err(f"mutmut-diff: could not write the managed block in {config}: {exc}")
        else:
            code = _mutmut_and_gate(max_survivors)
    finally:
        # An exception raised here would replace the run's own result, so the restore is
        # attempted in finally and its failure is recorded, not raised.
        restored = _restore(config, original)
    return code if restored else EXIT_USAGE


def _through_symlink(config: Path) -> bool:
    """True when the file or any directory named on the way to it is a symbolic link.

    A `..` step is kept in the walked path, so what follows it is judged where it really is:
    `sub/../pyproject.toml` checks `sub` and then the file beside it.
    """
    current = Path(config.anchor) if config.is_absolute() else Path()
    for part in config.parts[1:] if config.is_absolute() else config.parts:
        current = current / part
        if current.is_symlink():
            return True
    return False


def _refused_target(config: Path, *, writes: bool, run: bool) -> str | None:
    """Why --config cannot be written as asked, or None."""
    # The atomic write replaces the path it is given. Through a symlink, whether the file itself
    # or a directory on the way, the replacement lands elsewhere than the file mutmut reads.
    if writes and _through_symlink(Path(config)):
        return (
            f"mutmut-diff: {config} is, or is reached through, a symlink: refusing to write "
            "through it; name the real path of the file"
        )
    # mutmut reads only ./pyproject.toml, so a block written anywhere else would be ignored.
    if run and os.path.normpath(os.path.abspath(config)) != os.path.join(
        os.getcwd(), "pyproject.toml"
    ):
        return (
            "mutmut-diff: --run needs --config to be ./pyproject.toml: mutmut reads only that file"
        )
    return None


def _restore_command(config: Path) -> int:
    """--restore: put back an interrupted run's saved selection, or else empty the block."""
    try:
        with exclusive(config):
            saved = _saved_selection(config)
            write_block(config, "only_mutate = []\n" if saved is None else saved)
            if not _drop_saved(config):
                return EXIT_USAGE
    except (OSError, UnicodeDecodeError) as exc:
        err(f"mutmut-diff: could not empty the managed block in {config}: {exc}")
        return EXIT_USAGE
    return 0


def _write_command(config: Path, body: str) -> int:
    """--write: fill the block, unless a saved selection is waiting to be put back."""
    try:
        with exclusive(config):
            if os.path.lexists(saved_path(config)):
                _refuse_pending(config)
            write_block(config, body)
    except (OSError, UnicodeDecodeError) as exc:
        err(f"mutmut-diff: could not write the managed block in {config}: {exc}")
        return EXIT_USAGE
    out(body, end="")
    return 0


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

    writes = args.write or args.run or args.restore
    refusal = _refused_target(args.config, writes=writes, run=args.run)
    if refusal:
        err(refusal)
        return EXIT_USAGE
    if args.restore:
        return _restore_command(args.config)

    source_paths, do_not_mutate = read_config(args.config)
    if args.files:
        files = select_files(args.files, source_paths=source_paths, do_not_mutate=do_not_mutate)
    else:
        changed = changed_files(args.base, worktree=args.worktree)
        # Checked against the final worktree: a file deleted since its commit is not mutated.
        selected = select_files(changed, source_paths=source_paths, do_not_mutate=do_not_mutate)
        files = [f for f in selected if _exists(f)]
    if not files:
        err("mutmut-diff: no changed source files to mutate")
        return EXIT_NOTHING
    body = render_only_mutate(files)

    if args.run:
        with exclusive(args.config):
            return run_mutmut(args.config, body, max_survivors=args.max_survivors)
    if args.write:
        return _write_command(args.config, body)
    out(body, end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
