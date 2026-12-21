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
| `deps` | licences, bans and sources through cargo-deny | pre-push, every PR |

## Reading the results

- `mutation-diff` exits 0 when every mutant was caught, 2 when some survived
  (a test is missing), 3 on timeouts and 4 when the unmutated tests already
  fail. A diff that changes only tests runs no mutants.
  It also exits 0 when production code changed but nothing in it can be
  mutated (a comment or a type definition); it then prints a `WARNING` that
  nothing was tested. Read that as untested, not as passed.
  It also exits 0 when production code changed but nothing in it can be
  mutated (a comment or a type definition); it then prints a `WARNING` that
  nothing was tested. Read that as untested, not as passed. The diff runs from the
  merge base to the working tree, so uncommitted edits to tracked files count;
  a brand-new file counts once it is staged with `git add -N`. It is written
  to a temporary directory, never into the repository. `mutation-diff` is the fast check,
  not a replacement for the nightly full run.
- The mutation tool writes its results to `mutants.out*/` and the coverage
  command writes `lcov.info`, both in the workspace root: keep them ignored.
- `test-doc` needs a library target somewhere in the scope: in a repo of
  binaries only it fails, so leave it out there.
- The mutation tool writes its results to `mutants.out*/` and the coverage
  command writes `lcov.info`, both in the workspace root: keep them ignored.
- `test-doc` needs a library target somewhere in the scope: in a repo of
  binaries only it fails, so leave it out there.
- Parallelism for mutation runs is a command-line flag only (cargo-mutants has
  no config key for it); keep it low, see the command.
- Commit the `proptest-regressions/` files proptest writes: each is a failing
  input kept as a permanent test.
- Do not set `RUSTFLAGS` for coverage runs: it invalidates the build cache. The
  lint command already denies warnings.
