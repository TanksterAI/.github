# Lint slice: where things live

This folder holds the shared lint setup for TypeScript repositories. Each value is stated once, in
the file that applies it. This page only points.

- Ignore list, read by every tool that can read a JSON file: [`lint.config.json`](lint.config.json)
- Untyped and typed ESLint rules, one shared suppressions file: [`eslint.shared.mjs`](eslint.shared.mjs)
- Import boundaries for source, tests and mocks: [`depcruise.shared.mjs`](depcruise.shared.mjs)
- The per-rule count collector, which reads every tool and prints JSON: [`counts.mjs`](counts.mjs)
- The count ratchet, shared by every language and byte-identical across repositories: [`ratchet.py`](ratchet.py)
- The baseline used while no ratchet file exists yet: [`no-baseline.json`](no-baseline.json)
- ast-grep rule configuration for TypeScript: [`ast-grep/typescript/sgconfig.yml`](ast-grep/typescript/sgconfig.yml)
- ast-grep rules for TypeScript, comment rules included: [`ast-grep/typescript/rules`](ast-grep/typescript/rules)
- Stubs a repository copies to its root, which extend the managed files: [`stubs`](stubs)
- Branded types, as a worked example: [`branded.example.ts`](branded.example.ts)
- Rules that no tool can check, and where the agent rules send them: [`agents-only.json`](agents-only.json)
- Tests that run the pinned tools against fixtures: [`test/run.mjs`](test/run.mjs)
- Package scripts that call all of this, per repository type: [`../typescript/package-scripts.json`](../typescript/package-scripts.json)
- Biome settings shared by every profile: [`../typescript/biome.shared.json`](../typescript/biome.shared.json)

Two tiers run the same rule set. The fast tier runs at commit, the typed tier at push and in CI.
Thresholds and levels live in the config files above, never in this page or in test names.
