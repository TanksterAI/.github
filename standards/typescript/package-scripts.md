# npm scripts every TypeScript repo exposes

Every TypeScript repository has the same required script names (the `required` list), so a person, an agent, a git hook
and CI all type the same thing. The commands behind them are written down once, in
[`package-scripts.json`](package-scripts.json), per repo type (`node`, `workers`, `astro`). The
exact-pinned dev dependencies come from [`versions.json`](versions.json). Nothing here repeats
them.

Print the fragment to merge into `package.json`:

```sh
node standards/typescript/package-fragment.mjs node     # or workers, astro
```

The fragment script is not copied into a repository with the other configs. Run it from a checkout
of this baseline, or copy `package-fragment.mjs`, `package-scripts.json` and `versions.json` into the
repository first: it reads the other two from beside itself.

| Script                | Purpose                                                                              | Fails when                               |
| --------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------- |
| `lint`                | the fast tier, then the typed tier, then unused-code checks                          | any step fails                           |
| `lint:fast`           | Biome lint, untyped ESLint and the count ratchet; run at commit                      | a rule at `error` fires or a count rises |
| `lint:typed`          | typed ESLint only; run at push and in CI                                             | a typed rule fires                       |
| `lint:ratchet`        | counts ast-grep, dependency-graph and warn-level findings against the baseline       | a count rises above the baseline         |
| `lint:ratchet:update` | lowers the baseline to today's counts; never raises one                              | a count would rise                       |
| `lint:baseline`       | records today's ESLint findings as suppressions (documented in the lint README)      | never (it records)                       |
| `lint:prune`          | removes suppressions that no longer match a finding                                  | never (it prunes)                        |
| `format`              | writes formatting and import order                                                   | never (it fixes)                         |
| `format:check`        | checks formatting and import order, changes nothing                                  | a file would change                      |
| `typecheck`           | the type gate (Astro: Astro's own checker; Workers: generates runtime types first)   | any type error                           |
| `test`                | the unit tests, once                                                                 | a test fails                             |
| `test:coverage`       | the tests with coverage and the thresholds in the Vitest config                      | a threshold is missed                    |
| `test:mutation`       | Stryker over everything the config mutates, every mutant run afresh (`--force`)      | the score is under its break threshold   |
| `check`               | `lint`, `format:check`, `typecheck`, `test`: the fast gate, run by the pre-push hook | any step fails                           |

Workers and Astro also have `types`, which generates the types their code relies on. The typed lint
scripts and `typecheck` run it first, because code whose types are missing passes typed lint.

Also defined for every repo type: `knip` (unused files, exports and dependencies),
`test:mutation:diff` (Stryker on what changed against the base branch) and `check:full` (`check` without
the plain `test` step, plus `knip`, coverage and the diff-scoped mutation run, so the tests run
once).

Rules for the scripts:

- `lint` and `format:check` split the work of one Biome pass, because formatting and import order
  are not lint rules. Between them nothing is skipped, and they do not overlap.
- Keep the required names exact. Add scripts of your own beside them, never instead of them.
- The shared `node-ci` workflow does not run `check`. With its defaults it runs the install, then
  `npm run lint`, `npm run typecheck`, `npm test` and `npm run build`, and nothing else: no
  `format:check`, no `knip`, no coverage, no mutation. A passing `npm run check` locally is not a
  passing CI run. To run the gate `check` defines, a repository sets node-ci's `lint` input to
  `npm run lint && npm run format:check` and its `build` input to empty; the defaults for
  `typecheck` and `test` already run those steps. To run `check:full` as one step, it sets `lint`
  to `npm run check:full` and clears `typecheck`, `test` and `build`. That step needs the base
  branch, which node-ci's default shallow checkout lacks, so the diff-scoped mutation run fails
  there unless the caller fetches it.
- Dependencies are pinned exactly: no `^`, no `~`.
- A repo adopting in steps can point `test:mutation` at a command that fails with a message, so
  the name exists and the gap is loud.
