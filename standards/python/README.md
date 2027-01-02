# Python tooling baseline

One lint, format, typecheck, test, property-test, coverage and mutation setup for
every Tankster AI Python repo. Everything here is free and runs locally; CI minutes
are not needed to use it.

| Role | Tool |
| --- | --- |
| Installer, lock file | uv |
| Lint and format | Ruff |
| Typecheck (the gate) | mypy, strict |
| Typecheck (advisory) | ty |
| Tests | pytest, pytest-cov |
| Property-based tests | Hypothesis |
| Mutation tests | mutmut, on the diff |

The Python floor is the one in `versions.toml`. The mutation step runs best on a newer interpreter than the floor (see `commands.md`).
Every pin, with the date it was checked against PyPI, is in `versions.toml`.

## What is in this directory

| File | Purpose |
| --- | --- |
| `pyproject.fragment.toml` | the standard tables, identical in every repo, which repos do not edit |
| `pyproject.repo.toml` | the repo-owned tables (paths, package names, the coverage floor, the mutmut block): a seed a repo copies once and then owns |
| `ruff.toml` | the Ruff tables of both files merged, for a repo with no `pyproject.toml` |
| `ruff-ratchet.toml` | the complexity rules, counted and never allowed to rise |
| `tankster_exec.py` | the one place a repository starts another program (see "Starting programs") |
| `commands.toml` | the commands every repo exposes, exactly |
| `commands.md` | what each command is for, and when it runs |
| `versions.toml` | every pinned version |
| `hypothesis_conftest.py` | the Hypothesis profiles (dev, ci, mutation), loaded before any test is collected |
| `hypothesis_example_test.py` | a property test, run under those profiles |
| `mutmut-diff.py` | puts the files a branch changed into mutmut's `only_mutate` |
| `test/` | proves all of the above, and the ast-grep rules in `lint/ast-grep/python/`, with the pinned tools |

## Adopt it in a repo

1. **Add the tools to the dev group.** Use the pins and the dev-group list in `versions.toml` (uv repos add them with the dev flag, at exactly those pins).

   Set `requires-python` to the floor in `versions.toml`, commit `uv.lock`, and add a
   `.python-version` file naming a version at or above that floor, so every machine and CI use the same interpreter.
2. **Run the sync.** From a checkout of this repository, run
   `node standards/sync/sync.mjs --target ../your-repo --write` (the flags and exit codes are in
   [the sync procedure](../sync/README.md)). Do not copy tables by hand first or afterwards:
   the sync appends the managed tables of `pyproject.fragment.toml` and, after them, the
   repo-owned tables of `pyproject.repo.toml`, and creates `pyproject.toml` if there is none.
   Where the repo already defines one of those tables, or has a config file that would shadow
   them, the sync writes nothing to `pyproject.toml` and exits 3: move those settings out, run
   it again, then set your values in the repo-owned tables.
3. **Know what the sync placed.** It owns the managed block in `pyproject.toml` (leave it as
   it is), `standards/python/commands.toml` and `versions.toml` (the check script reads them),
   `scripts/mutmut-diff.py`, `scripts/ratchet.py`, `ruff-ratchet.toml` and `.ast-grep/python/`.
   Do not edit them: a change goes into the standards repository. The repo-owned tables are
   yours. Keep the `# >>> mutmut-diff` / `# <<< mutmut-diff` markers inside `[tool.mutmut]`.
   The synced `ruff-ratchet.toml` extends `pyproject.toml`, so the Ruff tables live there.
4. **Copy the test files.** `hypothesis_conftest.py` to `tests/conftest.py`, and
   `hypothesis_example_test.py` to `tests/test_properties.py` (then replace the
   example function with your own code). Add `mutants/`, `*.mutmut-diff.lock`,
   `*.mutmut-diff.tmp` and `*.mutmut-diff.saved` to `.gitignore`.
5. **Set your package names** in the repo-owned tables (`your_package` in the import
   rules is a placeholder, and the `imports` step fails until it is real).
6. **Create the baseline.** Write the ratchet's Ruff report to a file as the `ratchet`
   command does, then run `scripts/ratchet.py` on it with its update and init options (its
   docstring shows how). Commit `ratchet-baseline.json` and put it under code owners: a
   later change can only lower it.
7. **Run the baseline once and fix what it finds**, in this order: `format-check`,
   `lint`, `typecheck`, `test`, `coverage`, `imports`, `deadcode`, `ast`, `ratchet`. See
   `commands.md`. If `mutation` later exits 2 because the managed block holds another key,
   uv has put its dependency group inside the markers: `versions.toml` says how that
   happens and how to fix it.
