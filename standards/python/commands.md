# The commands every Python repo exposes

The commands live in [`commands.toml`](commands.toml), once. CI, the local hooks
and `test/test_python_standards.py` all read that file, so this page says only
what each name is for and when it runs. Do not copy a command, a flag or a
threshold into a document: link to the file instead.

Two runner words appear in the file. `{run}` is the runner for a tool that runs
as a module: `uv run --frozen` in a uv repo (the lock file decides the
versions), `python -m` in a pip repo. `{bin}` is the runner for a tool that is
an executable only: the same `uv run --frozen`, or nothing in a pip repo,
whose virtual environment is on `PATH`. Both forms are tested against a
fixture project.

| Name | Purpose | Runs |
| --- | --- | --- |
| `lint` | Ruff over everything, with the rules in `ruff.toml` | pre-commit, pre-push, every PR, blocking |
| `format-check` | the formatter in check mode, showing the diff | pre-commit, pre-push, every PR, blocking |
| `typecheck` | mypy, strict, configured by `[tool.mypy]` | pre-push, every PR, blocking |
| `test` | pytest in strict mode | pre-push, every PR, blocking |
| `coverage` | pytest with branch coverage against the floor in `[tool.coverage.report]` | every PR, blocking |
| `imports` | the architecture contracts in `[tool.importlinter]` | pre-push, every PR, blocking |
| `deadcode` | code nothing uses, configured by `[tool.vulture]` | pre-push, every PR, blocking |
| `ast` | the comment and test-hygiene rules Ruff cannot express (ast-grep) | pre-commit, pre-push, every PR, blocking |
| `ratchet` | WARN-level rules (complexity, nesting) counted per rule | every PR, blocking when a count rises |
| `mutation` | mutmut on the files the branch changed | scheduled; locally before a risky change |

## Which command runs where

| Moment | Names | Notes |
| --- | --- | --- |
| pre-commit (staged files, a few seconds) | `lint`, `format-check`, `ast` | the Ruff fix and format modes are the local fixes |
| pre-push | everything above except `coverage`, `ratchet` and `mutation` | the fast tier |
| pull request | all but `mutation` | `ratchet` needs the committed baseline |
| scheduled, or by hand | `mutation` | the slow tier |

## Reading the results

- **`mutation`** needs a full git history to diff against: fetch with
  `fetch-depth: 0` or fetch the base branch first. mutmut uses coverage.py to
  pick the tests that reach each mutant on every Python version it supports.
  Below 3.12 it also turns on a reentrancy guard, so 3.12 or newer is
  recommended for this step, not required.
- **`mutation` exit codes** come from `mutmut-diff.py`: 0 done (survivors within
  `--max-survivors`, or no limit set), 1 survivors above the limit, 2 usage or
  config error (for example the managed block is missing), 3 nothing to mutate.
  Treat 3 as a pass in CI.
- If a mutation run is killed outright (SIGKILL, power loss) the managed block stays
  filled in the working tree. Run the script with `--restore`, and check
  `git diff pyproject.toml` before committing.
- Run `mutation` with the Hypothesis profile named in
  `hypothesis_example_test.py` set, so property tests are small and repeatable
  under mutmut.
- **`ratchet`** exits 0 when no count rose and 1 when one did. See
  [`../lint/ratchet.py`](../lint/ratchet.py). Counts fall for free; run the
  script with its update option in a reviewed commit to lock a fall in. The
  update never raises a count.
- **`ast`** needs the rules directory. The sync puts it at the default path the
  command reads; set `AST_GREP_CONFIG` to point elsewhere.
- Versions: [`versions.toml`](versions.toml), the only place they are written.
