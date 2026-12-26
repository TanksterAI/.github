# Lint slice: where things live

This folder holds the shared lint setup for TypeScript repositories. Each value is stated once, in
the file that applies it. This page only points.

- Ignore list, read by every tool that can read a JSON file: [`lint.config.json`](lint.config.json)
- Untyped and typed ESLint rules, one shared suppressions file: [`eslint.shared.mjs`](eslint.shared.mjs)
- House ESLint rules that no published plugin has: [`house.mjs`](house.mjs)
- ts-pattern branching rules: [`match-rules.ts`](match-rules.ts)
- Which types those rules treat as closed: [`closed-types.ts`](closed-types.ts)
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

The files a repository copies, and where they go, are listed once, in
[the TypeScript README](../typescript/README.md).

## Branching with ts-pattern

`switch` and `else if` chains over one value become `match()`, ending in `.exhaustive()`. `.otherwise()`
and `.with(P._)` are for open input only. Zod stays the validator at the boundary and the source of
branded types. A state transition matches the pair:

```ts
const next = (state: 'idle' | 'busy', event: 'start' | 'stop') =>
  match([state, event] as const)
    .with(['idle', 'start'], () => 'busy' as const)
    .with(['busy', 'stop'], () => 'idle' as const)
    .with(['idle', 'stop'], ['busy', 'start'], () => state)
    .exhaustive();
```

The compiler checks every combination, and that cost multiplies: keep a tuple to a few small unions
(a few hundred combinations can take minutes and gigabytes), and split larger state machines by
state. On a closed union every wildcard or guard of `P` is refused unless it sits beside a written
value (`P.union` of written values and `P.nullish` name theirs; `P.shape` and `P.intersection` count
as what they are given). Closed means written values, tuples of them and discriminated unions. A
single object with a union property, such as `{ type: 'go' | 'stop' }`, is not one, so
`.otherwise()` is allowed on it; match `value.type` to have every case checked. Call `match()` in
the file that imports it from `ts-pattern`: holding `match` or `P` whole in another name, argument
or object, or re-exporting either, is refused. The rules read the source as written: a pattern or constant held in a variable
is not looked into, an `else if` chain is seen only when it compares with a literal or an Upper-case
name (`Kind.A`, `KIND_A`), and `.when()` is not judged. `ts-pattern` reached through `require()` or
`import()` is not followed. Nor are contortions that hide what is written: a wildcard in a spread
object, behind `?:` or `??`, or in `P.select(KEY)` with the name in a constant, and `tp[name]` on a
namespace import. `.exhaustive()` trusts type guards and class shapes. Give a generic value its
union, `match<State>(value)`.

## Adopting with a backlog

Findings that exist on the day of adoption are recorded once and may only shrink. In order:

```sh
npm run format
npm run lint:baseline
npm run lint:ratchet:update -- --init
npm run check
```

Commit the two files this writes: `eslint-suppressions.json` holds the ESLint findings and
`lint-ratchet.json` the counts of everything else. Two kinds of finding have no baseline. A Biome
error is fixed, or its rule is set to `warn` in the repository's own `biome.json`, which makes the
ratchet count it. A knip finding is fixed.

A file copied from another repository, to be kept identical, is never edited to satisfy a check:
its findings are recorded like the rest, and fixed where the file is maintained.

## Bringing the backlog down

After fixing recorded findings, lock the gain in and commit both files:

```sh
npm run lint:prune
npm run lint:ratchet:update
```

## Switching a check off for one line

Each tool has its own comment for that, and each needs the rule it is for and a reason in words; a
comment without them is an error. This is also the way to keep a test that can run only in some
places: suppress the line and say what is missing elsewhere.

ESLint's configuration comments, and a comment that switches off the checks on these reasons, are
refused as a file that cannot be read. No comment and no baseline can get past that: remove it.

## Known limits

- The import boundaries cover one source root, `src` unless the `.dependency-cruiser.mjs` stub passes
  another. In a monorepo the other packages are checked for cycles only, because the package scripts
  read just that one stub.
- ast-grep reads every TypeScript and JavaScript file as TSX, so that one rule set covers them all.
  After a `<Type>value` cast in a `.ts` file it can miss later findings. ESLint refuses that cast;
  one recorded in the baseline keeps the gap until it is rewritten with `as`.
- A bare number sign with digits is not reported as an issue reference: it can as well be a colour.
- A snapshot, sleep or clock hidden behind a helper with another name is not seen.
- An issue reference in brackets is seen only where it ends a line.
- Typed linting reports a file that no `tsconfig` includes as an error: add it to `include`.
