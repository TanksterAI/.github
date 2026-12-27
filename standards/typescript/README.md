# TypeScript tooling baseline

One set of tools and strict defaults for every TypeScript repository in the organisation: Node
libraries and services, Cloudflare Workers and Astro sites. Everything here is free, pinned
exactly and tested by `test/` against the real tools.

This directory holds the configs and the contract. It changes no repository by itself. Callers of
the shared workflows keep today's behaviour until a repository adopts it, and every new check is
off by default.

**Where the facts live.** Versions, thresholds, rules and commands are written once, in the files
below, and this document does not repeat them. When you need a number, open the file. A test
fails if any markdown file here restates a pinned version or a value read from those files.

| File                                                                                                                           | What it is (and the one place its values live)                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`versions.json`](versions.json)                                                                                               | Every pinned tool version, with its role.                                                                                                                                |
| [`package-scripts.json`](package-scripts.json)                                                                                 | The npm scripts and dev dependencies per repo type. [`package-scripts.md`](package-scripts.md) explains them; `package-fragment.mjs` prints the `package.json` fragment. |
| [`biome.shared.json`](biome.shared.json)                                                                                       | Lint, format and import-order rules. Managed: repos extend it.                                                                                                           |
| [`tsconfig.shared.json`](tsconfig.shared.json)                                                                                 | Strict compiler options for Node code. Managed.                                                                                                                          |
| [`tsconfig.bundler.shared.json`](tsconfig.bundler.shared.json)                                                                 | The same for bundled code (Workers, Astro, Vite). Managed.                                                                                                               |
| [`vitest.config.example.ts`](vitest.config.example.ts), [`vitest.config.workers.example.ts`](vitest.config.workers.example.ts) | Vitest, with coverage thresholds. The second runs inside workerd.                                                                                                        |
| [`fast-check.example.test.ts`](fast-check.example.test.ts), [`fast-check.example-subject.ts`](fast-check.example-subject.ts)   | A property-based test and the code it tests. Copy both, rename together.                                                                                                 |
| [`stryker.config.example.json`](stryker.config.example.json)                                                                   | Stryker with the Vitest runner, incremental, with thresholds.                                                                                                            |
| [`stryker.config.command-runner.example.json`](stryker.config.command-runner.example.json)                                     | Stryker for repos that test with `node:test`.                                                                                                                            |
| [`mutate-diff.mjs`](mutate-diff.mjs)                                                                                           | Runs Stryker only on what a branch changed. No dependencies. Managed.                                                                                                    |
| [`knip.json`](knip.json)                                                                                                       | Unused files, exports and dependencies.                                                                                                                                  |
| [`stubs/`](stubs)                                                                                                              | The thin seed files a repo keeps at its root that extend the managed ones.                                                                                               |
| [`test/`](test)                                                                                                                | Tests proving all of the above.                                                                                                                                          |

Node is always the latest Current release: `.nvmrc` holds `node`.

## Adopting it in a repository

Files whose name has `.shared.` are **managed**: copied unchanged to the repo root, never edited
there. Everything else the repo owns. This is the convention of the standards sync, so the sync
can take over the copying without moving anything.

- First, set `"type": "module"` in `package.json` and the Node version in `.nvmrc`. The configs
  assume ES modules and erasable TypeScript syntax (no enums, namespaces or constructor parameter
  properties). Node runs the code with type stripping, so this is a runtime rule too.
- Copy the files in the table below that your repo type needs. Never edit a managed file or anything
  under `standards/` in the repo: change it here and copy again. Local choices go in the stubs.
- Merge the fragment for your repo type into `package.json`
  (`node standards/typescript/package-fragment.mjs <type>`), keeping the script names listed
  under `required` in `package-scripts.json`. The fragment script reads `package-scripts.json`
  and `versions.json` from beside itself, and is not copied with the other configs: run it from a
  checkout of this baseline, or copy those three files into the repository first.
