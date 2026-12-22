# Go tooling baseline

Configs and commands for every Go repo in the organisation. Nothing in this
directory runs by itself: a repo adopts it by copying the files (the org-wide
sync is a separate change).

## Versions

Pinned once, in [`versions.toml`](versions.toml): the Go toolchain, the tools
installed with `go install`, the optional layer checker and the property-test
library. They were checked against the Go proxy and go.dev when this baseline
was written. No other file repeats them, so nothing can drift; a test fails if
one does. The formatter is bundled with the linter, so its version follows the
linter's; the vet check ships with the toolchain. All tools are free and open
source.

## Files

| File | Goes to | Purpose |
|---|---|---|
| `.golangci.yml` | repo root | the house lint rules and the formatter, for golangci-lint |
| `.golangci-ratchet.yml` | repo root | complexity, nesting and length: measured, never denied |
| `.gremlins.yaml` | repo root | mutation testing: workers, timeouts, exclusions, efficacy gate |
| `go-arch-lint.example.yml` | `.go-arch-lint.yml`, only if the repo has layers | which of your own components may depend on which |
| `rapid_example_test.go` | next to the code under test | the shape of a property test |
| `commands.toml` | read by CI, hooks and tests | the exact commands every repo exposes; `commands.md` explains them |
| `versions.toml` | not copied | pinned versions, written once |
| `test/` | not copied | proves all of the above on bad and good samples |

The comment rules, the test-hygiene rules and the ratchet script are shared
with the other languages: `../lint/ast-grep/go/` goes to `.ast-grep/go/` and
`../lint/ratchet.py` to `scripts/ratchet.py`.

## House lint rules

The rules live in the configs and nowhere else; this table says which file
holds which kind.

| Rule family | Where it is enforced |
|---|---|
| Swallowed errors, unchecked type assertions, debug output left in, TODO markers, commented-out code, magic numbers, boolean flag parameters, too many parameters, unused code, test hygiene | linters in `.golangci.yml`, run by the lint command |
| Escapes (`//nolint`) | must name the linter and give a reason, and must suppress something |
| `unsafe` | an import ban in `.golangci.yml`; lifting it is a design change, not a line of code |
| Complexity, nesting, function length | `.golangci-ratchet.yml`, counted by the ratchet command against `ratchet-baseline.json` |
| Ticket ids and banner comments in comments; sleeps, wall clock, unseeded randomness and missing assertions in tests | ast-grep rules, run by the ast command |
| Import boundaries | `internal/` (the compiler enforces it), per-directory import bans in `.golangci.yml`, and `go-arch-lint` for layers between your own components |

Go has no nested ternary, so there is no rule for one.

**The ast-grep rules have no escape.** An `ast-grep-ignore` comment can switch
every one of them off, for one line or a whole file. So the ast command fails
when any `.go` file contains that text, whatever the spelling: in a comment, a
string or prose, with or without a rule id or a reason. It searches every `.go`
file, build output included. Fix the code the rule reports, or change the rule
here.

**An ignore file hides nothing from the rules.** The scan reads hidden files
and ignored files. It leaves
out only what git both ignores and does
not track. No link is followed: a linked directory or `.go` file must resolve
to code that is read at its own path, or the command fails. The exception is an
untracked link to a directory that the ignore rules would leave out if it were a
directory (`vendor/`), as a shared or worktree setup makes.

### Not lintable

Say so rather than pretend. These stay in the repo's `AGENTS.md` by pointer to
the house standard, and in review:

- **Functional style** (pure functions, immutability by default, composition
  over inheritance). No linter can judge it.
- **Naming quality**, and **whether a package boundary is the right one**: the
  tools only enforce the boundaries a repo declares.
- **Test quality beyond hygiene.** Mutation testing measures it; no linter does.

### Research claims that did not hold

Recorded so nobody repeats the dead end:

- The boolean-flag rule did not fire because the linter only runs a rule that
  is listed by name; once listed it fires on a bool parameter.
- The commented-out-code check did not fire because it belongs to an
  experimental group that is off until enabled by name; once enabled it fires
  on a commented statement (it recognises a single statement, not every line of
  a commented block).
- By default only one finding per line is reported, so a second rule on the
  same line looked as if it had not fired; the config turns that off.
- A rule that matches a function call in an ast-grep pattern needs a
  statement context, or Go's parser reads the call as a type conversion.

## Adopt in a repo

1. Copy the three YAML configs to the repo root. Copy `.go-arch-lint.yml` only
   if the repo has layers.
2. Run the format command once, in its own commit, so later diffs are clean.
3. Run the lint command and fix. For a justified exception use `//nolint` with
   the linter's name and a reason. Do not loosen the config to make a change
   pass.
4. Record the ratchet baseline once, in a reviewed commit, with the ratchet
   script's init option; later changes only lower it.
5. Add the property-test library, pinned exactly as in `versions.toml`, to a
   package with logic to test, and start from `rapid_example_test.go`. Commit
   `testdata/rapid/`.
6. Install the tools with `go install MODULE@vVERSION`, taking each module and
   version from `versions.toml`.
7. Expose the commands under the repo's own task runner with the same names.

## Deliberate omissions

- **No separate gofumpt install:** the linter's formatter runs it.
- **No `govulncheck`:** osv-scanner already reads `go.sum`.
- **No mutation testing on every PR:** it rebuilds per mutant. Local diff runs and nightly only.
- **No coverage floor in the baseline:** each repo sets its own and ratchets it up.
- **No `testifylint`:** not every repo uses the library; add it where it does.
- **No race detector in the baseline commands:** it needs cgo; a repo that has it adds it to its own test command.

## Test it

```sh
python3 standards/go/test/static_checks.py          # no Go needed
python3 standards/go/test/lint_rules.py             # builds the pinned tools on first run
REQUIRE_ALL=1 python3 standards/go/test/lint_rules.py   # a missing tool is a failure (for CI)
```

`lint_rules.py` runs the real pinned linter, formatter, ast-grep, gremlins,
the property-test library and the layer checker over a bad and a good sample
for every rule: a bad sample must fire its rule, a good one must be silent,
and every enabled linter and every named rule must have a bad sample. It also
runs the shipped commands on a small module that carries the shipped property
test. `STD_GO_BIN` points it at a directory that already holds the tools, and
`STD_GO_DIR` at another copy of the lint configuration, to show the samples
fail against a configuration that lacks the rules.

`static_checks.py` fails if any text file here repeats a version, threshold,
command, tool flag, linter name or rule name that a config file already holds
(Markdown, comments and scripts included, even when a command is wrapped over
lines).
