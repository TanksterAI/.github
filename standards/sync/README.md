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
Exit codes: 0 ok, 1 drift under `--check`, 2 usage or safety error (nothing is written).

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
Cloudflare Workers service and an Astro site. The profile is the `--profile` choice, else the first detect rule that
matches the repo (an `astro` dependency, a wrangler config), else the one the lock remembers, else the language's
default. An entry that is only for some profiles says so (`profiles`), and an entry whose source differs per profile
names one per profile (`profile_sources`), so one path still has one owner. The profile is recorded in the lock.

## Append-if-absent

The marker is a comment line the manifest gives the entry; the block is the source file between that line and an
end line. A run that finds the marker line leaves the file alone (the repo may edit the block). Otherwise it checks
what would conflict and either appends or reports `blocked`:

- the entry's `conflict_tables` (dotted TOML table names, found as headers or dotted keys, ignoring comments and
  multi-line strings) already defined in the file, and
- the entry's `conflict_files`, repo-owned configs that would shadow the block.

A missing file is created only when the entry says `create`; otherwise it is `blocked`. A blocked file is listed with
the reason and left untouched; merging by hand is the repo's job. Append targets are not hash-tracked in the lock.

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
| `append-pending` | an `append-if-absent` file has no marker yet and nothing conflicting: `--write` appends |
| `blocked` | `.claude/settings.json` exists and is not exactly the approved hooks-only content (other keys, or different hooks), or an `append-if-absent` file conflicts or is missing without `create`; never overwritten, listed for a human with the reason |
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
- Writes are atomic (temp file, then rename).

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
