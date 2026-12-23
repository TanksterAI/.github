# check.mjs: one command, the same locally and in CI

`node standards/check/check.mjs` detects the languages in a repository, runs
each one's uniform commands, prints a summary and exits with a code a hook or a
CI step can act on. `--help` lists the modes and options; that output is the
single description of them. The policy it applies is `.github/quality.json`,
described by `quality.schema.json` (defaults live there) with a worked example
in `quality.example.json`. This file states no value that either of those
holds: read them.

## Lockfiles

The commit hook in `lefthook.yml` relocks a tracked lockfile and stages it when its manifest is staged; it refuses
while another manifest has changes that are not staged, because the tool resolves what is on disk. It does not create
a repository's first lockfile: commit that by hand. Install the hooks once in each clone: `npx lefthook install`
(npm), `uv run lefthook install` (uv), `lefthook install` (pip in its virtual environment, and Rust).

The hooks are local and can be skipped. The check is the CI gate, and each repository adds it: the quality action does
not run it. It repeats the resolution and fails on a difference, with the npm version the hook names:

```sh
git ls-files --error-unmatch package-lock.json && npx --yes npm@12.2.3 install --package-lock-only --ignore-scripts --no-audit --no-fund && git diff --exit-code -- package-lock.json
uv lock --check
cargo metadata --locked --format-version 1 >/dev/null
```

`npm ci` is not that check: it accepts a lockfile that still lists a removed dependency. The `git ls-files` guard
fails a repository that has not committed its lockfile, which `git diff` alone would pass. The release-age wait is the
tool's own setting, which the hook does not verify: `min-release-age=3` in `.npmrc` (with
`min-release-age-exclude[]=@tanksterai/*` where our own packages are used), `exclude-newer = "3 days"` under
`[tool.uv]`, `global-min-publish-age = "3 days"` under `[registry]` in `.cargo/config.toml`. The hook relocks the
lockfile at the root; a repository with more of them adds a job with a `root:` for each.

Repositories that still call `.github/workflows/lockfile.yml` keep that CI writer until they move.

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
no network call, so it never installs it. Go's `arch` step runs only for a
repository that has a `.go-arch-lint.yml`. In a repository with a `uv.lock`,
Python's own commands are looked for, and run, through `uv run --frozen` first.

A command that is not installed is MISSING. One that is installed and itself
exits with the shell's "not found" code has failed.

The helper scripts a step runs (`mutmut-diff.py`, `ratchet.py`,
`unsafe-allowlist.py`) are taken from the standards checkout this file is in,
unless that copy lies inside the checked repository, else from the base commit.
Only when neither has one does the repository's own copy run, and the row says
so. The `package.json` scripts and the tools' config files are always the
repository's own, so a pull request can change what they check: review them.

## Interrupting and killing a run

Each step runs in a process group of its own, so that its time limit ends
everything it started. What a command leaves running in that group when it ends
is ended too, before the next step: a daemon meant to outlive its step has to
start a group of its own. SIGINT (Ctrl-C), SIGTERM and SIGHUP are passed on to
the step when they reach the check through its process group, as Ctrl-C at a
terminal does. Send them to the check's process group, not only to its process
id: that stops the check and leaves the step running until its time limit.
SIGKILL cannot be caught: killing the check's process group with
it (`kill -9`, or a runner that escalates to it) can leave the running step
orphaned, with no time limit left on it. Stop a run with one of the other
signals. If it was killed, find the step's processes and end them by their ids.

## The per-rule count baseline

The `ratchet` step compares today's counts with `ratchet-baseline.json`. That
file is itself held to the base commit's copy: a pull request may lower a
number, never raise one, add a rule or delete the file. Its first version is
created once, with `--init`, in a reviewed commit, and the row says so. When
nothing could be compared (no baseline, unusable input) the row is a warning,
and a failure where `strict_missing` is on.

The command is handed a copy of the file as it was checked, so a change made to
it while the tools run does not move the bar. The copy compared with is the one
where the branch left the base. A branch behind a base that has since lowered a
count is warned, not failed: run the enforce lane on the pull request's merge
commit (what `actions/checkout` gives a `pull_request` workflow by default),
where that is the base's latest.

## Narrowed runs

`--fast` and `lint_scope` `diff` format and lint the selected files. For
TypeScript, a script of the form `biome <command> [--flags] .` is run as that
Biome command on those files. A script whose last command is `npm run` is run
as written, without file names, and the row says so: what it covers is up to the
scripts it runs. Any other script, including one with `npm run` earlier in it,
is run as written with the file names added, and when it names `.` the row says
the whole repository was checked. Go and Rust stay repository-wide.

A tool that itself fails (a crash, a bad config, a time limit, a signal) is a
failure, not that warning: nothing about the code was checked, and the baseline
is not the reason. As with any failure, a step listed in `advisory` reports it
as WARN.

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
It starts git a fixed number of times, however many files changed.

## Where it lives

The one canonical path in a repository is `standards/check/check.mjs`. The
lefthook file, the agent hooks (`agent-hook.md`) and the `quality` action all
use it.

## The ratchet must be verifiable

A pull request may not loosen `.github/quality.json`; `check.mjs` compares the
one in the directory it runs in with that directory's file on the base commit.
When the base has none, the first one is held to the schema's defaults: it may
tighten them, not loosen them, except that it chooses `lint_scope` itself. A
directory moved with a link left at the old path is still held to the files it
had there. If the base ref cannot be resolved (a wrong
branch name), it shares no history with the branch (a shallow checkout) or the
base file is unusable, the comparison is not complete. That is printed as `ratchet NOT VERIFIED` and recorded in the JSON
output, never passed over quietly. With `--enforce` (what the CI enforce lane
passes) it exits 2; without it, or with `--advisory`, it is a warning and the
exit code is unchanged.

`--enforce` also closes the other ways to pass without checking: `strict_missing`
is on unless the base commit's file turns it off, a tool that gives no answer in
time fails, and so does a run in which no step ran (except under `lint_scope`
`diff`, when the change holds no file for any step asked for). `--fast` looks at staged
files, which a CI checkout does not have, so the enforce lane needs another mode.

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
