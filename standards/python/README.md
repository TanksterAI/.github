# Python tooling baseline

One lint, format, typecheck, test, property-test, coverage, mutation and
architecture setup for every Tankster AI Python repo. Everything here is free
and runs locally; CI minutes are not needed to use it.

Versions are pinned once, in [`versions.toml`](versions.toml): the tools, the
Python floor and which of them go into a repo's dev group. No other file repeats
them, and a test fails if one does. The same holds for rule names, thresholds
and commands: they live in the config files below, and prose points to them.

| Role | Tool |
| --- | --- |
| Installer, lock file | uv |
| Lint and format | Ruff |
| Typecheck (the gate) | mypy, strict |
| Typecheck (advisory) | ty |
| Tests, coverage | pytest, pytest-cov |
| Property-based tests | Hypothesis |
| Mutation tests | mutmut, on the diff |
| Architecture contracts | import-linter |
| Dead code | vulture |
| Comment and test-hygiene rules | ast-grep |

## What is in this directory

| File | Purpose |
| --- | --- |
| `versions.toml` | every pinned version, written once |
| `commands.toml` | the commands every repo exposes; `commands.md` explains them |
| `pyproject.fragment.toml` | the Ruff, mypy, import-linter, vulture, pytest, coverage and mutmut tables repos merge into `pyproject.toml` |
| `ruff.toml` | the same Ruff table for a repo with no `pyproject.toml` |
| `ruff-ratchet.toml` | the WARN-level rules (complexity, nesting) run on their own, for the ratchet |
| `hypothesis_example_test.py` | a property test with the CI, dev and mutation profiles |
| `mutmut-diff.py` | puts the files a branch changed into mutmut's `only_mutate` |
| `../lint/ast-grep/python/` | the ast-grep rules, with the config that loads them |
| `../lint/ratchet.py` | the per-rule count ratchet, shared by every language |
| `test/` | proves all of the above on samples and a fixture project; not copied |

## Which rule does what

Every owner rule is a line in a config file, and the comment in that file says
which family enforces it. This is the map from rule to tool; the codes and
thresholds are in the files named here, not on this page.

| Owner rule | Enforced by |
| --- | --- |
| type escapes need a code and a written reason, no `Any` in signatures | Ruff (`ruff.toml`), mypy's error codes in the fragment, and the ast-grep rule for ignore comments |
| no swallowed errors; a handler that runs real logic is allowed | Ruff, with typed exceptions checked too |
| no commented-out code, TODO markers, ticket ids or banner comments | Ruff for the first two, ast-grep for the others |
| no debug output left in | Ruff |
| no unused or dead code | Ruff for imports, variables and arguments; vulture for functions and classes |
| no magic numbers | Ruff, in source (tests compare to literals freely) |
| few positional parameters, no boolean flags | Ruff, thresholds in `ruff.toml` |
| nested ternaries, deep nesting, complexity | ast-grep for ternaries; the ratchet for nesting and complexity |
| test hygiene: asserts, no sleeps, wall clock or unseeded randomness, skips with a reason, Hypothesis settings in profiles | ast-grep, scoped to test files |
| import boundaries, no deep imports past a package's public `__init__` | import-linter contracts in the fragment, and Ruff for relative imports |

## Not lintable: AGENTS.md carries these by pointer

- **Functional style.** Python has no immutability or purity checker. The
  nearest tools (frozen dataclasses, mypy) are conventions, not gates.
- Which names are good, what counts as a backwards-compatibility shim, and when
  a type should be a `NewType`.
- Magic strings. Ruff finds numbers in comparisons only.

## Adopt it in a repo

1. **Add the tools to the dev group**, taking each name and version from
   `versions.toml` (its dev-group list says which). For uv repos that is one
   `uv add --dev` with the pinned specifiers. Set `requires-python` to the
   floor in `versions.toml`, commit `uv.lock`, and add `.python-version` so every
   machine and CI use the same interpreter.
2. **Merge the tables.** Copy each table from `pyproject.fragment.toml` into
   `pyproject.toml`. Change only the lines marked `repo-specific` (source paths,
   package names, layers, forbidden packages). Keep the mutmut markers.
3. **Copy the scripts and files.** `mutmut-diff.py` and `../lint/ratchet.py` to
   `scripts/`, `ruff-ratchet.toml` to the root (point its `extend` line at
   `pyproject.toml` when the repo has no `ruff.toml`), the ast-grep rules
   directory to the path `commands.toml` reads, and
   `hypothesis_example_test.py` to `tests/test_properties.py`. Add `mutants/`
   to `.gitignore`.
4. **Run the baseline once and fix what it finds**, in the order of the
   commands table. For an existing repo, record the ratchet baseline once with
   the script's init option, in its own commit, and set the coverage floor to
   today's number: it only goes up.
5. **Wire the commands** into the repo's task runner under the same names.

### Existing repos: strict typing without a big bang

`strict` will report many errors on an untyped codebase. Do not turn it down.
List the modules that are not clean yet and fix them one by one:

```text
[[tool.mypy.overrides]]
module = ["legacy_pkg.old_module"]
ignore_errors = true        # remove this entry when the module is clean
```

Each entry is a visible debt line in review. Do not add an entry for new code.

### pip repos (a `requirements.txt` and no `pyproject.toml`)

The tool tables work in a `pyproject.toml` that has no project table, so create
one with just the tables from the fragment (this is tested). Put the pinned
tools in `requirements-dev.txt` and run the commands with the pip runner words.
Moving to uv later changes only the runner.

## Mutation testing on the diff

mutmut reads `only_mutate` from its table and has no diff option.
`mutmut-diff.py` closes the gap: it keeps only Python files under the source
paths, never writes an empty list (an empty list means "mutate everything", so
"nothing changed" is its own exit code), escapes file names, and puts the
original config back even if mutmut fails. It reports survivors and, unless a
limit is given, exits 0: start with report only. Code outside functions is not
mutated by mutmut; that is a mutmut limit, not a gap in this setup.

## Not included on purpose

- **No `mypy.ini`.** The fragment covers it, and a second place to configure the
  same tool drifts.
- **No Ruff `ANN` or `D` families beyond the one rule for `Any`.** mypy strict
  already requires annotations; docstring rules are each repo's choice. TD is
  off because the markers it polices the format of are banned outright.
- **No second typechecker as a gate.** ty runs advisory only.
- **No pip-audit, bandit or safety.** osv-scanner and gitleaks run in the shared
  security workflow, and Ruff's security family covers the local checks.
- **No pytest-randomly, xdist, asyncio or testmon.** Add per repo when needed.
- **No workflow changes.** Wiring these commands into `python-ci` is a separate
  change.
- **No coverage ratchet automation.** The floor is a number in `pyproject.toml`;
  raising it is a reviewed change.

## Test it

```sh
python3 standards/python/test/test_static.py        # no tools needed
python3 standards/python/test/test_python_standards.py   # a fixture project, needs uv and PyPI
python3 standards/python/test/test_lint_rules.py     # every rule on a bad and a good sample
python3 standards/lint/test/test_ratchet.py
```

`REQUIRE_ALL=1` turns a missing `uv` from a skip into a failure (for CI). The
rule tests install the pinned tools into a temporary environment and run them on
the samples in `test/lint-cases`: a bad sample must fire its rule, a good one
must stay quiet under the whole config, and every selected rule, enabled error
code and ast-grep rule must have both. Set `STD_PY_DIR` to another copy of this
directory to run the same samples against it. `STD_PY_KEEP=1` keeps the
temporary directories.
