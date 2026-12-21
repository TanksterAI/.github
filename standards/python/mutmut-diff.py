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
    mutmut-diff.py --restore                       undo --write, or a killed --run
    mutmut-diff.py --base origin/main --run        write, `mutmut run`, report, restore
    mutmut-diff.py --files src/a.py src/b.py       use these names instead of git

Exit codes: 0 done; 1 unkilled mutants above --max-survivors (with --run: every
mutant `mutmut results` lists that is not killed or caught by the type check:
survived, no tests, timeout, suspicious, not checked, and any other status); 2 usage,
config or mutmut error (among them: --run with a --config other than ./pyproject.toml, a
lock held by another run, a managed block with a second marker or another key in it, a
failing `mutmut run` or `mutmut results`, and a block that could not be put back);
3 nothing to mutate (no changed source file that still exists). Exit 3 prints no
selection and writes nothing, because an empty `only_mutate` would mutate everything.

Only Python files under `source_paths` (read from `[tool.mutmut]`, default
`src`) are kept. Deleted files, tests (anything under a `tests/` or `test/`
directory, `test_*.py`, `*_test.py`, `conftest.py`) and `do_not_mutate` matches
are dropped. So is `__init__.py`, and a message names each one: keep logic out of it.
A source root of "." selects the whole tree. Paths are taken relative to the
directory the script runs in (`git diff --relative`).

One run at a time. Every write takes a lock file beside the config
(`pyproject.toml.mutmut-diff.lock`) and removes it when done. A run killed
outright leaves the lock behind: check that no run is active, then delete it.
An edit made to the config by its owner in the moment between the script's read
and its replace is not protected, so keep the config idle while a run goes.

