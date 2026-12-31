# Standards sync

`sync.mjs` keeps a small set of thin local config files in every Tankster AI repository
in line with the organisation standards, and records what it wrote in
`.github/standards.lock` so drift is a hash mismatch rather than a guess.

Zero dependencies; run it with the latest stable Node. Public repository: nothing in here is secret.

```sh
# dry run (the default): prints the plan, writes nothing, exits 0
node standards/sync/sync.mjs --target ../some-repo

# report only: exits 1 if anything has drifted (for CI or a scheduled check)
node standards/sync/sync.mjs --target ../some-repo --check

# bring the repo in line: writes the files and the lock
node standards/sync/sync.mjs --target ../some-repo --write
```

Flags: `--standards <dir>` (default: the `standards/` directory this script lives in),
`--lang node,python,rust` (default: detected from the repo, precedence in that order),
`--profile <name>` (the repo type, see Profiles; default: detected),
`--keep-local` (on `--write`, leave locally edited files alone), `--json` (machine-readable report).

| exit code | meaning |
|---|---|
| 0 | nothing for anyone to do (a dry run that could be made always ends here) |
| 1 | drift, under `--check` only; a blocked file counts |
| 2 | a usage or safety error, found before anything is written, or an unexpected failure, a report that could not be written included; either way it is not an answer about drift |
| 3 | it finished, but a person is needed: `--write` left a blocked file, or the only languages found are in subdirectories |

Text that comes from the target repository is printed with its control characters escaped.

## Adopting a Node repository

`adopt.ts` does the whole first adoption in one run, and can be run again:

```sh
node standards/sync/adopt.ts --target ../some-repo --commit --verbatim path/to/a/copied-file.ts
```

It runs this sync without the agent configuration, merges `package.json`, records the debt baseline once, and adds a
`quality` job that `ci-gate` needs, with a step of its own at the end of `ci-gate` that fails when any needed job failed or
was cancelled, so the gate's other steps do not have to be judged. The job is pinned to the commit on `main` that the standards checkout grew from. The shared check it runs holds the recorded
debt: a pull request that raises a count fails. The header of `adopt.ts` lists its options and exit codes. Node repositories with a `package.json` at
the root and a `ci-gate` job only.

The script also adds npm `overrides` for versions the kit's tools pull in that the security scan rejects (the list and
why are in `adopt.ts`). A repository's own override is kept. Adopting by hand with `package-fragment.mjs` needs them too.

It refuses, before changing anything:

- a workflow where `ci-gate` does not run `if: always()` and nothing more, has `continue-on-error`, has no one-line
  `needs:` or no block list of steps, or already calls the quality action in a way the script did not write;
- a repository without a root `.nvmrc`, whatever its CI workflow pins;
- a repository whose own hooks already extend another file;
- a file of the repository's own where the sync needs to put the checker or a shared config;
- another format of the Biome or knip configuration where the script has to edit it;
- a symlink where the script would write.

It keeps the repository's Biome overrides and rule options, its Stryker and typed ESLint configurations, the bytes
of `.claude/settings.json` and any coverage floor it already set. What it does change in the repository's own settings:

- a Stryker command of exactly `node --test` becomes `npm test`, so mutation tests run what the test script runs,
  a build before the tests included;
- on the first adoption, a Biome rule that fails today becomes a warning, held by the count baseline;
- a package the kit replaces with an alias (TypeScript) gets the alias where it is listed.

