#!/usr/bin/env python3
# ruff: noqa: E501, EXE001, FURB167, RUF100, TRY004  # reason: managed file, linted in the standards
# fmt: off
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
lock held by another run, a saved selection that is pending or cannot be verified or
removed, a managed block with a second marker or another key in it, a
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

`--write` refuses a block that holds a selection it did not write. SIGINT, SIGTERM
and SIGHUP end `--run` in order: mutmut is stopped, the block is put back (or the run says that
it could not be), and the exit code is 128 plus the signal's number.

`--run` puts back only the managed block, never the rest of the file, so edits
made to other tables while mutmut runs are kept. It gives mutmut a new, private
cache directory (under TMPDIR) and removes it afterwards, because mutmut does not
notice a new selection and would reuse stale results. `mutants/` is never touched.
It prints the change each unkilled mutant makes, up to a limit, since `mutmut show`
has no cache to read afterwards.
Needs the Python floor in versions.toml (tomllib) and git. Standard library only.
"""

from __future__ import annotations

import argparse
import contextlib
import fnmatch
import hashlib
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import tomllib
from collections import Counter
from collections.abc import Iterator
from pathlib import Path
from types import FrameType

BEGIN = "# >>> mutmut-diff"
END = "# <<< mutmut-diff"
EXIT_USAGE = 2
EXIT_NOTHING = 3
LOCK_SUFFIX = ".mutmut-diff.lock"
FIRST_PRINTABLE = 0x20
DELETE = 0x7F
TMP_SUFFIX = ".mutmut-diff.tmp"
SAVED_SUFFIX = ".mutmut-diff.saved"
# Marks a block the script filled, so --restore empties only what the script itself put there.
FILLED = "# filled by mutmut-diff; --restore empties it\n"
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
PASSING_STATUSES = ("killed", "caught by type check")
SHOWN_MUTANTS = 20
STOP_GRACE_SECONDS = 3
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
    names = _source_files(changed, source_paths=source_paths, do_not_mutate=do_not_mutate)
    return [name for name in names if not _is_init(name)]


def skipped_inits(
    changed: list[str], *, source_paths: list[str], do_not_mutate: list[str]
) -> list[str]:
    """The changed __init__.py files select_files leaves out, so the caller can say so."""
    return [
        n
        for n in _source_files(changed, source_paths=source_paths, do_not_mutate=do_not_mutate)
        if _is_init(n)
    ]


def _is_init(name: str) -> bool:
    return name.split("/")[-1] == "__init__.py"


def _source_files(
    changed: list[str], *, source_paths: list[str], do_not_mutate: list[str]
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
    # ACMRT: added, copied, modified, renamed, type changed. Deleted files have nothing to mutate.
    # -z: NUL-separated, never quoted, so non-ASCII, quote and newline names survive.
    # --relative: names are relative to the working directory (and limited to it), the
    # same base `source_paths` uses, whether or not pyproject.toml is at the repo root.
    opts = ("--name-only", "-z", "--relative", "--diff-filter=ACMRT")
    names = _nul_split(git("diff", *opts, f"{check_base(base)}...HEAD"))
    if worktree:
        names += _nul_split(git("diff", *opts, "HEAD"))
        # A new file nobody has `git add`ed is in no diff. ls-files is relative to here, too.
        names += _nul_split(git("ls-files", "--others", "--exclude-standard", "-z"))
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


def _mutmut_table(path: Path) -> dict[str, object]:
    if not path.is_file():
        return {}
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
    return table


def read_config(path: Path) -> tuple[list[str], list[str]]:
    table = _mutmut_table(path)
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
    if _is_filled(m["body"]):
        table.pop("mutants_dir", None)  # a run's private cache directory
    if not _may_be_block(table):
        raise _bad_config(path, "the managed block may hold only only_mutate, a list of strings")
    return m


def _is_filled(body: str) -> bool:
    """Whether this script filled the block (--write, or --run while it goes)."""
    return FILLED.strip() in body.splitlines()


def _may_be_block(table: dict[str, object]) -> bool:
    """Whether this is all an owner's managed block may hold: only_mutate, a list of strings, or
    nothing."""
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
    for passing in PASSING_STATUSES:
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
    err(
        f"mutmut-diff: {saved_path(config)} exists: an interrupted run left the original "
        "selection there. Run --restore to put it back first."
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
    block = read_block(config)
    by_run = _is_filled(block) and "mutants_dir" in tomllib.loads(block)
    if not by_run and block.replace("\r\n", "\n") != text.replace("\r\n", "\n"):
        raise _bad_config(
            config,
            "the managed block is neither what the interrupted run wrote nor what it saved "
            "(another branch, or an edit), so nothing was changed. If the block is right as it "
            f"is, delete {saved}",
        )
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


class _Signals:
    """Turns SIGINT, SIGTERM and SIGHUP into an orderly end of --run: mutmut is stopped, the
    block put back, the lock and the cache removed, and the exit code is 128 plus the
    signal's number.

    The signal is only noted, and acted on where mutmut is waited for, so it can never cut the
    restore short. A signal the caller ignores stays ignored (nohup).
    """

    def __init__(self) -> None:
        self.caught = 0
        self.waiting = False

    def _note(self, signum: int, _frame: FrameType | None) -> None:
        first = not self.caught
        self.caught = self.caught or signum
        if first and self.waiting:
            raise SystemExit(128 + signum)

    @contextlib.contextmanager
    def handled(self) -> Iterator[None]:
        self.caught = 0
        names = [n for n in ("SIGINT", "SIGTERM", "SIGHUP") if hasattr(signal, n)]
        old = {signal.Signals[n]: signal.getsignal(signal.Signals[n]) for n in names}
        taken = {s: handler for s, handler in old.items() if handler is not signal.SIG_IGN}
        for s in taken:
            signal.signal(s, self._note)
        try:
            yield
        finally:
            # Once one is caught the process is about to exit, and a repeat must not change how
            # it ends. Python resets its own handlers while it exits, but leaves SIG_IGN alone.
            for s, handler in taken.items():
                signal.signal(s, signal.SIG_IGN if self.caught else handler)
        self.check()

    def check(self) -> None:
        if self.caught:
            raise SystemExit(128 + self.caught)

    def communicate(self, child: subprocess.Popen[str]) -> tuple[str, str]:
        """The child's output; the child and its workers are stopped if anything interrupts."""
        try:
            self.waiting = True
            self.check()
            return child.communicate()
        except BaseException:
            self.waiting = False
            _stop(child)
            raise
        finally:
            self.waiting = False


