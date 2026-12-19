# New-repository template

What a new Tankster AI repository starts from. One source of truth: the same files the
[standards sync](../sync/README.md) keeps current in existing repositories.

## Layout

```
common/            files for every language
lang/node/         the Node set and its CI caller
lang/python/       the Python set and its CI caller
lang/rust/         the Rust set and its CI caller
layout.json        the files only the template carries (never synced)
assemble.mjs       builds one language's tree
```

Which file goes where, and which are managed or seeded, is `../sync/manifest.json` and `layout.json`; this page does
not list them. The lefthook file, the check script and the pull request limits are not under this directory: the
manifest takes them from the standards tree, where they have one owner.

There are no placeholders: nothing has to be edited before use. A test fails on any `{{`, `<NAME>`, `TODO` or similar.

## What a new repo gets

- Agent instructions (seeds): every agent runs the check script's `--preflight` first, keeps diffs under
  the pull request size limit, and runs `--fast` before committing.
- `.claude/settings.json` with **hooks only**: `SessionStart` runs the preflight, `Stop` runs the size alarm (both do nothing
  if the check script is absent). No permission, allow, deny, env or model settings; nothing that approves tool use.
  This is agent configuration the owner approved explicitly.
- A CI caller (a workflow, so only the template carries it, never the sync), using the org workflows at `@v1`: the language CI, `security`, `workflows-lint` and a
  `ci-gate` job. The quality lane is off by default: the caller does not mention it, so nothing changes when the org
  variable is switched on. Add new checks to `ci-gate`'s `needs`.
- The shared hooks, editor and lint config, the quality defaults, a contributing pointer and a pull request template: see
  the manifest and `layout.json` for the exact set.
- `.github/standards.lock`, so the first sync run finds the repo already in step.

If a caller adds the quality action, what it needs from the checkout is in the description of
`.github/actions/quality/action.yml`; follow that, and none of the callers here use the action yet.

Node CI expects the npm scripts `lint`, `typecheck`, `test` and `build` (the shared defaults). Add them with the
first commit, or pass an empty string for a stage the repo does not have yet.

## Building a template from it

```sh
node standards/template/assemble.mjs --lang node --out /tmp/template-node
```

The output directory must be empty. It writes the template files and then runs the sync into the same
directory, so the lock is there.

## Marking a repository as a template (owner only)

Only the owner can do this; agents and the sync App cannot, and must not try.

1. Create an empty repository per language in the organisation (suggested names `template-node`,
   `template-python`, `template-rust`), public or private as the owner chooses. If private, remember that
   the workflows it calls live in the public `.github` repository, so this is fine.
2. Push the `assemble.mjs` output to its `main` through a pull request.
3. Repository **Settings** -> General -> tick **Template repository**.
4. Create new repos with **Use this template** (or `gh repo create <name> --template TanksterAI/template-node`).

Re-assemble and open a pull request in each template repository when the standards change; the sync
keeps the repositories made from them current in the meantime.
