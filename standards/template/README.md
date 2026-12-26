# New-repository template

What a new Tankster AI repository starts from. One source of truth: the same files the
[standards sync](../sync/README.md) keeps current in existing repositories.

## Layout

```
common/            files for every language
lang/node/         the Node set and its CI caller; workers/ and astro/ hold those repo types' own source
lang/python/       the Python set and its CI caller
lang/rust/         the Rust set and its CI caller
layout.json        the files only the template carries (never synced)
assemble.mjs       builds one language's tree
```

Which file goes where, and which are managed or seeded, is `../sync/manifest.json` and `layout.json`; this page does
not list them. The lefthook file, the check script and the pull request limits are not under this directory: the
manifest takes them from the standards tree, where they have one owner. So are the language configs: the TypeScript,
Rust and Python files come from their own directories of the standards tree (the TypeScript lint files from the lint
slice), never from a copy here. The Rust set
carries a minimal crate (the layout names it), so the sync has a manifest to append the lint tables to.
The ignore files are kept here without their leading dot, so they do not apply to this repository.

There are no placeholders: nothing has to be edited before use. A test fails on any `{{`, `<NAME>`, `TODO` or similar.

## What a new repo gets

- Agent instructions (seeds): every agent runs the check script's `--preflight` first, keeps diffs under
  the pull request size limit, and runs `--fast` before committing.
- `.claude/settings.json` with **hooks only**: `SessionStart` runs the preflight, `PostToolUse` checks an edit (only where
  `quality.json` turns it on) and `Stop` runs the fast check (all do nothing if the check script is absent). They
  do not run in Project threads or multi-repository sessions, so they are a help, not a gate. No permission, allow, deny, env or model settings; nothing that approves tool use.
  This is agent configuration the owner approved explicitly.
- An ignore file, and a small source file with its test for the language and repo type, so CI is green from the first
  commit. Replace them with the real code. A test assembles, installs and runs every one of them.
- A CI caller (a workflow, so only the template carries it, never the sync), using the org workflows at `@v1`: the language CI, `security`, `workflows-lint` and a
  `ci-gate` job. The quality lane is off by default: the caller does not mention it, so nothing changes when the org
  variable is switched on. Add new checks to `ci-gate`'s `needs`.
- The shared hooks, editor and lint config, the quality defaults, a contributing pointer and a pull request template: see
  the manifest and `layout.json` for the exact set.
- `.github/standards.lock`, so the first sync run finds the repo already in step.

If a caller adds the quality action, what it needs from the checkout is in the description of
`.github/actions/quality/action.yml`; follow that, and none of the callers here use the action yet.

The npm scripts a Node repository must define are the `required` list in
`standards/typescript/package-scripts.json`, and the assembler writes a `package.json` from that file's
fragment for the chosen repo type, so a new repo already has them. A repo type built on a package of its own (Astro)
gets it at the version the baseline was proven beside. Run `npm install` once and commit the lockfile it writes. The shared node workflow runs the lint,
typecheck and test stages with those names. The caller passes an empty build command, because the baseline
does not require a build script: give the stage a command only when the repository builds something.

Rust CI reads the toolchain channel from `standards/rust/versions.toml` in a small job of the caller itself and
passes it to the shared Rust workflow, so the pin is written once and there is no `rust-toolchain.toml`.
The shared workflow installs only the formatter and the linter; a coverage run needs one more toolchain component,
named in the `components` list of that file's toolchain table, which the repository adds where it measures coverage.

## Building a template from it

```sh
node standards/template/assemble.mjs --lang node --out /tmp/template-node
node standards/template/assemble.mjs --lang node --profile workers --out /tmp/template-workers
```

`--profile` is the repo type the TypeScript baseline defines (a Node library by default, a Cloudflare Workers
service or an Astro site); it picks the `package.json` fragment, the `tsconfig.json` and Vitest stubs, and is
recorded in the lock so later syncs keep it. The output directory must be empty. It writes the template files and then runs the sync into the same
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
