# check.mjs: one command, the same locally and in CI

`node standards/check/check.mjs` detects the languages in a repository, runs
each one's uniform commands, prints a summary and exits with a code a hook or a
CI step can act on. `--help` lists the modes and options; that output is the
single description of them. The policy it applies is `.github/quality.json`,
described by `quality.schema.json` (defaults live there) with a worked example
in `quality.example.json`. This file states no value that either of those
holds: read them.

## Language commands

Python, Rust and Go steps run the command strings in
`standards/<language>/commands.toml`, read from the directory next to this file
(never from the repository being checked, whose copy can be a pull request's
own), by the names that file gives them. A language whose file is missing gets
MISSING for each of its steps (Python keeps its built-in commands and skips the
steps only the file defines). `sh -c` is used only for those strings, never with
text from a pull request or an agent interpolated into them: the base ref
reaches them as `BASE_REF`, after a safe-name check. The Rust toolchain channel
and the pinned ast-grep version come from `versions.toml` there. ast-grep is
checked against that pin and reported MISSING on a mismatch; this script makes
no network call, so it never installs it. A ratchet fails the run only when a
count rose (its exit 1); any other failure, such as a missing baseline, is a
warning: the baseline is created once, with `--init`, in a reviewed commit. Go's
`arch` step runs only for a repository that has a `.go-arch-lint.yml`.

The Python mutation wrapper (`mutmut-diff.py`) is taken from next to this file,
else from the base commit, never from the working tree.

## What the sync must ship next to this file

The managed copies this script reads sit beside it: `standards/<language>/`
(the command and version files named above) and
`standards/pr-policy/limits.json`, which the size alarm reads from there. When
the copy beside the script lies inside the checked repository (as it does in the
organisation's own repository) it is the pull request's own, so the base
commit's copy is read instead, then built-in defaults. A copy outside the
repository (the pinned action checkout) is trusted. The repository's
`.github/pr-policy.json` is read from the base commit and may only tighten the
limits that file lists.

## Size alarm

`--size-alarm` counts the way the pull request policy does: the merge base
against the working tree, plus untracked files. Source lines leave out comment,
blank and whitespace-only lines (the `comment_syntax` table in `limits.json`),
tests, and the `non_source` groups; the total sums every line outside `exclude`.
What each group applies to, and every limit, is in `limits.json`; read it there.

## Where it lives

The one canonical path in a repository is `standards/check/check.mjs`. The
lefthook file, the agent hooks (`agent-hook.md`) and the `quality` action all
use it.

## The ratchet must be verifiable

A pull request may not loosen `.github/quality.json`; `check.mjs` compares it
with the file on the base commit. If the base ref cannot be resolved (a shallow
checkout, a wrong branch name) or the base file is unusable, nothing can be
compared. That is printed as `ratchet NOT VERIFIED` and recorded in the JSON
output, never passed over quietly. With `--enforce` (what the CI enforce lane
passes) it exits 2; without it, or with `--advisory`, it is a warning and the
exit code is unchanged.

## Floors and the environment contract

`check.mjs` enforces a floor itself only where its output says so (today
Python coverage, through pytest). For every other floor the repository's own
script must enforce it. `check.mjs` hands the script these variables, each set
only when the matching value exists:

| Variable | Meaning |
|---|---|
| `QUALITY_COVERAGE_LINES` | the coverage floor; the coverage script must exit non-zero below it |
| `QUALITY_MUTATION_SCORE_MIN` | the mutation floor; the mutation script must exit non-zero below it |
| `QUALITY_BASE_REF` | the base ref of a mutation run |
| `QUALITY_CHANGED_FILES_FILE` | a file listing the changed paths, one per line |

A coverage-floor miss, or any failure of the coverage run that stands in for
`test`, counts as the `test` step (see `advisory` in the schema): advisory only
if `test` is advisory.

A floor that nothing enforces is reported as `floor set but not enforced for
<language>`, so a passing step is never read as meeting the floor. Python
mutation runs through the repository's `mutmut-diff.py` wrapper when it has
one; without it mutmut mutates everything and the row says `unscoped`.

The repository's scripts are fully trusted code: they run with the caller's
`HOME`. Commands get a short allow-list of the environment, never anything
whose name looks like a secret, never a value that is a URL with credentials in
it, and never `NODE_OPTIONS`. `CHECK_PASS_ENV` (a comma-separated list of
names) adds names to the allow-list but cannot override those refusals.

## The `quality` action

`.github/actions/quality/action.yml` runs this file in CI. Its lane input
defaults to the no-op; see the action for the values it accepts.

- Call it from a `pull_request` workflow, never `pull_request_target`: the
  commands it runs execute the pull request's own code.
- Call it remotely, pinned to a ref (`TanksterAI/.github/.github/actions/quality@<ref>`),
  not as a local `./` path: a local path runs the script from the pull
  request's own checkout, which its author controls.
- A pull request also controls its own caller workflow, so it can change the
  lane or drop the step. What makes the check mandatory is a required-workflow
  ruleset on the repository, not the caller file.
- Check out with full history so the base ref resolves.
