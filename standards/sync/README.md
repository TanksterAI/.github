# Standards sync

`sync.mjs` keeps a small set of thin local config files in every Tankster AI repository
in line with the organisation standards, and records what it wrote in
`.github/standards.lock` so drift is a hash mismatch rather than a guess.

Zero dependencies, Node 22 or later. Public repository: nothing in here is secret.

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
Exit codes: 0 ok, 1 drift under `--check`, 2 usage or safety error (nothing is written) or an unexpected failure.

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

A missing file is created only when the entry says `create`; otherwise it is `blocked`. A blocked file is listed with
the reason and left untouched; merging by hand is the repo's job. Append targets are not hash-tracked in the lock, and
the file keeps the permission bits it had.

A fragment's repo-specific lines (import roots, paths, a file the repo's own tools fill in) must not sit in the
versioned block, because the block is only ever the part the standards own and the sync never asks anyone to edit it.
An entry may name a second source, `seed_source`: it is written once, right after the block, between its own
`repo-owned` marker lines, and is never hashed or updated again. The repo edits it freely and a tool such as
the mutation-diff script may fill it. The sync does read it as part of the whole-file TOML check: a region that is
not valid TOML, or holds an unterminated string, blocks the append, and a marker line of the block written inside
it counts as the block. A region whose start marker has no end marker is blocked with its own reason. The two
sources must not define the same table, and the repo-owned source must start with a table header (a bare key first
would join the block's last table); both are refused when the manifest is read, and the composed-file check refuses
a file that repeats one. If the block is damaged, deleting it and running the sync again puts a fresh block back right
before the region and leaves the region alone.

Line endings are not part of a block's version: a whole-file CRLF/LF conversion, or a lone CR at the end of a block line, is not counted as an edit.

An entry may name an `opt_in` check for a step the block cannot do for the repo. The Rust entry's check reads the
workspace members (and the root package) and warns, as the finding `lints-not-opted-in`, for each one that does not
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
| `missing` / `seed-missing` | not in the repo yet |
| `outdated` | the repo has what the lock says, and the standard has moved on: safe to update |
| `locally-edited` | the repo changed a managed file the standard has not changed |
| `diverged` | differs from the standard and matches nothing the lock recorded (never tracked, or both moved) |
| `append-pending` | an `append-if-absent` file has no block yet and nothing conflicting: `--write` appends |
| `append-outdated` | the block is intact but the standard's version has moved on: `--write` replaces what is between the markers |
| `orphaned` | a managed file left over from another profile: kept, reported, never deleted, not drift |
| `blocked` | `.claude/settings.json` exists and is not exactly the approved hooks-only content (other keys, or different hooks), or an `append-if-absent` file conflicts, would repeat a table, has an edited or damaged block, or is missing without `create`; never overwritten, listed for a human with the reason |
| `orphan` | the lock lists a file the standard no longer manages; dropped from the lock, the file is kept |

`--write` overwrites `missing`, `outdated`, `locally-edited` and `diverged` files, and names each one,
so the pull request shows exactly what a local edit lost. Use `--keep-local` to skip the last two.

## Safety rules (each is tested)

- **A fixed allow-list in the code**, `ALLOWED_PATHS` in `sync.mjs`. The manifest can pick from it and cannot extend it.
  A path outside it, an absolute path, a `..` segment, a backslash or NUL, anything under `.git`, and anything under
  `.github/workflows` is refused with exit 2 before a single file is written.
- **It never writes workflow files.** Workflows change through `@v1`, through review, never through the bot. The App that
  carries the pull requests has no Workflows permission either, so GitHub itself would refuse such a push.
- **It never follows a symlink** (the file, or `.github` or `.claude` above it) and never deletes a file.
- **A hand-edited lock cannot widen the allow-list**: lock entries are checked the same way.
- **`.claude/settings.json` holds only two fixed hooks.** The standard's copy is validated on every run: the only key group is
  `hooks`; only `SessionStart` (preflight) and `Stop` (size alarm) with their one fixed command each. Any `permissions`,
  `allow`, `deny`, `env`, `model` or other key, or a different command, makes the run fail before anything is written.
  A repo's own settings file that differs from it in any way, other keys or other hooks, is `blocked`, not replaced.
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
3. puts the per-file states from `--json` in the PR body, naming every `locally-edited` and `diverged` file.

Cap the PRs per run while CI minutes are scarce. The repository-created trigger (the receiver from the
repo-settings reconcile work) can start the same run for one new repo.

## Tests

```sh
node --test standards/sync/test/
```

Fixture repositories are built in temp directories; nothing touches the network. The sources that other changes ship
(the language sets, the check script) are read from the current heads of their branches when those are refs of the
checkout, and from pinned copies in `test/fixtures/upstream` otherwise, so the suite runs the same anywhere.