`--run` puts back only the managed block, never the rest of the file, so edits
made to other tables while mutmut runs are kept. Before mutmut runs it removes
mutmut's cached statistics and its cached files for the selection, because mutmut
does not notice a new selection and would reuse them.
Needs Python 3.11 or newer (tomllib) and git. Standard library only.
"""

from __future__ import annotations

import argparse
import contextlib
import fnmatch
import hashlib
import json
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
TMP_SUFFIX = ".mutmut-diff.tmp"
SAVED_SUFFIX = ".mutmut-diff.saved"
# Marks a block --write filled, so --restore empties only what the script itself put there.
FILLED = "# filled by mutmut-diff --write; --restore empties it\n"
EMPTY = "only_mutate = []\n"
# First line of a saved selection: the hash ties it to the config it was taken from.
SAVED_HEADER = "# mutmut-diff saved block; sha256 of the rest of the config: "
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
    changed: list[str], source_paths: list[str], do_not_mutate: list[str]
) -> list[str]:
    """Changed names -> the Python source files mutmut should mutate, sorted, unique."""
    names = _source_files(changed, source_paths, do_not_mutate)
    return [name for name in names if not _is_init(name)]


def skipped_inits(
    changed: list[str], source_paths: list[str], do_not_mutate: list[str]
) -> list[str]:
    """The changed __init__.py files select_files leaves out, so the caller can say so."""
    return [n for n in _source_files(changed, source_paths, do_not_mutate) if _is_init(n)]


def _is_init(name: str) -> bool:
    return name.split("/")[-1] == "__init__.py"


def _source_files(
    changed: list[str], source_paths: list[str], do_not_mutate: list[str]
) -> list[str]:
    roots = [_root(p) for p in source_paths]
    names = {_norm(raw) for raw in changed}
    return sorted(
        name
        for name in names
        if name.endswith(".py")
        and any(_under(name, r) for r in roots)
        and not _is_test(name)
        and not any(fnmatch.fnmatch(name, pat) for pat in do_not_mutate)
    )


def toml_string(value: str) -> str:
    """A TOML basic string. Only what TOML forbids is escaped; other characters stay as they are."""
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        print(f"mutmut-diff: a file name is not valid text: {value!r}", file=sys.stderr)
        raise SystemExit(EXIT_USAGE) from None
    out: list[str] = []
    for ch in value:
        if ch in _TOML_ESCAPE:
            out.append(_TOML_ESCAPE[ch])
        elif ord(ch) < 0x20 or ord(ch) == 0x7F:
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
        r = subprocess.run(  # noqa: S603
            ["git", *args],  # noqa: S607
            capture_output=True,
            check=False,
        )
    except OSError as exc:
        print(f"mutmut-diff: cannot run git: {exc}", file=sys.stderr)
        raise SystemExit(EXIT_USAGE) from None
    if r.returncode != 0:
        err = r.stderr.decode("utf-8", errors="replace").strip()
        print(f"mutmut-diff: git {' '.join(args)} failed: {err}", file=sys.stderr)
        raise SystemExit(EXIT_USAGE)
    return r.stdout


def check_base(base: str) -> str:
    """Refuse a base git would read as an option (for example `--output=/tmp/x`)."""
    if not base or base.startswith("-"):
        print(f"mutmut-diff: --base must be a ref, not an option: {base!r}", file=sys.stderr)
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
            print("mutmut-diff: a changed file name is not valid utf-8", file=sys.stderr)
            raise SystemExit(EXIT_USAGE) from None
    return names


def _exists(name: str) -> bool:
    """Whether a changed file is still in the worktree. Path.is_file() answers False for a name
    the filesystem encoding cannot hold, which would drop the file without a word: refuse."""
    try:
        os.fsencode(name)
    except UnicodeEncodeError:
        print(
            f"mutmut-diff: cannot open {name!r} with this filesystem encoding; "
            "run with PYTHONUTF8=1 or a utf8 locale",
            file=sys.stderr,
        )
        raise SystemExit(EXIT_USAGE) from None
    return Path(name).is_file()


def changed_files(base: str, worktree: bool) -> list[str]:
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
    print(f"mutmut-diff: {path}: {why}", file=sys.stderr)
    return SystemExit(EXIT_USAGE)


def _string_list(path: Path, table: dict[str, object], key: str, default: list[str]) -> list[str]:
    value = table.get(key, default)
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise _bad_config(path, f"[tool.mutmut] {key} must be a list of strings")
    return list(value)


def _mutmut_table(path: Path) -> dict[str, object]:
    if not path.is_file():
        return {}
    try:
        document = tomllib.loads(path.read_text(encoding="utf-8"))
    except (tomllib.TOMLDecodeError, UnicodeDecodeError, OSError) as exc:
        print(f"mutmut-diff: cannot read {path}: {exc}", file=sys.stderr)
        raise SystemExit(EXIT_USAGE) from None
    tool = document.get("tool", {})
    if not isinstance(tool, dict):
        raise _bad_config(path, "[tool] must be a table")
    table = tool.get("mutmut", {})
    if not isinstance(table, dict):
        raise _bad_config(path, "[tool.mutmut] must be a table")
    return table


def read_config(path: Path) -> tuple[list[str], list[str]]:
    table = _mutmut_table(path)
    return _string_list(path, table, "source_paths", ["src"]), _string_list(
        path, table, "do_not_mutate", []
    )


def _missing_block(path: Path) -> SystemExit:
    print(
        f"mutmut-diff: no '{BEGIN}' ... '{END}' block in {path}. "
        "Copy the [tool.mutmut] table from standards/python/pyproject.repo.toml.",
        file=sys.stderr,
    )
    return SystemExit(EXIT_USAGE)


@contextlib.contextmanager
def exclusive(config: Path) -> Iterator[None]:
    """One run at a time per config: a lock file made with O_EXCL, removed by its owner."""
    lock = config.with_name(config.name + LOCK_SUFFIX)
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        print(
            f"mutmut-diff: {lock} exists: another run is active, or a killed run left it. "
            "Check that no run is active, then delete it.",
            file=sys.stderr,
        )
        raise SystemExit(EXIT_USAGE) from None
    except OSError as exc:
        print(f"mutmut-diff: cannot create the lock {lock}: {exc}", file=sys.stderr)
        raise SystemExit(EXIT_USAGE) from None
    os.close(fd)
    try:
        yield
    finally:
        try:
            lock.unlink()
        except FileNotFoundError:
            pass
        except OSError as exc:
            # The lock is kept when it cannot be removed, so the next run still refuses.
            print(
                f"mutmut-diff: cannot remove the lock {lock}, which is kept: {exc}", file=sys.stderr
            )
            raise SystemExit(EXIT_USAGE) from None


def _read_exact(path: Path) -> str:
    """The text with its own line endings: a CRLF file must stay CRLF."""
    if not path.is_file():
        return ""
    with path.open(encoding="utf-8", newline="") as handle:
        return handle.read()


def _find_block(path: Path, text: str) -> re.Match[str]:
    """The one managed block. Anything the script would overwrite without having written it
    (a stray marker's text, another key inside the block) is refused."""
    begins = len(re.findall(rf"^{re.escape(BEGIN)}", text, re.M))
    ends = len(re.findall(rf"^{re.escape(END)}", text, re.M))
    m = _BLOCK.search(text)
    if begins > 1 or ends > 1:
        raise _bad_config(path, f"needs one '{BEGIN}' and one '{END}' line, found {begins}, {ends}")
    if not m:
        raise _missing_block(path)
    try:
        table = tomllib.loads(m["body"])
    except tomllib.TOMLDecodeError as exc:
        raise _bad_config(path, f"the managed block is not valid TOML: {exc}") from None
    if not _may_be_block(table):
        raise _bad_config(path, "the managed block may hold only only_mutate, a list of strings")
    return m


def _may_be_block(table: dict[str, object]) -> bool:
    """Whether this is all a managed block may hold: only_mutate, a list of strings, or nothing."""
    files = table.get("only_mutate", [])
    return (
        set(table) <= {"only_mutate"}
        and isinstance(files, list)
        and all(isinstance(f, str) for f in files)
    )


def read_block(path: Path) -> str:
    """The text between the markers (what `--run` must put back)."""
    return _find_block(path, _read_exact(path))["body"]


def write_block(path: Path, body: str) -> None:
    text = _read_exact(path)
    m = _find_block(path, text)
    if m["begin"].endswith("\r\n"):
        body = body.replace("\r\n", "\n").replace("\n", "\r\n")
    new = text[: m.start("body")] + body + text[m.end("body") :]
    # Written beside the config, then renamed over it: a failed write leaves the old file whole.
    # mkstemp creates the file exclusively (O_EXCL), so a symlink planted at a guessable name
    # cannot redirect the write.
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=path.name + ".", suffix=TMP_SUFFIX)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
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