8. **Set the coverage floor** in `.github/quality.json`: `floors.coverage_lines`, which the
   sync seeds. The check script enforces it and refuses a change that lowers or removes it.
   A repo below the seeded value sets today's number in the same change that adds the file.
   A repo that already has the file adds the key. Keep `fail_under` in
   `[tool.coverage.report]`, a repo-owned table, at the same number for plain test runs.

9. **Install the Git hooks.** The dev group brings lefthook: run `uv run lefthook install`
   (in a pip repo, `lefthook install` inside its virtual environment) once in every clone.
   A hook that cannot find lefthook fails the commit.

### Existing repos: strict typing without a big bang

`strict = true` will report many errors on an untyped codebase. Do not turn it
down. Instead list the modules that are not clean yet in the repo's mypy table as
per-module overrides with errors ignored, each with a comment that says why, and fix
them one by one. Options inside a module are banned: mypy accepts no reason there.

Each entry is a visible debt line in review. Do not add an entry for new code.

### pip repos (a `requirements.txt` and no `pyproject.toml`)

The tool tables work in a pyproject.toml that has no `[project]` table, so the sync
creates one holding only the tables (this is tested). Put the pinned tools
in `requirements-dev.txt` and run the commands with `python -m`, as `commands.md`
shows. Moving to uv later changes only the runner. If a repo wants only Ruff, use
`ruff.toml`, which Ruff finds in the directory it runs from.

### uv repos

Under `--enforce` the check first asks uv whether the lock is current, then runs `uv run --locked`; both fail
when the lock file is out of date; `--frozen`, used otherwise, runs an outdated lock as it is. To upgrade
a tool, change its pin, run `uv lock`, and commit both.

## Starting programs

Ruff's check on `subprocess` calls reports every one whose arguments are not written out as literals, however carefully
they were built, and says nothing about asyncio's process calls, `os.posix_spawn` or `pty.spawn`. So the lint tables ban
all of them outside one module, `tankster_exec`, the only place that needs the exception. It runs a program from a fixed
list with an argument list, no shell, closed stdin, captured output and a required timeout.

A repository that starts a program opts in once, by running the sync with the `exec` profile, which puts
`tankster_exec/__init__.py` at its root. Then add `tankster_exec` to the packages it builds and ships, and to the mypy
and vulture paths, not to coverage: the standards test it. A new program is a new member of `Tool`, changed in the standards.

Limits: this is a lint rule, so where a repository lints only what changed, an unchanged file keeps its old calls; it
does not follow `importlib.import_module`, `loop.subprocess_exec` or `loop.subprocess_shell` (which runs a shell),
nor anything deliberately roundabout; and what the module does not check is listed at its top.

## Mutation testing on the diff

mutmut 3 reads `only_mutate` from `[tool.mutmut]` and has no diff flag.
`mutmut-diff.py` closes the gap:

The helper has two modes: a dry mode that prints what it would mutate, and a run mode
that writes the managed block, mutates, reports and puts the block back. Both are
explained in `mutmut-diff.py` and the commands file.

- It keeps only Python files under `source_paths`: no tests, no deleted files, no
  `do_not_mutate` matches.
- It never writes an empty list. An empty `only_mutate` means "mutate everything",
  so "nothing changed" is exit code 3 and nothing is written.
- File names are escaped, so a file called `a[1].py` matches only itself. The
  rendered line is a valid TOML string for any name, including emoji and
  control characters.
- A changed `__init__.py` is not mutated either. The script names each one it skips, so
  keep logic out of those files.
- Test files are never selected: anything under a `tests/` or `test/` directory,
  `test_*.py`, `*_test.py` and `conftest.py`. A source root of `.` selects the
  whole tree.
- The run mode works only on `./pyproject.toml`, the file mutmut reads. Given another
  config path, it refuses with exit 2 and writes nothing.
- The run mode puts the managed block back as it was, and only the block, even if mutmut
  or the write fails; edits made to the rest of `pyproject.toml` meanwhile are kept.
  If the run is killed outright the block stays filled: the restore mode empties it
  (see `commands.md`).
