# The commands every Python repo exposes

Every Python repo answers to the same six commands, in the same order, with the
same meaning. CI, the local hooks and agents all call these and nothing else, so
"it passes here" means "it passes there".

`{run}` is the repo's runner:

- **uv repos:** `uv run --frozen` (the lock file decides the versions).
- **pip repos:** `python -m`, inside the virtual environment that
  `pip install -r requirements-dev.txt` filled.

`mutation` runs a script, not a module, so it uses `{script}` instead of `{run}`:
`uv run --frozen python` in a uv repo and plain `python` in a pip repo. Never `python -m python`.

Both forms are tested against a fixture project
(`test/test_python_standards.py`).

| Command | Runs | Fails when |
| --- | --- | --- |
| `lint` | `{run} ruff check .` | any lint finding |
| `format-check` | `{run} ruff format --check --diff .` | any file would be reformatted |
| `typecheck` | `{run} mypy` | any mypy `--strict` error (config: `[tool.mypy]`, `files`) |
| `test` | `{run} pytest` | a test fails, or pytest strict mode finds an unknown option or marker |
| `coverage` | `{run} pytest --cov --cov-report=term-missing` | line or branch coverage below `fail_under` |
| `mutation` | `{script} scripts/mutmut-diff.py --base origin/main --run` | unkilled mutants above `--max-survivors`: every result but `killed` and `caught by type check` (`survived`, `no tests`, `timeout`, `suspicious`, `not checked`, ...); report only until a repo sets one |

## Which command runs where

| Moment | Commands | Notes |
| --- | --- | --- |
| pre-commit (staged files, a few seconds) | `lint`, `format-check` | `ruff check --fix` and `ruff format` are the local fixes |
| pre-push | `lint`, `format-check`, `typecheck`, `test` | the fast tier |
| full check | everything above plus `coverage` and `mutation` | `mutation` is the slow tier |
| pull request, scheduled | `mutation` on the diff | exit 3 means no changed source file: treat as a pass |

`mutation` needs the full git history to diff against. Check out with
`fetch-depth: 0`. In a clone that is already shallow, run
`git fetch --unshallow origin`; `git fetch origin main` alone does not give the
merge base. mutmut 3.10.0 uses coverage.py to pick the
tests that reach each mutant on every Python version it supports. Below 3.12 it
also turns on a reentrancy guard. So 3.12 or newer is recommended for the
mutation step, not required; the repo can run it on 3.11.

If a `--run` is killed outright (SIGKILL, power loss), the `finally` that puts the
block back never runs and the managed block stays filled in the working tree. The
killed run also leaves its lock file, `pyproject.toml.mutmut-diff.lock`, and every
write (`--write`, `--run`, `--restore`) refuses with exit 2 while it exists. Recover
in this order: check that no run is active, delete the lock file, run
`python scripts/mutmut-diff.py --restore` to put the block back as it was (the killed
run saved it in `pyproject.toml.mutmut-diff.saved`), then check
`git diff pyproject.toml` before committing. `--restore` refuses a saved copy it
cannot verify (not a regular file, or not an `only_mutate` list) and changes nothing:
compare it with `git diff pyproject.toml`, then delete it by hand. It also refuses when
anything outside the block changed since the interrupted run (you switched branch, or edited
a setting), because the saved selection belongs to the old file: so restore before you do
either, or set the block by hand and delete the copy. With no saved copy it
empties only a block this script filled: a selection of your own is left as it is.

`--run` gives mutmut a new, private cache directory each time and removes it afterwards,
because mutmut does not notice a new selection and would reuse stale results. It never
touches `mutants/`, and it refuses a `mutants_dir` setting. `mutmut show` has nothing to
read after such a run, so the run prints the changes itself. The directory is under
`TMPDIR`: if your tests look for the repository above them, point `TMPDIR` into it, at a
directory git ignores and outside `source_paths`.

Run the `mutation` command with the Hypothesis profile set, so property tests are
small and repeatable under mutmut:

```sh
HYPOTHESIS_PROFILE=mutation uv run --frozen python scripts/mutmut-diff.py --base origin/main --run
```

## Pinned tool versions

Pin exactly, in the repo's own dependency group. Renovate (`python.json`) takes
the bumps.

```
uv==0.14.0            # the installer; pin it in CI (astral-sh/setup-uv version input)
ruff==0.17.8
mypy==2.5.0
pytest==9.2.0
pytest-cov==7.1.0
hypothesis==6.177.1
mutmut==3.10.0
ty==1.5.0             # advisory only, never a gate
```

Versions were checked against PyPI on 19 December 2026.

## Exit codes of `scripts/mutmut-diff.py`

| Code | Meaning |
| --- | --- |
| 0 | done (with `--run`: mutmut finished and unkilled mutants are within `--max-survivors`, or no limit was set) |
| 1 | unkilled mutants above `--max-survivors`: every mutant `mutmut results` lists that is not `killed` or `caught by type check` (`survived`, `no tests`, `timeout`, `suspicious`, `not checked`, ...) |
| 2 | usage, config or mutmut error: the managed block is missing, has a second marker or holds another key, `--run` with a `--config` other than `./pyproject.toml`, a lock held by another run or a lock file that cannot be created, a saved selection left by an interrupted run (or one `--restore` cannot verify or remove), a failing `mutmut run` or `mutmut results`, or a managed block that could not be written or put back (a failed write leaves the config as it was; a failed put-back leaves it filled, and you run `--restore`) |
| 3 | nothing to mutate: no changed Python file under `source_paths` (a changed `__init__.py` is never mutated; a message names it) |
