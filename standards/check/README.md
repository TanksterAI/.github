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
steps only the file defines; under `--enforce` those are MISSING too). `sh -c` is used only for those strings, never with
text from a pull request or an agent interpolated into them: the base ref
reaches them as `BASE_REF`, after a safe-name check. The Rust toolchain channel
and the pinned ast-grep version come from `versions.toml` there. ast-grep is
checked against that pin and reported MISSING on a mismatch; this script makes
no network call, so it never installs it. Its tool probes set `RUSTUP_AUTO_INSTALL=0`, so asking downloads no
toolchain: `--preflight` reports the pinned one as MISSING, and in a check run `cargo` in the first Rust step
installs it through rustup, provided the toolchain rustup picks for the repository without that pin is installed
to answer the probes: a directory override, else the one its `rust-toolchain`(`.toml`) names, else the default
(a caller's `RUSTUP_TOOLCHAIN` is taken away for this). So while the pinned one is not installed, a repository file
naming a channel that is not installed either makes the step MISSING, even where a default is installed. With
nothing to answer, the step is MISSING and nothing is installed. Go's `arch` step runs only for a
repository that has a `.go-arch-lint.yml`. In a repository with a `uv.lock`,
Python's own commands are looked for through `uv run --frozen` first, and run through it (`--locked` under `--enforce`). Under `--enforce`, every Python step there first needs `uv lock --check` to pass, so an outdated, unreadable or unmanaged (`[tool.uv] managed = false`) project fails (a step refused that way never passes: if the check succeeds when run again, the step still fails); deleting `uv.lock` is not caught; only the `UV_` variables that say where to fetch, cache and find Python, or what not to build, are passed on (one that `CHECK_PASS_ENV` names and is dropped gets a note); and it runs the Rust lint with `CARGO_BUILD_WARNINGS=deny`, as CI does: from Cargo 1.100, a workspace member that inherits no `[workspace.lints]` then fails. Older Cargo passes it. `CARGO_BUILD_WARNINGS=deny` fails on every warning, rustc and Clippy ones included: a caller of `rust-ci.yml` whose `clippy-args` lack `-D warnings` now fails on those too.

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

For TypeScript the step compares `lint-ratchet.json` and `eslint-suppressions.json` (summed per rule, so a moved file
adds nothing) with the base in the same way; once the base has either file, one it lacks counts as empty. It runs no command: the repository's own lint scripts hold the code to
those files. A repository with neither has no row. A suppression counts only while its file exists, so an entry
left behind by a deleted file is no allowance for another, and a baseline that is a link is refused.
A suppression that names its file through a directory link is refused: remove that entry.

Two limits follow from comparing with the base. The change that first records
either TypeScript file is accepted with whatever counts it holds, so review
them. And a file that is already unreadable on the base branch cannot be
repaired by a pull request: the row is `MISSING`, which `--enforce` fails.

`.github/quality.json` is held to the base in the working tree and, except at commit time (`--fast` and the hooks), as
committed at `HEAD` too: a loosened, linked or invalid committed copy fails however the working tree reads, and so does
a deleted one when its absence loosens what the base set.

What Ruff, mypy and coverage look at is held to where the branch left the base, in the same two copies. For each tool
the file it would actually read is compared (`ruff.toml` or `pyproject.toml`, `mypy.ini`, `.coveragerc`, `setup.cfg`,
`tox.ini`, with what Ruff's `extend` names, and `ruff-ratchet.toml`). Keys and entries are compared as written: nothing
works out what one selector or path makes of another. **A setting that differs from the base fails, unless it is one of
these:**

- an entry added to `select`, `include`, an `extend-select`, `extend-include`, mypy `files` or `enable_error_code` (every
  base entry stays; a new `select`, `include` or `files` fails, as it replaces a default);
- an entry removed from an ignore, exclude, omit or disable list (Ruff `exclude` and coverage `exclude_lines` stay, as
  removing them brings back a default);
- a `max-*` limit lowered, `fail_under` raised, a mypy `strict`, `warn_*` or `disallow_*` flag or coverage `branch`
  turned on;
- settings that only shape the output (`[format]`, Ruff `src` and `isort.known-first-party`, report display).

In a file that `extend`s another, followed or not, no key may come or go. Removing a `[lint]` key fails where the
top-level spelling that takes over allows something the removed one did not. A `[lint]` key replaces the top-level one
in the same file, so a new `lint.extend-select` must hold every entry the top-level one added. A table under `[lint.*]`
replaces the old top-level one as a whole, so limits are compared by the number in use. The same holds for every Ruff plugin table: a setting
that only the top-level one had is reported as changed. Any change to
`.coveragerc.toml`, or a new or changed `.ignore`, fails too, and so does a Ruff config (`ruff.toml`, `.ruff.toml`,
`[tool.ruff]` in `pyproject.toml`) added or changed below the run's directory, where this one had Ruff settings (one
that is a link is judged by what it leads to, and deleting the link is refused, unless it is a `pyproject.toml` link
that led to no Ruff table). A
tool's first settings pass.

git and Ruff read ignore files differently (braces, a linked `.gitignore`), so where a `.gitignore` or `.ignore` changed,
or one is a link, Ruff itself is asked (`ruff check --show-files`, with `ruff-ratchet.toml` too) which files it would
check with this side's ignore files and with the base's in their place. A file left out only by this side's fails.

A standards update is not the repository's own change: where the marked block in `pyproject.toml`, or the whole of
`ruff-ratchet.toml`, is exactly what the kit next to `check.mjs` ships, it replaces the base's before comparing (the
ratchet file only where the base's already extends `pyproject.toml`, so it cannot switch what is extended). In CI
that kit is the action's own, so **the pull request that syncs a newer kit must also move the `actions/quality@` pin to
the commit the kit came from** (the sync writes no workflow). A table that the sync moved out of the block is judged
against what the old block held.

**A looser kit is refused where it is written, not where it is synced.** Because every other repository takes the kit as
it comes, this repository's CI runs `../python/kit-ratchet.mjs` on a pull request: when a kit file that holds Python tool
settings differs from the base, it is judged as a repository's settings are. A loosening fails unless the same change
adds an entry for it to `standards/python/loosenings.json`: `{"loosening": ..., "sha256": ..., "reason": ...}`. The
failing run prints the entries, ready for their reasons. An entry covers that one loosening of that exact kit content:
one already at the base covers nothing, and a further edit of the kit needs it written again.

Both what a new repository starts from and what a sync brings to one that has the kit are judged. A sync replaces the
block and never brings the seed again, so a table moved from `pyproject.fragment.toml` to `pyproject.repo.toml` is lost
unless the sync carries it over (`synced:` entries). CI judges with the base's copy of the script and of `check.mjs`;
the workflow file is the change's own.

**Not judged:** `[tool.pytest]`, `[tool.mutmut]`, `[tool.vulture]` and `[tool.importlinter]` in the same files (only
Ruff, mypy and coverage are compared), the command lines, the pins and the lint rule files. The check is **advisory**
until a ruleset requires it: a failure shows red and does not block a merge.

There is no switch: any other change that is wanted (a new `target-version` or `line-length`, coverage `source`, a
renamed file with a per-file ignore, a moved source directory, a mypy override) needs someone to merge past the red
check. Comparing needs a `python3` or `python` of 3.11 or later, only when a settings or TOML file changed, and judging
ignore files needs the repository's Ruff; without them the ratchet is not verified.

Not compared: `# noqa`, `# type: ignore` and `# pragma: no cover` comments; command-line flags (pytest `addopts`
included); configuration and ignore files above the run's directory, and git's own exclude files; an `extend` target
outside that directory, or one that changes and does not end in `.toml`; a Ruff config below the run's directory that is
deleted (unless it is a link), or whose own `extend` target changes.

Every baseline is taken before the first command runs, in two copies: the working tree's and the one committed at
`HEAD`. A repository's scripts (an install script included) can rewrite the file in the working tree, so neither copy
may be above the base: an uncommitted raise fails, and so does a committed one until its fix is committed. A baseline
committed as a link is refused. So is a first committed baseline that cannot be read, in any language. The list of
tracked files is taken before the commands, and Git's replace refs are ignored. TypeScript's copies are judged after
the commands, when the files they generate exist: a file counts if it was there before, or if the base commit's
`.gitignore` files ignore it and it is there now. The copies there then are judged too, and a failure from either
stands. The command is handed a copy of the file as it was checked. The copy compared with is the one where the branch
left the base. A branch behind a base that has since lowered a count is warned, not failed: run the enforce lane on
the pull request's merge commit (what `actions/checkout` gives a `pull_request` workflow by default), where that is
the base's latest.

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

## Agent hooks

`--stop-hook` runs `--fast` over what the session changed (since the merge base,
committed or not, and untracked files) and exits 2 while it fails, which keeps
the agent working. It does that once: on the next stop it reports and lets the
agent go, so a fault it cannot fix does not wedge the session.

`--edit-hook` runs lint and type-check for the language of the file just edited
and exits 2 on failure. It does nothing unless `quality.json` sets
`"edit_hook": true`. Set that only once the repository passes both; turning it
off again is refused by the ratchet. See `agent-hook.md`.

Neither hook is a gate: repository hooks do not run in Project threads or
multi-repository sessions, so nothing may rely on them.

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
is on whatever either file says, a tool that gives no answer in
time fails, and so does a run in which no step ran (except under `lint_scope`
`diff`, when the change holds no file for any step asked for). `--fast` looks at staged
files, which a CI checkout does not have, so the enforce lane needs another mode.
It also fails a language whose manifest the base has and the branch deleted while
its source files remain, and a Go repository that deleted `.go-arch-lint.yml`.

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
