# Commands every Go repo exposes

The commands live in [`commands.toml`](commands.toml), once. CI, the local
hooks and the tests all read that file, so this page says only what each name
is for and when it runs. Do not copy a command or a flag value into a document:
link to the file instead.

| Name | Purpose | Runs |
|---|---|---|
| `fmt` | formatting check; exits non-zero when a file would change | pre-commit, pre-push, every PR, blocking |
| `lint` | the house lint rules | pre-push, every PR, blocking |
| `vet` | the toolchain's own vet checks | pre-push, every PR, blocking |
| `test` | unit and property tests in random order | pre-push, every PR, blocking |
| `coverage` | coverage profile | nightly, reported; each repo sets and raises its own floor |
| `mutation-diff` | mutation testing on the lines the diff touches | locally before a risky change; nightly; never every PR |
| `mutation` | mutation testing on everything | nightly only |
| `ast` | the comment and test-hygiene rules the linters cannot express; refuses any `ast-grep-ignore` text in a `.go` file | pre-commit on changed files, pre-push, every PR, blocking |
| `ratchet` | complexity, nesting and length counted per linter against `ratchet-baseline.json`; a count may fall, never rise | every PR, blocking on a rise |
| `arch` | layer boundaries between your own components | pre-push, every PR; only in a repo that has a layer file |

## Reading the results

- `ratchet` creates nothing by itself: the first run in a repo records today's
  counts in a reviewed commit, and a later change that lowers a count updates
  the file in the same change. Never edit a number upward.
- The mutation commands exit with distinct codes; the tool's own help lists
  them. A gate on efficacy lives in `.gremlins.yaml`, not in the command.
- Commit the `testdata/rapid/` files the property-test library writes: each is
  a failing input kept as a permanent regression test.