It sets a coverage floor only for a `node --test` repository with a `src` folder, whose `test:coverage` passes
`QUALITY_COVERAGE_LINES` to Node (the one the script writes, or the repository's own) and whose report lists every
source file there.

## What it manages

`manifest.json` lists the files per language. Each file has a mode:

| mode | meaning |
|---|---|
| `managed` | Owned by the standards. Overwritten when it drifts. Hash-tracked in the lock. |
| `seed` | Written once if missing (a repo-owned starting point: the manifest marks which files). Never overwritten, never reported as drift once present. |
| `append-if-absent` | For a repo-owned file that must also carry a standard block (a lint table in a crate or project manifest). The block is added once, to the end, after a marker comment the manifest names; the text already there is never edited or removed. See below. |

The full list, per language and mode, is `manifest.json`; this page does not repeat it.
Some sources are not under `template/` but in the standards tree itself (the one-command check script, its schema, the
lefthook file that calls it, and the pull request limits it reads): their manifest entries carry `"root": "standards"`,
and the file lands at the same path in the target repository. Each path has exactly one owner, and a test fails if two
entries target one path. If such a source is missing from the checkout the run stops with exit 2, names the file and writes
nothing; the entries with that root are the list of what must be merged before this change is usable.
The repo-owned lint configs (seeds) only extend the managed shared file
(`extends` and `extend` read local paths only, which is why the shared rules are a file).
When a repo has several languages, a path two languages claim takes the first language in precedence order.

An entry may name the other configs the same tool reads (`equivalents`, and `equivalent_keys` for a key in a JSON
file). A repo that has one keeps it: a seed is then not written, because it would shadow the repo's own settings, and
a managed file is `blocked`. Any Vite config counts for Vitest, not only one with test settings: Vitest stops reading
it, plugins and aliases included, as soon as it finds a config of its own.

Only the root of the repository is managed. A language found only in subdirectories is a warning
(`languages-in-subdirectories`); when no language is at the root at all, nothing was compared for them, so the run is
never reported as clean (exit 3). `--lang` says the choice is deliberate and turns the search off.

## Profiles

A language may define repo types in `manifest.json` (`profiles`): the TypeScript set has a plain Node library, a
Cloudflare Workers service and an Astro site. The profile is the `--profile` choice, else the first profile in the
language's `profile_priority` whose detect rule matches the repo (an `astro` dependency, a wrangler config), else the
one the lock remembers, else the language's default. The priority is written in the manifest, with the reason, so a
site that matches two rules gets the same profile whatever order the rules are listed in; the manifest check refuses a
priority that does not name every detected profile once. An entry that is only for some profiles says so (`profiles`), and an entry whose source differs per profile
names one per profile (`profile_sources`), so one path still has one owner. The profile is recorded in the lock.

A managed file that only some profiles get stays on disk when the repo moves to another profile. The sync never
deletes it; it reports it as `orphaned` on every run (not drift) for as long as the file is there and is the one the
standards shipped, and a person removes it if it is not wanted.

## Append-if-absent

The block is the source file, written between two marker comment lines the manifest names for the entry. The start
line carries the block's version, `v` followed by the first 12 hex digits of the SHA-256 of the block's body with line
endings normalised to LF, so the version is derived from the content and never typed anywhere. The end line names the
same marker. A repo that has CRLF line endings gets the block with CRLF.

A run reads the file with a conservative TOML scanner (dotted and quoted keys, escapes, inline tables, arrays and all
string forms; a marker line inside a multi-line string is not a marker) and decides:

- no block yet: the entry's `conflict_tables` (dotted TOML table names, found as headers, dotted keys or inline
  tables) already defined, or one of its `conflict_files` or `conflict_sections` (repo-owned configs in other files
  that would shadow the block) present, makes the file `blocked`; otherwise `append-pending`;
- a block whose body still matches the version in its start line: `ok` when that version is the standard's current
  one, `append-outdated` when the standard has moved on. `--write` then replaces only the text from the start line
  through the end line; every byte outside the two markers is left as it was;
- a block whose body no longer matches its version (edited, emptied, a marker lost, or the start marker twice or
  without a version): `blocked`, with the reason. It is never `ok` and never rewritten, because the old text is
  unknown;
- a file the scanner cannot read as TOML: `blocked`.

Whatever the case, the file as it would be after the write is scanned once more, and if a table or key in the area the
block defines would then be defined twice, or a table would extend a value or a dotted-key table, the write is refused
(`blocked`, naming the duplicate) before the file is touched. That check is the net for anything the first scan misses.

A Cargo manifest that is a plain package gets no block while crates that are not its members sit below it: the lint
tables would make it a workspace root, and cargo then refuses to build those crates. It is `blocked` until the repo
has a workspace table that lists or excludes them. A nested crate with a workspace of its own is not affected.

A missing file is created only when the entry says `create`; otherwise it is `blocked`. A blocked file is listed with
the reason and left untouched; merging by hand is the repo's job. Append targets are not hash-tracked in the lock, and
the file keeps the permission bits it had.