_SIGNALS = _Signals()


def _stop(child: subprocess.Popen[str]) -> None:
    """End mutmut and the workers it forked: they share a process group of their own."""
    if os.name != "posix":
        child.kill()
        child.wait()
        return
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(child.pid, signal.SIGTERM)
    with contextlib.suppress(subprocess.TimeoutExpired):
        child.wait(timeout=STOP_GRACE_SECONDS)
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(child.pid, signal.SIGKILL)
    child.wait()


def _mutmut(*args: str, capture: bool = True) -> subprocess.CompletedProcess[str]:
    """Every start of mutmut goes through here, so one that fails is exit 2, never exit 1."""
    _SIGNALS.check()
    cmd = [sys.executable, "-m", "mutmut", *args]
    pipe = subprocess.PIPE if capture else None
    try:
        child = subprocess.Popen(  # noqa: S603  # reason: this interpreter, fixed argv
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=pipe,
            stderr=pipe,
            text=True,
            encoding="utf-8",
            errors="replace",
            process_group=0 if os.name == "posix" else None,
        )
    except OSError as exc:
        err(f"mutmut-diff: cannot start mutmut {args[0]}: {exc}")
        raise SystemExit(EXIT_USAGE) from None
    with child:
        stdout, stderr = _SIGNALS.communicate(child)
    return subprocess.CompletedProcess(cmd, child.returncode, stdout, stderr)


def _show(results: str) -> None:
    """The change each unkilled mutant makes. mutmut cannot show it once its cache is gone."""
    names = [
        name for name, status in _RESULT_LINE.findall(results) if status not in PASSING_STATUSES
    ]
    for name in names[:SHOWN_MUTANTS]:
        r = _mutmut("show", name)
        out(r.stdout if r.returncode == 0 else f"mutmut-diff: cannot show {name}")
    if len(names) > SHOWN_MUTANTS:
        out(f"mutmut-diff: {len(names) - SHOWN_MUTANTS} more unkilled mutants are not shown")