- Install the new dev dependencies with `npm install`, and commit the updated lockfile
  (`package-lock.json`) with the merge. The scripts below need them installed, and CI installs
  from the lockfile.
- Set the coverage thresholds in `vitest.config.ts` to what the repo measures today, rounded down,
  and only raise them.
- Run `npm run format` and commit the result on its own. Then run `npm run check` and fix what it
  finds. A repo with too much to fix at once records it as a baseline that may only shrink:
  [the lint README](../lint/README.md) has the commands.
- Run `npm run check:full` before the first PR, and add property tests and the mutation run for
  the code that matters most.

| Copy                                    | To                                     | For            |
| --------------------------------------- | -------------------------------------- | -------------- |
| `biome.shared.json`                     | `biome.shared.json`                    | every type     |
| `tsconfig.shared.json`                  | `tsconfig.shared.json`                 | every type     |
| `tsconfig.bundler.shared.json`          | `tsconfig.bundler.shared.json`         | workers, astro |
| `mutate-diff.mjs`                       | `standards/typescript/mutate-diff.mjs` | every type     |
| `../lint` without its `test` folder     | `standards/lint`                       | every type     |
| `../lint/eslint.shared.mjs`             | `eslint.shared.mjs`                    | every type     |
| `../lint/depcruise.shared.mjs`          | `depcruise.shared.mjs`                 | every type     |
| `../lint/stubs/eslint.config.mjs`       | `eslint.config.mjs`                    | every type     |
| `../lint/stubs/eslint.typed.config.mjs` | `eslint.typed.config.mjs`              | every type     |
| `../lint/stubs/.dependency-cruiser.mjs` | `.dependency-cruiser.mjs`              | every type     |
| `stubs/biome.json`                      | `biome.json`                           | every type     |
| `stubs/tsconfig.node.json`              | `tsconfig.json`                        | node           |
| `stubs/tsconfig.workers.json`           | `tsconfig.json`                        | workers        |
| `stubs/tsconfig.astro.json`             | `tsconfig.json`                        | astro          |
| `vitest.config.example.ts`              | `vitest.config.ts`                     | node, astro    |
| `vitest.config.workers.example.ts`      | `vitest.config.ts`                     | workers        |
| `stryker.config.example.json`           | `stryker.config.json`                  | every type     |
| `knip.json`                             | `knip.json`                            | every type     |

## The checks, and when they run

`check` takes seconds and runs before every push. CI runs the steps the `node-ci` inputs name, which
by default are not `check`: [`package-scripts.md`](package-scripts.md) lists the inputs that run
the gate. `check:full` takes minutes and runs before a PR that changes behaviour. It is `check`
without the plain test step, plus unused-code detection, coverage (which runs the tests) and the
diff-scoped mutation run, so the tests run once. Full mutation testing is the slowest: run it on a
schedule or on demand, never on every PR.

Git hooks, the hook runner and the cross-language runner that calls these scripts belong to the
cross-language standards; this directory only fixes the script names they call. The shared
`node-ci` workflow already calls scripts by these names.

## Mutation testing on a diff

A full Stryker run is too slow for every PR. `mutate-diff.mjs` mutates only the files the branch
changed against its merge base, and only those that `stryker.config.json` selects, so that file
stays the one place that says what is mutated.

Options (`--base`, `--lines`, `--print`, and pass-through arguments after `--`) are documented at
the top of the script. The `test:mutation:diff` script runs it.

It covers commits, uncommitted edits and new files, runs Stryker incrementally, and exits 0 doing
nothing when no mutable source changed. It works from any directory in the repository, uses the
Stryker installed there and never lets `npx` fetch a package, and refuses (exit 2) a base ref that
looks like an option or a changed file whose name has a comma, a colon or a backslash. Bracketed
names such as `[slug].ts` are mutated as themselves. Under `--lines`, a file whose only
change is deleted lines is skipped and the script says so. Keep the incremental file out of git and cache it in CI.
Stryker does not notice a changed dependency, environment variable or snapshot, so run the full
`test:mutation` now and then. That run passes Stryker's `--force`, so it reruns every mutant and
never reuses an earlier result; only the diff run reuses results. Leave generated and vendored code out of `mutate`.