A fragment's repo-specific lines (import roots, paths, a file the repo's own tools fill in) must not sit in the
versioned block, because the block is only ever the part the standards own and the sync never asks anyone to edit it.
An entry may name a second source, `seed_source`: it is written once, right after the block, between its own
`repo-owned` marker lines, and is never hashed again. The repo edits it freely and a tool such as
the mutation-diff script may fill it. The sync does read it as part of the whole-file TOML check: a region that is
not valid TOML, or holds an unterminated string, blocks the append, and a marker line of the block written inside
it counts as the block. A region whose start marker has no end marker is blocked with its own reason. The two
sources must not define the same table, and the repo-owned source must start with a table header (a bare key first
would join the block's last table); both are refused when the manifest is read, and the composed-file check refuses
a file that repeats one. If the block is damaged, deleting it and running the sync again puts a fresh block back right
before the region.

The sync changes an existing region in one case only: a table that has moved from the block to the repo-owned source
(the Python coverage report table) is added to the end of the region when the file no longer has it, on a block update
or a block put back, so a repository synced before the move never loses the floor it carries.
A table header takes the keys that follow it, so where the usual place would move one of the repository's keys into
another table, the table goes further down; when no place keeps them all, the file is `blocked` and nothing is written.
The same holds for a block update on its own: it is not written if a key of the repository's would change table.

Line endings are not part of a block's version: a whole-file CRLF/LF conversion, or a lone CR at the end of a block line, is not counted as an edit.

An entry may name an `opt_in` check for a step the block cannot do for the repo. The Rust entry's check reads the
workspace members (the root package, the listed ones and their path dependencies) and warns, as the finding `lints-not-opted-in`, for each one that does not
set the workspace lints on in its own manifest, because the lints reach a crate only when it does; a member pattern it
cannot expand is said as `lints-opt-in-unchecked`. The run that first appends the block also prints a note. Findings
and notes are in the report (`findings`, `notes`) and never change the exit code.

The Python property-test example is not a sync file: it imports a package an existing repo may not have, so only the
new-repo template carries it (an entry in the template layout whose root is the standards tree).

The sources are the files under `standards/template/`, the same ones a new repository
starts from, so there is one copy of every standard.

## States

| state | meaning |
|---|---|
| `ok` / `seed-present` | nothing to do |
| `seed-equivalent` | the repo has its own config for the same tool, so the seed is not written; not drift |
| `missing` / `seed-missing` | not in the repo yet |
| `outdated` | the repo has what the lock says, and the standard has moved on: safe to update |
| `locally-edited` | the repo changed a managed file the standard has not changed |
| `diverged` | tracked, and both the repo and the standard have moved on since the lock was written |
| `append-pending` | an `append-if-absent` file has no block yet and nothing conflicting: `--write` appends |
| `append-outdated` | the block is intact but the standard's version has moved on: `--write` replaces what is between the markers |
| `orphaned` | a managed file left over from another profile: kept, reported, never deleted, not drift; the lock remembers what was shipped (`left_behind`), so going back to that profile updates an untouched copy |
| `blocked` | a managed file the lock does not track is already there and differs (the repo's own), the repo has another config for the same tool, `.claude/settings.json` is neither what the lock says the sync wrote nor exactly the approved hooks-only content (other keys, or different hooks) or the check script its hooks run (or the rule file the ESLint config loads) is not going to be the standard's, or an `append-if-absent` file conflicts, would repeat a table, has an edited or damaged block, or is missing without `create`; never overwritten, listed for a human with the reason |
| `orphan` | the lock lists a file the standard no longer manages; dropped from the lock, the file is kept |

`--write` overwrites `missing`, `outdated`, `locally-edited` and `diverged` files, and names each one,
so the pull request shows exactly what a local edit lost. Use `--keep-local` to skip the last two.

To accept the standard for a file of the repo's own, delete the file and run the sync again.

## Safety rules (each is tested)

- **It never replaces a file it did not write.** On first contact a repo's own file is `blocked`, not overwritten.
- **A fixed allow-list in the code**, `ALLOWED_PATHS` in `sync.mjs`. The manifest can pick from it and cannot extend it.
  A path outside it, an absolute path, a `..` segment, a backslash or NUL, anything under `.git`, and anything under
  `.github/workflows` is refused with exit 2 before a single file is written.
- **It never writes workflow files.** Workflows change through `@v1`, through review, never through the bot. The App that
  carries the pull requests has no Workflows permission either, so GitHub itself would refuse such a push.
- **It never follows a symlink** (the file, or `.github` or `.claude` above it) and never deletes a file.
- **A hand-edited lock cannot widen the allow-list**: lock entries are checked the same way.
- **`.claude/settings.json` holds only three fixed hooks.** The standard's copy is validated on every run: the only key group is
  `hooks`; only `SessionStart` (preflight), `PostToolUse` on `Edit|Write` (the edit check, which does nothing until
  `quality.json` turns it on) and `Stop` (the fast check) with their one fixed command each. Any `permissions`,
  `allow`, `deny`, `env`, `model` or other key, or a different command, makes the run fail before anything is written.
  A repo's own settings file that differs from it in any way, other keys or other hooks, is `blocked`, not replaced.
  The hooks do not run in Project threads or multi-repository sessions: installing them gates nothing there.
- **The hooks are not installed beside another script.** While `standards/check/check.mjs` is `blocked`, or kept different
  by `--keep-local`, `.claude/settings.json` is `blocked` too and is written after the script on every other run. Hooks
  that are already there are reported the same way; the sync never removes them.
- **The ESLint config is not installed beside other rules.** `eslint.shared.mjs` loads
  `standards/lint/match-rules.ts`, so it is treated the same way while that file is not going to be the standard's.
  `match-rules.ts` imports `standards/lint/closed-types.ts` and is held back with it in the same way.
  The ESLint entry points a repository gets as seeds import that config, so a missing one is not written while the
  config is `blocked`, or when the config is not there as planned at the time of the write.
- **What a write was decided on is read again before it.** A managed file or seed that changed or appeared since the
  plan is left as it is, a lock another run wrote is not replaced, and a refused file is listed as blocked (exit 3); a
  seed that has appeared is simply the repository's and is passed over. A file that was absent is created by a hard
  link, which never replaces one. For a file that exists this only narrows the window: a change made between that
  read and the rename is still overwritten.
- The lock is written last, so it always describes the last run that finished. The next run from the same standards
  finishes an interrupted one. If the standards moved on in between, a file that a first adoption wrote before stopping
  is not in the lock and no longer matches, so it is `blocked` like any file of the repo's own: delete it and run again.
- Writes are atomic (temp file, then rename), a new file is 0644 and an existing file keeps its permission bits. No
  entry ships an executable bit: the hooks and CI run the scripts through `node` and `python3`.

## Files the checks read from the repository

The pull request size limits file is one of the files the sync copies into every repo, and the check script reads the
copy in the working tree before the one next to itself. Until that loader reads it from the base commit instead, put
that file under CODEOWNERS in each consuming repo, so a pull request cannot loosen the bar it is judged by.

## `.github/standards.lock`

```json
{
  "lock_version": 1,
  "standards_version": "<from manifest.json>",
  "languages": ["node"],
  "profiles": { "node": "<profile name>" },
  "files": { "<path>": "<sha256>" }
}
```

Sorted keys, trailing newline. Hashes are SHA-256 of the file bytes. Seeds are not listed.
Bump `standards_version` in `manifest.json` whenever a standard changes, so the pull request title can say what moved.

## Running it across the org (design, not built here)

The scheduled runner is a separate change. It uses the App in `docs/standards-github-app.md`
(contents and pull requests write, no Workflows). For each non-archived repo it:

1. clones with the App token, runs `--check --json`; stops if there is no drift;
2. otherwise runs `--write`, commits to branch `standards/sync`, pushes, and opens or updates one PR
   (`gh api repos/<repo>/pulls`) titled `chore(standards): sync to v<standards_version>`;
3. puts the per-file states from `--json` in the PR body, naming every `locally-edited`, `diverged` and `blocked`
   file. Exit 3 is not a failure of the run: open the PR for what was written and list what a person must do.

**Its logs are public.** This repository is public, so anyone can read its Actions logs, job names, summaries and
artifacts, and most of the repositories it visits are private. The runner must do one of two things, decided before it is built:

- run in a private repository, so its logs are private too (the simpler one, at the cost of that repository's minutes); or
- run here and register every private repository's name with `::add-mask::` before anything else prints it, keep names
  out of matrix values, job names, branch names, summaries and artifacts (masking covers none of those), print counts
  instead of the tool's report, and send the report only to the PR in the repository it is about.

Masking works on exact text and only from the moment it is registered, so a name in an error of the listing call itself
would still show. A test of the runner must search a whole log for a private name.

**It costs CI minutes.** Each PR it opens runs that repository's CI, and private repositories pay for that from one
shared allowance. So a rollout must:

- cap the PRs opened or updated per run, private repositories counted apart from public ones, and carry on where it
  stopped next time;
- read the minutes left first, and wait (open nothing in private repositories) when they are used up or below a
  reserve, instead of queueing runs that only time out;
- never push again to a sync branch whose content has not changed.

The repository-created trigger (the receiver from the
repo-settings reconcile work) can start the same run for one new repo.

## Tests

```sh
node --test "standards/sync/test/*.test.{mjs,ts}"
```

Fixture repositories are built in temp directories, removed when each test ends or the run is interrupted.
`template-ci.test.mjs` installs each new-repository template from the package registries and runs its real CI commands, and one
test installs the Python template's packages; without a network they say so and are skipped, and under `REQUIRE_HEADS` they fail. Nothing else touches the network. The sources that other changes ship
(the language sets, the check script) are read from the current heads of their branches when those are refs of the
checkout, and from pinned copies in `test/fixtures/upstream` otherwise, so the suite runs the same anywhere.
