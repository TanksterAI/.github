# Python tooling baseline

One lint, format, typecheck, test, property-test, coverage and mutation setup for
every Tankster AI Python repo. Everything here is free and runs locally; CI minutes
are not needed to use it.

| Role | Tool | Pin |
| --- | --- | --- |
| Installer, lock file | uv | `uv==0.14.0` |
| Lint and format | Ruff | `ruff==0.17.8` |
| Typecheck (the gate) | mypy, `strict = true` | `mypy==2.5.0` |
| Typecheck (advisory) | ty | `ty==1.5.0` |
| Tests | pytest, pytest-cov | `pytest==9.2.0`, `pytest-cov==7.1.0` |
| Property-based tests | Hypothesis | `hypothesis==6.177.1` |
| Mutation tests | mutmut, on the diff | `mutmut==3.10.0` |

Python floor: **3.11**. The mutation step is best on 3.12 or newer, and works on 3.11 (see `commands.md`).
Versions were checked against PyPI on 19 December 2026.

## What is in this directory

| File | Purpose |
| --- | --- |
| `pyproject.fragment.toml` | the standard tables, identical in every repo, which repos do not edit |
| `pyproject.repo.toml` | the repo-owned tables (paths, package names, the mutmut block): a seed a repo copies once and then owns |
| `ruff.toml` | the Ruff tables of both files merged, for a repo with no `pyproject.toml` |
| `commands.md` | the six commands every repo exposes, and when each runs |
| `hypothesis_conftest.py` | the Hypothesis profiles (dev, ci, mutation), loaded before any test is collected |
| `hypothesis_example_test.py` | a property test, run under those profiles |
| `mutmut-diff.py` | puts the files a branch changed into mutmut's `only_mutate` |
| `test/test_python_standards.py` | proves all of the above on a fixture project |

## Adopt it in a repo

1. **Add the tools to the dev group.** uv repos:

   ```sh
   uv add --dev ruff==0.17.8 mypy==2.5.0 pytest==9.2.0 pytest-cov==7.1.0 \
     hypothesis==6.177.1 mutmut==3.10.0
   ```

   Set `requires-python = ">=3.11"`, commit `uv.lock`, and add `.python-version`
   (`3.12` is a good value) so every machine and CI use the same interpreter.
2. **Merge the tables.** Copy every table from `pyproject.fragment.toml` into
   `pyproject.toml` and leave them as they are. Copy every table from
   `pyproject.repo.toml` once, then set its paths and package names for the repo:
   from then on the repo owns them. Every table is in exactly one of the two
   files. Keep the `# >>> mutmut-diff` / `# <<< mutmut-diff` markers, which sit
   inside the `[tool.mutmut]` table of the repo file.
3. **Copy three files.** `mutmut-diff.py` to `scripts/mutmut-diff.py`,
   `hypothesis_conftest.py` to `tests/conftest.py`, and `hypothesis_example_test.py`
   to `tests/test_properties.py` (then replace the example function with your own
   code). Add `mutants/`, `*.mutmut-diff.lock`, `*.mutmut-diff.tmp` and
   `*.mutmut-diff.saved` to `.gitignore`.
4. **Run the baseline once and fix what it finds**, in this order: `format-check`,
   `lint`, `typecheck`, `test`, `coverage`. See `commands.md`.
5. **Set the coverage floor to today's number**, not the 80 in the fragment, if the
   repo is below it. The floor only goes up.

### Existing repos: strict typing without a big bang

`strict = true` will report many errors on an untyped codebase. Do not turn it
down. Instead list the modules that are not clean yet and fix them one by one:

```toml
[[tool.mypy.overrides]]
module = ["legacy_pkg.old_module"]
ignore_errors = true                      # remove this entry when the module is clean
```

Each entry is a visible debt line in review. Do not add an entry for new code.

### pip repos (a `requirements.txt` and no `pyproject.toml`)

The tool tables work in a pyproject.toml that has no `[project]` table, so create
one with just the tables from the two files (this is tested). Put the pinned tools
in `requirements-dev.txt` and run the commands with `python -m`, as `commands.md`
shows. Moving to uv later changes only the runner. If a repo wants only Ruff, use
`ruff.toml` and `ruff check --config ruff.toml`.

### uv repos

`uv run --frozen` never changes the lock file, so a CI run cannot drift. To upgrade
a tool, change its pin, run `uv lock`, and commit both.

## Mutation testing on the diff

mutmut 3 reads `only_mutate` from `[tool.mutmut]` and has no diff flag.
`mutmut-diff.py` closes the gap:

```sh
python scripts/mutmut-diff.py --base origin/main            # print what it would mutate
python scripts/mutmut-diff.py --base origin/main --run      # write, mutate, report, restore
```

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
- `--run` works only on `./pyproject.toml`, the file mutmut reads. Given another
  `--config`, it refuses with exit 2 and writes nothing.
- `--run` puts the managed block back as it was, and only the block, even if mutmut
  or the write fails; edits made to the rest of `pyproject.toml` meanwhile are kept.
  If the run is killed outright the block stays filled: run `--restore` (see
  `commands.md`).
- Paths are relative to the directory it runs in (`git diff --relative`), so it also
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