def _rest_hash(config: Path) -> str:
    """Identifies the config an original selection came from: all of it but the block's body."""
    text = _read_exact(config)
    m = _find_block(config, text)
    rest = text[: m.start("body")] + text[m.end("body") :]
    return hashlib.sha256(rest.encode("utf-8")).hexdigest()


def _saved_text(config: Path, original: str) -> str:
    return f"{SAVED_HEADER}{_rest_hash(config)}\n{original}"


def _save_original(config: Path, original: str) -> None:
    """Keep the block as it was, so --restore can put it back after an interrupted --run.

    The copy is written beside its final name and then hard-linked to it, so it appears
    complete or not at all, and a file or symlink already at that name makes this fail.
    """
    text = _saved_text(config, original)
    fd, name = tempfile.mkstemp(dir=config.parent, prefix=config.name + ".", suffix=TMP_SUFFIX)
    tmp = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        os.link(tmp, saved_path(config))
    except FileExistsError:
        _refuse_pending(config)
    finally:
        with contextlib.suppress(FileNotFoundError):
            tmp.unlink()


def _refuse_pending(config: Path) -> None:
    print(
        f"mutmut-diff: {saved_path(config)} exists: an interrupted run left the original "
        "selection there. Run --restore to put it back first.",
        file=sys.stderr,
    )
    raise SystemExit(EXIT_USAGE)