def _mutmut_and_gate(max_survivors: int | None) -> int:
    run = _mutmut("run", capture=False)
    if run.returncode != 0:
        err(f"mutmut-diff: mutmut run exited {run.returncode}")
        return EXIT_USAGE
    res = _mutmut("results")
    if res.returncode != 0:
        err(f"mutmut-diff: mutmut results exited {res.returncode}")
        err(res.stderr, end="")
        return EXIT_USAGE
    out(res.stdout, end="")
    _show(res.stdout)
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

    mutmut gets a private cache directory, removed afterwards. In a directory it has used
    before, it does not notice that only_mutate changed: a file selected for the first time has
    no mutants, or is judged by test statistics that never saw it ("no tests"). A fresh
    directory has nothing stale in it, and nothing of the project's has to be deleted.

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
    if "mutants_dir" in _mutmut_table(config):
        raise _bad_config(
            config,
            "[tool.mutmut] sets mutants_dir, but --run gives mutmut a private directory. Remove "
            "the setting; if an interrupted run left it in the managed block, run --restore",
        )
    try:
        cache = tempfile.TemporaryDirectory(prefix="mutmut-diff-", ignore_cleanup_errors=True)
    except OSError as exc:
        err(f"mutmut-diff: cannot create a cache directory: {exc}")
        return EXIT_USAGE
    with cache:
        filled = f"{FILLED}mutants_dir = {toml_string(cache.name)}\n{body}"
        return _run_filled(config, original, filled=filled, max_survivors=max_survivors)


def _run_filled(config: Path, original: str, *, filled: str, max_survivors: int | None) -> int:
    code = EXIT_USAGE
    try:
        _save_original(config, original)
    except OSError as exc:
        err(f"mutmut-diff: cannot save the original selection beside {config}: {exc}")
        return EXIT_USAGE
    try:
        try:
            write_block(config, filled)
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
    """Why --config cannot be used as asked, or None."""
    if os.path.isdir(config):
        return f"mutmut-diff: --config {config} is a directory, not a file"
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
    """--restore: put back an interrupted run's saved selection, or else empty a block
    --write filled. Any other selection is the owner's: a run killed before it saved a copy
    had not touched it."""
    try:
        with exclusive(config):
            saved = _saved_selection(config)
            block = read_block(config)
            if saved is not None:
                write_block(config, saved)
            elif _is_filled(block):
                write_block(config, EMPTY)
            elif tomllib.loads(block).get("only_mutate"):
                err("mutmut-diff: this script did not fill the block, so it is left as it is")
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
            block = read_block(config)
            if not _is_filled(block) and tomllib.loads(block).get("only_mutate"):
                raise _bad_config(
                    config,
                    "the managed block holds a selection this script did not write, and --write "
                    "would lose it. Empty the block first, or use --run, which puts it back",
                )
            write_block(config, FILLED + body)
    except (OSError, UnicodeDecodeError) as exc:
        err(f"mutmut-diff: could not write the managed block in {config}: {exc}")
        return EXIT_USAGE
    out(body, end="")
    return 0


def _selection(config: Path, named: list[str] | None, *, base: str, worktree: bool) -> list[str]:
    """The files to mutate: the names given, or what git says changed and still exists."""
    source_paths, do_not_mutate = read_config(config)
    changed = named or changed_files(base, worktree=worktree)
    files = select_files(changed, source_paths=source_paths, do_not_mutate=do_not_mutate)
    inits = skipped_inits(changed, source_paths=source_paths, do_not_mutate=do_not_mutate)
    if not named:
        # Checked against the final worktree: a file deleted since its commit is not mutated.
        files = [f for f in files if _exists(f)]
        inits = [f for f in inits if _exists(f)]
    if inits:
        names = ", ".join(map(repr, inits))
        err(f"mutmut-diff: __init__.py is never mutated, skipped: {names}")
    return files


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

    writes = args.write or args.run or args.restore
    refusal = _refused_target(args.config, writes=writes, run=args.run)
    if refusal:
        err(refusal)
        return EXIT_USAGE
    if args.restore:
        return _restore_command(args.config)

    files = _selection(args.config, args.files, base=args.base, worktree=args.worktree)
    if not files:
        err("mutmut-diff: no changed source files to mutate")
        return EXIT_NOTHING
    body = render_only_mutate(files)

    if args.run:
        with _SIGNALS.handled(), exclusive(args.config):
            return run_mutmut(args.config, body, max_survivors=args.max_survivors)
    if args.write:
        return _write_command(args.config, body)
    out(body, end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
