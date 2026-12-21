# The commands every Python repo exposes

Every Python repo answers to the same commands, with the same meaning. The
commands themselves are written once, in `commands.toml`; CI, the local hooks and
agents read that file, so "it passes here" means "it passes there". This page
says only what each name is for and when it runs.

The runner is the repo's: a uv repo runs the commands through its lock file, a
pip repo runs them from the virtual environment it installed. Both forms are
tested against a fixture project (`test/test_python_standards.py`).

| Name | Purpose | Fails when |
| --- | --- | --- |
| `lint` | the Ruff lint rules | any lint finding |
| `format-check` | the Ruff formatter, as a check | any file would be reformatted |
| `typecheck` | mypy in strict mode, the one typecheck gate | any strict error |
| `test` | pytest in strict mode | a test fails, or strict mode finds an unknown option or marker |
| `coverage` | line and branch coverage | coverage below the floor in the repo's config |
| `mutation` | mutation testing on the files the branch changed | survivors above the repo's limit (report only until a limit is set) |
| `imports` | import-linter contracts: layers and forbidden imports | a contract is broken |
| `deadcode` | vulture: code nothing uses | an unused function or class above the configured confidence |
| `ast` | the ast-grep rules Ruff cannot express (comments, test hygiene, escapes) | a rule finds a match |
| `ratchet` | WARN-level complexity counted per rule and never allowed to rise | a count rose, or the count could not be read |

The `mutation` command runs a script rather than a module, so its runner is the
interpreter: run through the lock file in a uv repo, plain `python` in a pip repo.

## Which command runs where

| Moment | Commands | Notes |
| --- | --- | --- |
| pre-commit (staged files, a few seconds) | `lint`, `format-check` | Ruff's own fix mode and formatter are the local fixes |
| pre-push | `lint`, `format-check`, `typecheck`, `test`, `imports`, `deadcode`, `ast` | the fast tier |
| full check | everything above plus `coverage`, `ratchet` and `mutation` | `mutation` is the slow tier |
| pull request, scheduled | `mutation` on the diff | no changed source file is a pass, not a failure |

`mutation` needs the full git history to diff against. Check out with full depth.
In a clone that is already shallow, unshallow it; fetching the base branch alone
does not give the merge base. The mutation tool's selection of tests is best on a
newer interpreter than the floor; the floor is enough to run it.

If a mutation run is killed outright (SIGKILL, power loss), the managed block stays
filled in the working tree. The killed run also leaves its lock file,
`pyproject.toml.mutmut-diff.lock`, and every write refuses while it exists.
Recover in this order: check that no run is active, delete the lock file, run
`python scripts/mutmut-diff.py --restore` to put the block back as it was (the
killed run saved it in `pyproject.toml.mutmut-diff.saved`), then check the diff of
the config file before committing. `--restore` refuses a saved copy it cannot verify
(not a regular file, or not an `only_mutate` list) and changes nothing: compare it
with the diff, then delete it by hand.

Run `mutation` with the `HYPOTHESIS_PROFILE` environment variable set to
`mutation`, so property tests are small and repeatable under mutmut.

Pins are in `versions.toml`, and the bumps are taken by the repo's dependency
updater. Exit codes of the helper are documented in its own docstring.
