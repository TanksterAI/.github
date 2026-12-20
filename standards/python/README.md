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
| `pyproject.repo.toml` | the repo-owned tables (paths, package names, the mutmut block): a seed a repo copies once and then owns |
| `ruff.toml` | the Ruff tables of both files merged, for a repo with no `pyproject.toml` |
| `commands.md` | the commands every repo exposes, and when each runs (the commands themselves are in `commands.toml`) |
| `hypothesis_example_test.py` | a property test with the CI, dev and mutation profiles |
| `mutmut-diff.py` | puts the files a branch changed into mutmut's `only_mutate` |
| `test/test_python_standards.py` | proves all of the above on a fixture project |

## Adopt it in a repo

1. **Add the tools to the dev group.** Use the pins and the dev-group list in `versions.toml` (uv repos add them with the dev flag, at exactly those pins).

   Set `requires-python` to the floor in `versions.toml`, commit `uv.lock`, and add a
   `.python-version` file naming a version at or above that floor, so every machine and CI use the same interpreter.
2. **Merge the tables.** Copy every table from `pyproject.fragment.toml` into
   `pyproject.toml` and leave them as they are. Copy every table from
   `pyproject.repo.toml` once, then set its paths and package names for the repo:
   from then on the repo owns them. Every table is in exactly one of the two
   files. Keep the `# >>> mutmut-diff` / `# <<< mutmut-diff` markers, which sit
   inside the `[tool.mutmut]` table of the repo file.
3. **Copy two files.** `mutmut-diff.py` to `scripts/mutmut-diff.py`, and
   `hypothesis_example_test.py` to `tests/test_properties.py` (then replace the
   example function with your own code). Add `mutants/` to `.gitignore`.
4. **Run the baseline once and fix what it finds**, in this order: `format-check`,
   `lint`, `typecheck`, `test`, `coverage`. See `commands.md`.
5. **Set the coverage floor to today's number**, not the 80 in the fragment, if the
   repo is below it. The floor only goes up.

### Existing repos: strict typing without a big bang

`strict = true` will report many errors on an untyped codebase. Do not turn it
down. Instead list the modules that are not clean yet in the repo's mypy table as
per-module overrides with errors ignored, and fix them one by one.

Each entry is a visible debt line in review. Do not add an entry for new code.

### pip repos (a `requirements.txt` and no `pyproject.toml`)

The tool tables work in a pyproject.toml that has no `[project]` table, so create
one with just the tables from the two files (this is tested). Put the pinned tools
in `requirements-dev.txt` and run the commands with `python -m`, as `commands.md`
shows. Moving to uv later changes only the runner. If a repo wants only Ruff, use
`ruff.toml`, which Ruff finds in the directory it runs from.

### uv repos

`uv run --frozen` never changes the lock file, so a CI run cannot drift. To upgrade
a tool, change its pin, run `uv lock`, and commit both.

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
- File names are escaped, so a file called `a[1].py` matches only itself.
- The run mode puts the managed block back as it was, and only the block, even if mutmut
  or the write fails; edits made to the rest of `pyproject.toml` meanwhile are kept.
  If the run is killed outright the block stays filled: the restore mode empties it
  (see `commands.md`).
- Paths are relative to the directory it runs in (git's relative mode), so it also
  works when `pyproject.toml` is in a subdirectory of the repository.
- It reports survivors and exits 0. A survivor limit turns the report into a
  gate; start with report only, as the standards research recommends, and set a
  limit only after a repo's real run times are known.
- Hypothesis tests run under the `mutation` profile (`HYPOTHESIS_PROFILE=mutation`):
  20 examples, `derandomize=True`.
- Code outside functions is not mutated by mutmut 3. That is a mutmut limit, not a
  gap in this setup.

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
```

Needs `uv` and network access to PyPI. It builds a throwaway project in a temp
directory, installs the pinned tools there, and checks that:

- Ruff accepts both configs, passes clean code, and fails lint and format errors;
- mypy passes typed code and fails untyped code and bare `type: ignore`;
- pytest runs strict, the Hypothesis example passes and a broken property is caught;
- coverage enforces its floor with branch coverage;
- `mutmut-diff.py` selects the right files (also from a subdirectory and with
  non-ASCII names), writes only its block, refuses to write
  an empty list, and drives a real mutmut run that mutates only the changed file;
- every command in `commands.md` passes on the fixture, in both runner forms.

Set `STD_PY_KEEP=1` to keep the temp directory.
