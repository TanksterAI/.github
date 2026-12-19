# New-repository template

What a new Tankster AI repository starts from. One source of truth: the same files the
[standards sync](../sync/README.md) keeps current in existing repositories.

## Layout

```
common/            every language: .editorconfig, AGENTS.md, CLAUDE.md, CONTRIBUTING.md,
                   PULL_REQUEST_TEMPLATE.md, quality.json, .claude/settings.json
lang/node/         biome.shared.json, biome.json, lefthook.yml, .nvmrc (`node`), CI caller
lang/python/       ruff.shared.toml, ruff.toml, lefthook.yml, CI caller
lang/rust/         rustfmt.toml, clippy.toml, lefthook.yml, CI caller
layout.json        the files only the template carries (never synced)
assemble.mjs       builds one language's tree
```

There are no placeholders: nothing has to be edited before use. A test fails on any `{{`, `<NAME>`, `TODO` or similar.

## What a new repo gets

- `AGENTS.md` and a thin `CLAUDE.md`: every agent runs `node standards/check/check.mjs --preflight` first, keeps diffs under
  the pull request size limit, and runs `--fast` before committing.
- `.claude/settings.json` with **hooks only**: `SessionStart` runs the preflight, `Stop` runs the size alarm (both do nothing
  if `standards/check/check.mjs` is absent). No permission, allow, deny, env or model settings; nothing that approves tool use.
  This is agent configuration the owner approved explicitly.
- A CI caller, `.github/workflows/ci.yml`, using the org workflows at `@v1`: the language CI, `security`, `workflows-lint` and a
  `ci-gate` job. The quality lane is off by default: the caller does not mention it, so nothing changes when the org
  variable is switched on. Add new checks to `ci-gate`'s `needs`.
- `lefthook.yml` for the pre-commit and pre-push hooks (`lefthook install` once), `.editorconfig`, the language's lint and
  format config, `.github/quality.json` defaults, a `CONTRIBUTING.md` pointer to the org's, a PR template.
- `.github/standards.lock`, so the first sync run finds the repo already in step.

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
