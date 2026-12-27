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
| `clippy.toml` | repo root | every threshold, and tests may unwrap/expect/panic |
| `lints.fragment.toml` | end of the workspace `Cargo.toml` | `[workspace.lints]`: the house lint table (panic paths, swallowed errors, debug output, unsafe, parameters, pedantic) |
| `unsafe-allowlist.py` | `scripts/` | fails on unsafe code in a file the allow-list does not name |
| `../lint/ratchet.py` | `scripts/ratchet.py` | counts WARN-level lints per lint and never lets a count rise |
| `../lint/ast-grep/rust/` | `.ast-grep/rust/` | the comment, test-hygiene and swallowed-error rules clippy cannot express |
| `deny.toml` | repo root | licence allow-list, bans, sources |
| `nextest.toml` | `.config/nextest.toml` | `default`, `ci` (JUnit) and `mutants` profiles |
| `mutants.toml` | `.cargo/mutants.toml` | nextest, timeouts, exclusions, sharding notes |
| `proptest_example.rs` | a crate's `tests/` | the shape of a property test |
| `commands.toml` | read by CI, hooks and tests | the exact commands every repo exposes; `commands.md` explains them |
| `versions.toml` | `standards/rust/` | the pinned toolchain and tool versions, written once |
| `test/` | not copied | proves all of the above on a fixture crate and on bad and good samples |

## Adopt in a repo

1. Copy `rustfmt.toml`, `clippy.toml` and `deny.toml` to the repo root,
   `nextest.toml` to `.config/nextest.toml` and `mutants.toml` to
   `.cargo/mutants.toml`. Do not add a `rust-toolchain.toml` (see Versions).
   If the crate declares a lower `rust-version` (MSRV), test that in a second
   CI job through rust-ci's `toolchain` input.
2. Append `lints.fragment.toml` to the workspace `Cargo.toml` and add
   `[lints] workspace = true` to each member. Run the `lint` command and fix, or
   for a justified exception `#[expect]` one site with a reason. Do not loosen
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
   Install ast-grep too, at the version in its `[cross-language]` table:
   `npm install --global --ignore-scripts @ast-grep/cli@VERSION`, or the PyPI
   package `ast-grep-cli`.
6. Run every command in `commands.toml`. The sync places it, and owns it, at
   `standards/rust/`, with `versions.toml` beside it, `scripts/ratchet.py`,
   `scripts/unsafe-allowlist.py` and `.ast-grep/rust/`. The commands cover every
   workspace member
   and every feature; a repo where that cannot work sets the scope variable
   described at the top of that file.
7. Install the Git hooks. Run `npm install --global lefthook@VERSION` with the version
   from the `[cross-language]` table of `versions.toml`, then `lefthook install` in the
   repo. A hook that cannot find lefthook fails the commit.
   Expose the commands under the repo's own task runner too, with the same names.
8. Add `mutants.out*/` and `lcov.info` to `.gitignore`: the mutation and
   coverage commands leave them in the workspace root.
9. `test-doc` needs a library target: in a repo of binaries only, leave it out.
10. Know what the diff run cannot see: a change to nothing but `Cargo.toml`
    or a file pulled in by `include_str!` exits 0 with `Diff file is empty`.

## House lint rules

The rules live in the config files and nowhere else; this section says which
file holds which kind, so nothing here can go stale.

| Rule family | Where it is enforced |
|---|---|
| Panic paths, swallowed errors, debug output, unsafe use and its comments, attribute escapes, parameter shape, unused results | the lint table in `lints.fragment.toml`, thresholds in `clippy.toml`, run by the lint command |
| Complexity, nesting, function length | measured, never denied: the ratchet command counts them against `ratchet-baseline.json` |
| Where unsafe may live | `unsafe-allowlist.txt` at the repo root (`path  # reason` per line), checked by the unsafe-allowlist command |
| Comment rules (ticket ids, banners, TODO markers, commented-out code), test hygiene (sleeps, wall clock, unseeded randomness, no assertion), errors matched or converted and dropped, parameter counts that do not include `self`, flags behind a reference or an `Option` | ast-grep rules in `../lint/ast-grep/rust/`, run by the ast command |
| Import boundaries | one crate per layer, so the dependency graph is the contract; `bans.deny` in `deny.toml` takes `{ crate, wrappers }` entries for a crate only some crates may use; `pub(crate)` by default, which the lint table checks for items nothing outside needs |