def _saved_selection(config: Path) -> str | None:
    """The block an interrupted run saved, or None when there is none.

    The text goes into a tracked file, so anything but a regular file holding only an
    `only_mutate` list of strings is refused, and the config is left as it is. So is a copy
    taken from another version of the config (a branch switched since, for example).
    """
    saved = saved_path(config)
    if not os.path.lexists(saved):
        return None
    if saved.is_symlink() or not saved.is_file():
        raise _bad_config(saved, "not a regular file: refusing to restore from it")
    try:
        header, _, text = _read_exact(saved).partition("\n")
        table = tomllib.loads(text)
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as exc:
        raise _bad_config(saved, f"not a saved selection, so nothing was changed: {exc}") from None
    whole = text == "" or text.endswith("\n")
    if not header.startswith(SAVED_HEADER) or not whole or not _may_be_block(table):
        raise _bad_config(saved, "not a saved selection, so nothing was changed")
    if header != SAVED_HEADER + _rest_hash(config):
        raise _bad_config(
            config,
            "changed outside the managed block since the interrupted run (another branch, or an "
            f"edit), so nothing was changed. Set the block by hand from {saved}, then delete it",
        )
    return text


def _drop_saved(config: Path) -> bool:
    """Remove the saved selection once the block is back. False (and a message) if it stays."""
    try:
        saved_path(config).unlink(missing_ok=True)
    except OSError as exc:
        print(
            f"mutmut-diff: the managed block in {config} is back, but {saved_path(config)} "
            f"could not be removed: {exc}. Delete it by hand before the next run.",
            file=sys.stderr,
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
        print(
            f"mutmut-diff: could not put the managed block back in {config}: "
            f"the config still holds the mutmut-diff block, and the original selection is kept "
            f"in {saved_path(config)}. Run --restore and check `git diff {config.name}` before "
            "committing.",
            file=sys.stderr,
        )
        return False
    return _drop_saved(config)


def _clear_cache(config: Path, files: list[str]) -> bool:
    """Drop what mutmut cached about the selected files. False (and a message) on failure.

    mutmut does not notice that only_mutate changed. A file selected for the first time keeps
    the plain copy of the last run (no mutants at all) or is judged by test statistics that
    never saw it ("no tests"). The statistics and each selected file's copy, results and line
    index are removed together: without the statistics mutmut cannot tell that a test changed,
    so results it kept would be stale. Everything is checked before anything is removed, and
    whatever is not plainly mutmut's own file is refused.
    """
    root = _cache_root(config)
    if not os.path.lexists(root):
        return True
    targets = _cache_targets(config, root, files)
    try:
        for target in targets:
            target.unlink(missing_ok=True)
    except OSError as exc:
        print(f"mutmut-diff: cannot clear mutmut's cache: {exc}", file=sys.stderr)
        return False
    return True


def _cache_root(config: Path) -> Path:
    """mutmut's directory, only if it is a plain name in the project, apart from its code."""
    table = _mutmut_table(config)
    raw = table.get("mutants_dir", "mutants")
    root = Path(raw) if isinstance(raw, str) else Path()
    if len(root.parts) != 1 or root.is_absolute() or root.name in ("", ".."):
        raise _bad_config(
            config, f"mutants_dir {raw!r} must be a directory directly in the project"
        )
    project, real = os.path.realpath("."), os.path.realpath(root)
    # mutmut copies the tests by itself, whether or not also_copy names them.
    copied = [*_string_list(config, table, "also_copy", []), "tests", "test"]
    for entry in _string_list(config, table, "source_paths", ["src"]) + copied:
        other = os.path.realpath(entry)
        if other != project and os.path.commonpath([other, real]) in (other, real):
            raise _bad_config(config, f"mutants_dir {raw!r} overlaps {entry!r}, which mutmut reads")
    return root


def _cache_targets(config: Path, root: Path, files: list[str]) -> list[Path]:
    """The files to remove, each one checked: SystemExit for any that may not be mutmut's."""
    if root.is_symlink() or not root.is_dir():
        raise _cannot_clear(root, "it is not a real directory")
    if git("--literal-pathspecs", "ls-files", "-z", "--", str(root)):
        raise _cannot_clear(root, "git tracks files in it")
    stats = root / "mutmut-stats.json"
    ran = _is_cache_file(stats, "tests_by_mangled_function_name")
    targets = [stats]
    for name in files:
        if Path(name).is_absolute() or ".." in Path(name).parts:
            raise _bad_config(config, f"{name!r} is not a plain path in the project")
        copy = root / name
        if _through_symlink(copy):
            raise _cannot_clear(copy, "it is, or is reached through, a symlink")
        results = copy.with_name(copy.name + ".meta")
        mutated = _is_cache_file(results, "exit_code_by_key")
        spans = copy.with_name(copy.name + ".spans")
        _is_cache_file(spans, "spans")
        # mutmut copies every source file on each run and mutates the selected ones. Without a
        # sign of a run, only a copy that holds nothing the source lacks may go.
        if copy.exists() and not (ran or mutated or _same_text(copy, Path(name))):
            raise _cannot_clear(copy, "nothing shows that mutmut wrote it")
        targets += [copy, results, spans]
    return targets


def _is_cache_file(path: Path, key: str) -> bool:
    """Whether mutmut wrote this file. A file of that name that it did not write is refused."""
    if not os.path.lexists(path):
        return False
    try:
        if path.is_symlink() or not path.is_file():
            raise _cannot_clear(path, "it is not a regular file")
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise _cannot_clear(path, f"it cannot be read as mutmut's: {exc}") from None
    if not isinstance(data, dict) or key not in data:
        raise _cannot_clear(path, "it is not in mutmut's format")
    return True


def _same_text(copy: Path, source: Path) -> bool:
    try:
        return copy.read_bytes() == source.read_bytes()
    except OSError:
        return False


def _cannot_clear(path: Path, why: str) -> SystemExit:
    print(
        f"mutmut-diff: {path} may not be mutmut's cache: {why}. Nothing was removed. If it is "
        "only mutmut's, delete the directory by hand; if not, set mutants_dir to another name.",
        file=sys.stderr,
    )
    return SystemExit(EXIT_USAGE)


def _mutmut_and_gate(max_survivors: int | None) -> int:
    run = subprocess.run([sys.executable, "-m", "mutmut", "run"], check=False)
    if run.returncode != 0:
        print(f"mutmut-diff: mutmut run exited {run.returncode}", file=sys.stderr)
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
        print(f"mutmut-diff: mutmut results exited {res.returncode}", file=sys.stderr)
        print(res.stderr, end="", file=sys.stderr)
        return EXIT_USAGE
    print(res.stdout, end="")
    unkilled = count_unkilled(res.stdout)
    print(f"mutmut-diff: survivors: {unkilled['survived']}")
    print(f"mutmut-diff: no tests: {unkilled['no tests']}")
    for status in sorted(unkilled):
        if status not in ("survived", "no tests"):
            print(f"mutmut-diff: {status}: {unkilled[status]}")
    gated = sum(unkilled.values())
    if max_survivors is not None and gated > max_survivors:
        print(
            f"mutmut-diff: {gated} unkilled mutants (every result but killed and "
            "caught by type check) "
            f"above the limit of {max_survivors}",
            file=sys.stderr,
        )
        return 1
    return 0


def run_mutmut(config: Path, body: str, max_survivors: int | None) -> int:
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
        print(f"mutmut-diff: cannot read the managed block in {config}: {exc}", file=sys.stderr)
        return EXIT_USAGE
    code = EXIT_USAGE
    try:
        _save_original(config, original)
    except OSError as exc:
        print(
            f"mutmut-diff: cannot save the original selection beside {config}: {exc}",
            file=sys.stderr,
        )
        return EXIT_USAGE
    try:
        try:
            write_block(config, body)
        except (OSError, UnicodeDecodeError) as exc:
            # The replace is atomic, so a failure before it leaves the config as it was.
            print(
                f"mutmut-diff: could not write the managed block in {config}: {exc}",
                file=sys.stderr,
            )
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


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    p.add_argument("--base", default="origin/main", help="branch or ref to diff against")
    p.add_argument("--config", default="pyproject.toml", type=Path)
    p.add_argument("--worktree", action="store_true", help="also include uncommitted changes")
    p.add_argument("--files", nargs="+", metavar="PATH", help="skip git, use these names")
    p.add_argument("--write", action="store_true", help="fill the managed block in --config")
    p.add_argument(
        "--restore", action="store_true", help="undo --write or a killed --run, and exit"
    )
    p.add_argument("--run", action="store_true", help="write, mutmut run, report, restore")
    p.add_argument("--max-survivors", type=int, default=None, help="with --run: fail above N")
    args = p.parse_args(argv)

    if os.path.isdir(args.config):
        print(f"mutmut-diff: --config {args.config} is a directory, not a file", file=sys.stderr)
        return EXIT_USAGE

    # The atomic write replaces the path it is given. Through a symlink, whether the file itself
    # or a directory on the way, the replacement lands elsewhere than the file mutmut reads.
    if (args.write or args.run or args.restore) and _through_symlink(Path(args.config)):
        print(
            f"mutmut-diff: {args.config} is, or is reached through, a symlink: refusing to write "
            "through it; name the real path of the file",
            file=sys.stderr,
        )
        return EXIT_USAGE

    # mutmut reads only ./pyproject.toml, so a block written anywhere else would be ignored.
    if args.run and os.path.normpath(os.path.abspath(args.config)) != os.path.join(
        os.getcwd(), "pyproject.toml"
    ):
        print(
            "mutmut-diff: --run needs --config to be ./pyproject.toml: mutmut reads only that file",
            file=sys.stderr,
        )
        return EXIT_USAGE

    if args.restore:
        try:
            with exclusive(args.config):
                # Put back an interrupted run's saved selection, or else empty a block --write
                # filled. Any other selection is the owner's: a run killed before it saved a
                # copy had not touched it.
                saved = _saved_selection(args.config)
                block = read_block(args.config)
                if saved is not None:
                    write_block(args.config, saved)
                elif FILLED.strip() in block.splitlines():
                    write_block(args.config, EMPTY)
                elif tomllib.loads(block).get("only_mutate"):
                    print(
                        "mutmut-diff: this script did not fill the block, so it is left as it is",
                        file=sys.stderr,
                    )
                if not _drop_saved(args.config):
                    return EXIT_USAGE
        except (OSError, UnicodeDecodeError) as exc:
            print(
                f"mutmut-diff: could not empty the managed block in {args.config}: {exc}",
                file=sys.stderr,
            )
            return EXIT_USAGE
        return 0

    source_paths, do_not_mutate = read_config(args.config)
    changed = args.files or changed_files(args.base, args.worktree)
    files = select_files(changed, source_paths, do_not_mutate)
    inits = skipped_inits(changed, source_paths, do_not_mutate)
    if not args.files:
        # Checked against the final worktree: a file deleted since its commit is not mutated.
        files = [f for f in files if _exists(f)]
        inits = [f for f in inits if _exists(f)]
    if inits:
        print(
            f"mutmut-diff: __init__.py is never mutated, skipped: {', '.join(map(repr, inits))}",
            file=sys.stderr,
        )
    if not files:
        print("mutmut-diff: no changed source files to mutate", file=sys.stderr)
        return EXIT_NOTHING
    body = render_only_mutate(files)

    if args.run:
        with exclusive(args.config):
            if not _clear_cache(args.config, files):
                return EXIT_USAGE
            return run_mutmut(args.config, body, args.max_survivors)
    if args.write:
        try:
            with exclusive(args.config):
                if os.path.lexists(saved_path(args.config)):
                    _refuse_pending(args.config)
                write_block(args.config, FILLED + body)
        except (OSError, UnicodeDecodeError) as exc:
            print(
                f"mutmut-diff: could not write the managed block in {args.config}: {exc}",
                file=sys.stderr,
            )
            return EXIT_USAGE
        print(body, end="")
        return 0
    print(body, end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
