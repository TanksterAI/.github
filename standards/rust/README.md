# Rust tooling baseline

Configs and commands for every Rust repo in the organisation. Nothing in this
directory runs by itself: a repo adopts it by copying the files (the org-wide
sync is a separate change). `rust-ci.yml` keeps its current behaviour
(`cargo fmt --check`, clippy with `-D warnings`, tests, the no-panics scan) and
is not touched by this baseline.

## Versions

Pinned once, in [`versions.toml`](versions.toml), with the toolchain in
[`rust-toolchain.toml`](rust-toolchain.toml) and the nextest minimum in
[`nextest.toml`](nextest.toml). They were checked against crates.io and
static.rust-lang.org when this baseline was written. This page repeats none of
them, so it cannot drift; a test fails if any Markdown file does.

Tools: the Rust toolchain (rustc, cargo, clippy, rustfmt), cargo-nextest,
proptest, cargo-llvm-cov, cargo-mutants and cargo-deny (without its advisories
check: osv-scanner covers those). All are free and open source.

## Files

| File | Goes to | Purpose |
|---|---|---|
| `rustfmt.toml` | repo root | stable-only format options |
| `clippy.toml` | repo root | thresholds, and tests may unwrap/expect/panic |
| `lints.fragment.toml` | end of the workspace `Cargo.toml` | `[workspace.lints]`: forbid unsafe, deny panic paths, pedantic on |
| `deny.toml` | repo root | licence allow-list, bans, sources |
| `nextest.toml` | `.config/nextest.toml` | `default`, `ci` (JUnit) and `mutants` profiles |
| `mutants.toml` | `.cargo/mutants.toml` | nextest, timeouts, exclusions, sharding notes |
| `proptest_example.rs` | a crate's `tests/` | the shape of a property test |
| `commands.toml` | read by CI, hooks and tests | the exact commands every repo exposes; `commands.md` explains them |
| `rust-toolchain.toml` | repo root | the pinned toolchain |
| `versions.toml` | not copied | the pinned tool versions, written once |
| `test/` | not copied | proves all of the above on a fixture crate |

## Adopt in a repo

1. Copy `rust-toolchain.toml`, `rustfmt.toml`, `clippy.toml` and `deny.toml` to
   the repo root, `nextest.toml` to `.config/nextest.toml` and `mutants.toml` to
   `.cargo/mutants.toml`. If the crate declares a lower `rust-version` (MSRV),
   keep testing that in CI through rust-ci's `toolchain` input as well.
2. Append `lints.fragment.toml` to the workspace `Cargo.toml` and add
   `[lints] workspace = true` to each member. Run the `lint` command and fix, or
   for a justified exception `#[allow]` one site with a reason. Do not loosen
   the table to make a change pass.
3. Run `cargo fmt --all` once, in its own commit, so later diffs are clean.
4. Add proptest, pinned exactly at the version in `versions.toml`, under
   `[dev-dependencies]` of a crate with logic to test, and start from
   `proptest_example.rs`. Commit `proptest-regressions/`.
5. Install the cargo tools with `cargo install --locked NAME@VERSION`, taking
   each name and version from the `[tools]` table of `versions.toml`.
6. Run every command in `commands.toml`.
7. Expose the commands under the repo's own task runner (`just`, `make`, or the
   local hook runner) with the same names.

## Deliberate omissions

- **No `#![forbid(unsafe_code)]` per crate:** the workspace lint does it, in one place.
- **No nightly-only rustfmt options** (import grouping, comment wrapping): they warn on stable.
- **No `[advisories]` in `deny.toml`:** osv-scanner already reads `Cargo.lock`.
- **No mutation testing on every PR:** it rebuilds per mutant. Local `--in-diff` and nightly shards only.
- **No coverage floor in the baseline:** each repo sets its own and ratchets it up.
- **No `cargo-machete`, `cargo-tarpaulin`, `quickcheck`:** not chosen; llvm-cov and proptest are the picks.
- **`clippy::indexing_slicing`, `arithmetic_side_effects`, `restriction` group:** too noisy for a baseline.
- **No change to `rust-ci.yml`:** wiring these into the reusable workflow (opt-in inputs, off by default) is a separate change.

## Test it

```sh
standards/rust/test/run.sh                 # a missing cargo tool is reported as SKIP
REQUIRE_ALL=1 standards/rust/test/run.sh   # a missing cargo tool is a failure (for CI)
```

The test builds a small workspace in a temp directory from these files and
checks that: every TOML file parses; `cargo fmt --check` passes and rejects a
badly formatted file; clippy passes with the lints and rejects `unwrap`,
`expect`, `panic!`, `dbg!`, `unsafe` and a pedantic cast; nextest runs the unit
tests and the proptest example and writes JUnit; `cargo deny check licenses
bans sources` passes and refuses a wildcard dependency; the coverage command
writes `lcov.info`; `cargo mutants --list` reads the config, `--shard` splits the
list with no gap, and `--in-diff` runs on a real diff. It needs network access
to crates.io for the fixture's one dependency.

The test also fails if any Markdown file repeats a version, threshold or
command read from the files above.
