# Rust tooling baseline

Configs and commands for every Rust repo in the organisation. Nothing in this
directory runs by itself: a repo adopts it by copying the files (the org-wide
sync is a separate change). `rust-ci.yml` keeps its current behaviour and is
not touched by this baseline.

## Versions

Pinned once, in [`versions.toml`](versions.toml): the toolchain and the cargo
tools. The nextest minimum also sits in [`nextest.toml`](nextest.toml), where
nextest reads it, and a test keeps the two equal. They were checked against
crates.io and static.rust-lang.org when this baseline was written. No other
file repeats them, so nothing can drift; a test fails if one does.

**There is no `rust-toolchain.toml`, on purpose.** One at a repo root overrides
whatever toolchain the caller selects, so [`rust-ci.yml`](../../.github/workflows/rust-ci.yml)'s
`toolchain` input would become a silent no-op and CI would test something other
than what its caller asked for. The pin is read from `versions.toml` and passed
to that input instead; a crate with an older `rust-version` (its MSRV) gets a
second CI job that passes its MSRV there. Locally, install it with `rustup` and name
it in `RUSTUP_TOOLCHAIN`; the test does exactly that.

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
| `versions.toml` | not copied | the pinned toolchain and tool versions, written once |
| `test/` | not copied | proves all of the above on a fixture crate |

## Adopt in a repo

1. Copy `rustfmt.toml`, `clippy.toml` and `deny.toml` to the repo root,
   `nextest.toml` to `.config/nextest.toml` and `mutants.toml` to
   `.cargo/mutants.toml`. Do not add a `rust-toolchain.toml` (see Versions).
   If the crate declares a lower `rust-version` (MSRV), test that in a second
   CI job through rust-ci's `toolchain` input.
2. Append `lints.fragment.toml` to the workspace `Cargo.toml` and add
   `[lints] workspace = true` to each member. Run the `lint` command and fix, or
   for a justified exception `#[allow]` one site with a reason. Do not loosen
   the table to make a change pass. `clippy.toml` lets `#[test]` functions and
   `#[cfg(test)]` modules unwrap; a helper in `tests/` that is neither still
   gets the production rules, so mark it or move it into a test module.
   A member without those two lines gets none of the table and `lint` still
   passes, so check every member's `Cargo.toml`, and every crate added later.
3. Apply the formatter once (the fmt command without its check option), in its
   own commit, so later diffs are clean.
4. Add proptest, pinned exactly at the version in `versions.toml`, under
   `[dev-dependencies]` of a crate with logic to test, and start from
   `proptest_example.rs`. Commit `proptest-regressions/`.
5. Install the cargo tools with `cargo install --locked NAME@VERSION`, taking
   each name and version from the `[tools]` table of `versions.toml`.
6. Run every command in `commands.toml`. They cover every workspace member
   and every feature; a repo where that cannot work sets the scope variable
   described at the top of that file.
7. Expose the commands under the repo's own task runner (`just`, `make`, or the
   local hook runner) with the same names.
8. Add `mutants.out*/` and `lcov.info` to `.gitignore`: the mutation and
   coverage commands leave them in the workspace root.
9. `test-doc` needs a library target: in a repo of binaries only, leave it out.
10. Know what the diff run cannot see: a change to nothing but `Cargo.toml`
    or a file pulled in by `include_str!` exits 0 with `Diff file is empty`.

## Calling Claude from Rust

A new Rust service that calls the Claude API uses the official
[Rust SDK](https://claude.com/changelog/rust-sdk-for-claude-api), the
`anthropic` crate, rather than a hand-written HTTP client or a community crate.
Use 0.1.0 or later: earlier releases under that name are an older community SDK.
Pin it exactly (`=` before the version in `Cargo.toml`) and commit
`Cargo.lock`: it is in public beta, and before its first stable release a minor
release may break the build. Upgrade it in its own pull request; the Renovate
presets give it one and never automerge it.

Adopting it also needs the `CDLA-Permissive-2.0` licence allowed, for
`webpki-root-certs`, which the SDK's HTTP stack brings in. The baseline
`deny.toml` does not allow it, so the `deps` command fails until it does.
Adding a licence is the owner's decision: get it before adopting the SDK.

## Deliberate omissions

- **No `#![forbid(unsafe_code)]` per crate:** the workspace lint does it, in one place.
- **No nightly-only rustfmt options** (import grouping, comment wrapping): they warn on stable.
- **No `[advisories]` in `deny.toml`:** osv-scanner already reads `Cargo.lock`.
- **No mutation testing on every PR:** it rebuilds per mutant. Local diff runs and nightly shards only.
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
checks that: every TOML file parses; lint, tests, doctests and coverage reach
every member, feature and target; a flaky test is not retried; the format command passes and rejects a
badly formatted file; the lint command passes and rejects `unwrap`, `expect`,
`panic!`, `dbg!`, `unsafe` and a pedantic cast, and its scope opt-out works;
nextest runs the unit tests and the proptest example and writes JUnit; the deps
command passes on a private crate with no licence field and refuses a wildcard
dependency and a copyleft licence; the coverage command writes `lcov.info`;
the mutation commands list, shard and diff correctly, including uncommitted
edits, a workspace below the git root, a root package with members and a git
config that renames the diff prefixes, new files never staged, and write no diff file into the
repository. The commands are read from
`commands.toml`, never restated. CI
([`standards-rust.yml`](../../.github/workflows/standards-rust.yml)) runs it
with every tool required. The fixture needs network access to crates.io
for its one dependency, and the pinned toolchain comes from
static.rust-lang.org through `rustup` on first run.

The test also fails if any text file here repeats a version, threshold,
command or tool flag that a config file already holds (Markdown, comments and
Rust files included, even when a command is wrapped over lines), and when a
`rust-toolchain.toml` appears.