- Paths are relative to the directory it runs in (git's relative mode), so it also
  works when `pyproject.toml` is in a subdirectory of the repository.
- One run at a time: every write takes `pyproject.toml.mutmut-diff.lock` beside
  the config, and a second run refuses with exit 2 while it exists. This is a
  guard, not isolation: an owner editing the same file in the moment between the
  script's read and its replace can still lose that edit. Keep the config idle
  while a run goes. The replace itself is atomic: a failed write leaves the old
  file whole.
- A failing `mutmut run` or `mutmut results` is an error (exit 2), whatever code
  mutmut itself returned; a failing `mutmut results` prints its stderr. The managed
  block is put back either way. If it cannot be put back, the run exits 2 too.
- It reports every mutant that is not killed (`survived`, `no tests`, `timeout`,
  `suspicious`, `not checked`, and any other status `mutmut results` lists), and exits 0.
  `--max-survivors N` turns the report into a gate on their sum. Only a killed mutant, or one
  `caught by type check`, passes; a timeout or an unchecked mutant counts like a survivor. Start with report only, as the standards research recommends, and set a
  limit only after a repo's real run times are known.
- Hypothesis tests run under the `mutation` profile (`HYPOTHESIS_PROFILE=mutation`),
  which `tests/conftest.py` registers before any test module is collected.
- Code outside functions is not mutated by mutmut 3. That is a mutmut limit, not a
  gap in this setup.

## What the `ast` scan reads

The scan reads every file, hidden and ignored ones too, and leaves out only what git both
ignores and does not track. It follows no link: a linked directory or source file must
resolve to code that is read at its own path, or the command fails with "a link to code
the scan does not read".

An untracked link to a directory is left alone when the ignore rules would leave it out if
it were a directory, as with a `node_modules` or `target` linked from another checkout and
ignored as `node_modules/` or `/target/`. git does not match a pattern ending in a slash
against a link, so the command asks it about a directory of that name, in a temporary copy
of the ignore files. A link that git tracks, staged or committed, is always checked.

## Known limits of the ast-grep rules

The rules read one file's syntax, not its types or its imports, so these get past them.
Review still has to catch them.

- **Aliases.** `import time as t`, `import datetime as d`, `import uuid as u`,
  `from contextlib import suppress as quiet`, and a name bound in the file, such as
  `m = pytest.mark`. (Aliasing `pytest`, `unittest`, `random` or `mark` in an import is
  refused.)
- **Skips by another road.** `__test__ = False`, `collect_ignore`, `pytest.exit`,
  `@unittest.case.skip` and `from _pytest.outcomes import skip`.
- **Randomness.** NumPy's global generator and an unseeded `default_rng()`, `secrets`,
  `os.urandom`, and an explicit `None` seed: `random.Random(None)`, `random.seed(None)`.
- **Clocks.** `time.localtime()` and the other `time` calls that read the clock without
  naming it.
- **Casts.** The keyword form, `cast(typ=Any, val=x)`.
- **Assertions that prove nothing.** `assert 1 == 1`, or an assertion no path reaches. Only
  `assert True` is refused.

## Not included on purpose

- **No `mypy.ini`.** `[tool.mypy]` in the baseline covers it, and a second place to
  configure the same tool drifts.
- **No Ruff `ANN` or `D` rules.** `mypy --strict` already requires annotations;
  docstring rules are a style choice for each repo.
- **No second typechecker as a gate.** ty runs advisory only (for example in a
  pre-commit hook for speed); one checker decides pass or fail.
- **No pip-audit, bandit or safety.** osv-scanner and gitleaks run in the shared
  security workflow, and Ruff's `S` rules cover the local bandit checks.
- **No pytest-randomly, xdist, asyncio or testmon.** Add them per repo when a repo
  needs them.
- **No workflow changes.** Wiring these commands into `python-ci` is a separate
  change that adds opt-in inputs. Until then repos run the commands from their own
  `verify` step.
- **No coverage ratchet automation.** The floor is a number in `pyproject.toml`;
  raising it is a reviewed change.

## Test it

```sh
python3 standards/python/test/test_python_standards.py
python3 standards/python/test/test_lint_rules.py
python3 standards/python/test/test_static.py
```

The first two need `uv` and network access to PyPI. The first builds a throwaway
project in a temp directory, installs the pinned tools there, and checks that:

- Ruff accepts both configs, passes clean code, and fails lint and format errors;
- mypy passes typed code and fails untyped code and bare `type: ignore`;
- pytest runs strict, the Hypothesis example passes and a broken property is caught;
- coverage enforces its floor with branch coverage;
- `mutmut-diff.py` selects the right files (also from a subdirectory and with
  non-ASCII names), writes only its block, refuses to write
  an empty list, and drives a real mutmut run that mutates only the changed file;
- the commands in `commands.toml` pass on the fixture, in both runner forms.

Set `STD_PY_KEEP=1` to keep the temp directory. The second proves every lint rule
on a bad and a good sample, and the third that nothing is stated twice.

The ratchet trusts the committed baseline file, so an adopting repo puts that file
under code owners: a change that raises a count in it needs a reviewer.
