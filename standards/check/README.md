# check.mjs: one command, the same locally and in CI

`node standards/check/check.mjs` detects the languages in a repository, runs
each one's uniform commands, prints a summary and exits with a code a hook or a
CI step can act on. `--help` lists the modes and options; that output is the
single description of them. The policy it applies is `.github/quality.json`,
described by `quality.schema.json` (defaults live there) with a worked example
in `quality.example.json`. This file states no value that either of those
holds: read them.

## Rust commands

Rust steps run the command strings in `standards/rust/commands.toml`, read from
the `standards/rust/` directory next to this file (never from the repository
being checked, whose copy can be a pull request's own), with the toolchain
channel from `versions.toml` there. `sh -c` is used only for those strings,
never with text from a pull request or an agent interpolated into them: the
base ref reaches them as `BASE_REF`, after a safe-name check.

## What the sync must ship next to this file

The managed copies this script reads sit beside it: everything under
`standards/rust/` (the command and version files named above) and
`standards/pr-policy/limits.json`, which the size alarm reads from there. The
alarm never reads the limits file from the working tree; with no copy beside
the script it reads the repository's base commit, then falls back to built-in
defaults. A repository without the Rust files gets MISSING for each Rust step.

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
