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

## Which command runs where

| Moment | Commands | Notes |
| --- | --- | --- |
| pre-commit (staged files, a few seconds) | `lint`, `format-check` | Ruff's own fix mode and formatter are the local fixes |
| pre-push | `lint`, `format-check`, `typecheck`, `test`, `imports`, `deadcode`, `ast` | the fast tier |
| full check | everything above plus `coverage`, `ratchet` and `mutation` | `mutation` is the slow tier |
| pull request, scheduled | `mutation` on the diff | no changed source file is a pass, not a failure |

`mutation` needs a full git history to diff against: fetch with full depth, or
fetch the base branch first. The mutation tool's selection of tests is best on a
newer interpreter than the floor; the floor is enough to run it.

If a mutation run is killed outright, the block that holds the changed files stays
filled in the working tree. The restore mode of the helper empties it; check the
diff of the config file before committing.

Pins are in `versions.toml`, and the bumps are taken by the repo's dependency
updater. Exit codes of the helper are documented in its own docstring.
