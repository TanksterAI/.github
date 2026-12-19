# The commands every Python repo exposes

Every Python repo answers to the same six commands, in the same order, with the
same meaning. CI, the local hooks and agents all call these and nothing else, so
"it passes here" means "it passes there".

`{run}` is the repo's runner:

- **uv repos:** `uv run --frozen` (the lock file decides the versions).
- **pip repos:** `python -m`, inside the virtual environment that
  `pip install -r requirements-dev.txt` filled.

Both forms are tested against a fixture project
(`test/test_python_standards.py`).

| Command | Runs | Fails when |
| --- | --- | --- |
| `lint` | `{run} ruff check .` | any lint finding |
| `format-check` | `{run} ruff format --check --diff .` | any file would be reformatted |
| `typecheck` | `{run} mypy` | any mypy `--strict` error (config: `[tool.mypy]`, `files`) |
| `test` | `{run} pytest` | a test fails, or pytest strict mode finds an unknown option or marker |
| `coverage` | `{run} pytest --cov --cov-report=term-missing` | line or branch coverage below `fail_under` |
| `mutation` | `{run} python scripts/mutmut-diff.py --base origin/main --run` | survivors above `--max-survivors` (report only until a repo sets one) |

## Which command runs where

| Moment | Commands | Notes |
| --- | --- | --- |
| pre-commit (staged files, a few seconds) | `lint`, `format-check` | `ruff check --fix` and `ruff format` are the local fixes |
| pre-push | `lint`, `format-check`, `typecheck`, `test` | the fast tier |
| full check | everything above plus `coverage` and `mutation` | `mutation` is the slow tier |
| pull request, scheduled | `mutation` on the diff | exit 3 means no changed source file: treat as a pass |

`mutation` needs a full git history to diff against: fetch with `fetch-depth: 0`
or run `git fetch origin main` first. mutmut 3.10.0 uses coverage.py to pick the
tests that reach each mutant on every Python version it supports. Below 3.12 it
also turns on a reentrancy guard. So 3.12 or newer is recommended for the
mutation step, not required; the repo can run it on 3.11.

If a `--run` is killed outright (SIGKILL, power loss), the `finally` that restores
`pyproject.toml` never runs and the managed block stays filled in the working
tree. Run `python scripts/mutmut-diff.py --restore` to empty it, and check
`git diff pyproject.toml` before committing.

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
| 0 | done (with `--run`: mutmut finished and survivors are within `--max-survivors`, or no limit was set) |
| 1 | survivors above `--max-survivors` |
| 2 | usage or config error (for example the managed block is missing) |
| 3 | nothing to mutate: no changed Python file under `source_paths` |
