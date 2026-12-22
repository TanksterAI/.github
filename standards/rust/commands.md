# Commands every Rust repo exposes

The commands live in [`commands.toml`](commands.toml), once. CI, the local
hooks and `test/run.sh` all read that file, so this page says only what each
name is for and when it runs. Do not copy a command or a flag value into a
document: link to the file instead.

| Name | Purpose | Runs |
|---|---|---|
| `fmt` | formatting check | pre-commit, pre-push, every PR, blocking |
| `lint` | clippy with warnings denied, using the lint table and `clippy.toml` | pre-push, every PR, blocking |
| `test`, `test-doc` | unit and integration tests under nextest, then doctests (nextest skips them) | pre-push, every PR, blocking |
| `coverage` | LCOV report from llvm-cov over nextest | nightly, reported; each repo sets and raises its own floor |
| `mutation-diff` | cargo-mutants on the lines the diff touches | locally before a risky change; nightly; never every PR |
| `mutation-shard` | one shard of a full mutation run | nightly only |
| `deps` | licences, bans and sources through cargo-deny; the bans list is where a repo declares which crates may use which | pre-push, every PR |
| `ast` | the ast-grep rules clippy cannot express: comments, test hygiene, dropped errors; refuses any `ast-grep-ignore` text in a `.rs` file | pre-commit on changed files, pre-push, every PR, blocking |
| `unsafe-allowlist` | unsafe code only in the files `unsafe-allowlist.txt` names, each with a reason; refuses any `ast-grep-ignore` text in a `.rs` file | pre-push, every PR, blocking |
| `ratchet` | WARN-level lints counted per lint against `ratchet-baseline.json`; a count may fall, never rise | every PR, blocking on a rise |

## Reading the results

- `ratchet` creates nothing by itself: the first run in a repo records today's
  counts in a reviewed commit, and a later change that lowers a count updates
  the file in the same change. Never edit a number upward.

- `mutation-diff` exits 0 when every mutant was caught, 2 when some survived
  (a test is missing), 3 on timeouts and 4 when the unmutated tests already
  fail. A diff that changes only tests runs no mutants.
  It also exits 0 when production code changed but nothing in it can be
  mutated (a comment or a type definition); it then prints a `WARNING` that
  nothing was tested. Read that as untested, not as passed. The diff runs from the
  merge base to the working tree, so uncommitted edits and new files that are
  not ignored count, without touching your git index. It is written
  to a temporary directory, never into the repository. It covers the whole
  workspace from whichever directory it is run in. It looks at Rust sources
  only: a change to nothing but `Cargo.toml` or a file pulled in by
  `include_str!` exits 0 with `Diff file is empty` and no warning, and is
  untested. Production code in a directory named `tests` or `generated` is
  neither mutated nor warned about. `mutation-diff` is the fast check,
  not a replacement for the nightly full run.
- The mutation tool writes its results to `mutants.out*/` and the coverage
  command writes `lcov.info`, both in the workspace root: keep them ignored.
- `test-doc` needs a library target somewhere in the scope: in a repo of
  binaries only it fails, so leave it out there.
- The mutation commands take their scope from `MUTANTS_SCOPE`, not from the
  scope variable of the other commands: the mutation tool reads an exclusion
  as a file pattern, not a package name, so a shared value would silently skip
  files in other crates. See `commands.toml`.
- Parallelism for mutation runs is a command-line flag only (cargo-mutants has
  no config key for it); keep it low, see the command.
- Commit the `proptest-regressions/` files proptest writes: each is a failing
  input kept as a permanent test.
- Do not set `RUSTFLAGS` for coverage runs: it invalidates the build cache. The
  lint command already denies warnings.