The mutation tool is StrykerJS, the standard mutation tester for JavaScript and TypeScript, with
its official Vitest runner. `mutate-diff.mjs` is a thin wrapper that only chooses what to mutate.

## Per repo type

**Node and libraries.** The fragment as written. Typecheck is the native `tsc`.

**Cloudflare Workers.**

- Tests run in workerd through `@cloudflare/vitest-plugin`. A repo still on
  `@cloudflare/vitest-pool-workers` must migrate: that package is deprecated and does not support
  the current Vitest. The example turns remote bindings off so tests never need a Cloudflare login.
- `typecheck` and the typed lint scripts generate the runtime types first. The generated `worker-configuration.d.ts` need
  not be committed; Biome and knip ignore it.
- Coverage and thresholds were verified on a small Worker. Check the plugin's known issues before
  relying on a high floor for Durable Object code.
- Use the bundler tsconfig, because Wrangler bundles the code.

**Every profile.** The native compiler has its own programming interface, but not the JavaScript API
that tools such as Astro's own checker and typed lint rules are written against, so
`typescript` is an alias for the previous major's build and the native compiler sits beside it as
`@typescript/native` (see the astro profile in `package-scripts.json`: `tsc` is the native one;
`tsc6` is a binary the alias installs, not a script name).
The tests prove Astro's own checker works on this pairing and still catches errors in frontmatter. Move
to plain `typescript` only once both `@astrojs/check` and the typed lint tooling (`typescript-eslint` and the
typed ESLint rules) support the native compiler. The Astro stub extends Astro's strictest
config first and the bundler config second, and adds `DOM` to `lib`. Biome reads only the
frontmatter of `.astro` files, which is why its unused-code rules are off there; Astro's own checker is
the real gate for them.

**Repos that test with `node:test`.** Stryker has no `node:test` runner. Either migrate those
tests to Vitest, which is close in syntax and brings everything above, or use the command-runner
example. That runs the whole suite once per mutant, with no per-test coverage and no incremental
reuse, so it is much slower: run it on a diff or nightly. Keep `node:test` only for small tooling
repos that will not have a mutation gate.

## What this deliberately leaves off

- **The Stryker TypeScript checker.** It uses the old TypeScript JavaScript API, which the native
  compiler does not provide. The
  cost is a few more mutants that fail to compile; Stryker reports them as such.
- **Biome's all-rules preset.** Too noisy to adopt across existing repos in one step. The lint
  slice in `standards/lint/` covers the rules that are not in Biome's preset, with its own README.
- **A mutation score in `check`.** It is slow, so it lives in `check:full` and on a schedule.
- **Browser and end-to-end test setup.** Playwright and runtime gates are separate.
- **Husky and lint-staged.** lefthook replaces both.
- **Anything that costs money.** Every tool here is free and runs offline.

The two promise rules in `biome.json` still sit in Biome's `nursery` group. They are safe only
because Biome is pinned exactly and bumps go through review.

## Keeping it current

Renovate should group these packages and hold bumps of the tools in `versions.json` for review,
since each can change what a rule means. To move a version, change `versions.json` and the schema
URLs in `biome.json` and `knip.json`, then run the tests: they fail if the files disagree, or if
markdown starts repeating a value.

## Running the tests

```sh
node standards/typescript/test/run.mjs                # everything
node standards/typescript/test/run.mjs biome stryker  # some files
```

The pinned tools install once per run into a fresh private temporary directory (created with
`mkdtemp`, removed afterwards), never into this repository, and each fixture project links to it.
There is no lockfile, so the tools' own dependencies are whatever the registry serves that day:
acceptable for tests, not for a product repo. It needs network access to the npm registry. Each
file in `test/` is named for what it proves.