An escape needs a reason: `#[expect(lint, reason = "...")]`, never a bare
allow, and an unsafe block needs a SAFETY comment as well as an allow-list line.

**The ast-grep rules have no escape.** An `ast-grep-ignore` comment can switch
every one of them off, for one line or a whole file, including the finder the
unsafe allow-list reads. So the ast and unsafe-allowlist commands fail when any
`.rs` file contains that text, whatever the spelling: in a comment, a string or
prose, with or without a rule id or a reason, allow-listed file or not. They
search every `.rs` file, build output included. Fix the code the rule reports,
or change the rule here.

**An ignore file hides nothing from the rules.** Both scans read hidden files
and ignored files. They leave
out only what git both ignores and does
not track. No link is followed: a linked directory or `.rs` file must resolve
to code that is read at its own path, or the command fails. The exception is an
untracked link to a directory that the ignore rules would leave out if it were a
directory (`target/`), as a shared or worktree setup makes.

### Not lintable

Say so rather than pretend. These stay in the repo's `AGENTS.md` by pointer to
the house standard, and in review:

- **Magic numbers.** clippy has no lint for them. Name a constant when a number
  carries meaning.
- **Functional style** (pure functions, immutability by default, composition
  over inheritance). No linter can judge it.
- **Naming quality**, and **whether a crate boundary is the right one**: the
  tools only enforce the boundaries a repo declares.
- **Backwards-compatibility shims.** Nothing tells a shim from any other
  function.
- **Cross-crate dead code.** The compiler sees unused private items, but a
  `pub` item no other crate uses is invisible to it; a crate's public surface is
  kept small by `pub(crate)` and review.
- **Test quality beyond hygiene.** Mutation testing measures it; no lint does.

## Calling Claude from Rust

A new Rust service that calls the Claude API uses the official
[Rust SDK](https://claude.com/changelog/rust-sdk-for-claude-api), the
`anthropic` crate, rather than a hand-written HTTP client or a community crate.
Use 0.1.0 or later: earlier releases under that name are an older community SDK.
Pin it exactly (`=` before the version in `Cargo.toml`) and commit
`Cargo.lock`: it is in public beta, and before its first stable release a minor
release may break the build. Upgrade it in its own pull request; the Renovate
presets give it one and never automerge it. They also label
it `needs-human-review`, the default opt-out label of `auto-merge-gate.yml`; a
repository that gave the gate another label adds that one itself.

Adopting it also needs the `CDLA-Permissive-2.0` licence allowed, for
`webpki-root-certs`, which the SDK's HTTP stack brings in. The baseline
`deny.toml` does not allow it, so the `deps` command fails until it does.
Adding a licence is the owner's decision: get it before adopting the SDK.

## Deliberate omissions

- **No `forbid` level for unsafe code, workspace or per crate:** forbid cannot be lifted for one site, so the workspace denies it and the allow-list names where it may live.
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

`standards/rust/test/lint_rules.py` (run by `run.sh`, and runnable alone) is
the proof that each rule is real: it runs the pinned clippy, ast-grep, the
unsafe allow-list script, cargo-deny and the ratchet command over a bad and a
good sample for every rule. A bad sample must fire its rule at the configured
level; a good sample must be silent. `STD_RS_DIR` points it at another copy of
the configs to show the samples fail against a configuration that lacks the
rules.

The test also fails if any text file here repeats a version, threshold,
command or tool flag that a config file already holds (Markdown, comments and
Rust files included, even when a command is wrapped over lines), and when a
`rust-toolchain.toml` appears.
