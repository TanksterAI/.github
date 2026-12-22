#!/usr/bin/env bash
# Proves standards/rust on a small fixture crate built in a temp dir.
#
#   standards/rust/test/run.sh              run everything; a missing tool is SKIP
#   REQUIRE_ALL=1 standards/rust/test/run.sh   a missing tool is FAIL (use this in CI)
#
# Nothing here touches the repository: the fixture lives under mktemp and is
# removed on exit. The only global effect is rustup's toolchain cache (the pinned
# toolchain is installed from static.rust-lang.org if missing); the one network
# use besides that is crates.io for the fixture's dependency. Needs: python3 (3.11+), git, and rustup or a matching
# cargo. cargo-nextest, cargo-deny, cargo-mutants and cargo-llvm-cov are each
# optional and reported as SKIP when absent, never silently passed.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STD="$(dirname "$HERE")"
# Everything pinned is read from the config files, never restated here.
tomlget() { python3 -I - "$@" <<'PY'
import sys, tomllib
path, *keys = sys.argv[1:]
node = tomllib.load(open(f"{__import__('os').environ['STD']}/{path}", "rb"))
for k in keys:
    node = node[k]
print(node)
PY
}
export STD
PIN="$(tomlget versions.toml toolchain channel)"
COMPONENTS="$(python3 -I - <<'PY'
import os, tomllib
print(" ".join(f"-c {c}" for c in tomllib.load(open(f"{os.environ['STD']}/versions.toml", "rb"))["toolchain"]["components"]))
PY
)"
# The pin reaches cargo the way CI does it: through the environment, never
# through a rust-toolchain.toml (that file would override rust-ci's input).
export RUSTUP_TOOLCHAIN="$PIN"
PROPTEST="$(tomlget versions.toml dev-dependencies proptest)"
cmd() { tomlget commands.toml commands "$1"; }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export CARGO_TERM_COLOR=never CARGO_INCREMENTAL=0
unset RUSTFLAGS CARGO_SCOPE MUTANTS_SCOPE

pass=0 fail=0 skip=0
ok() { echo "PASS  $1"; pass=$((pass + 1)); }
bad() { echo "FAIL  $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | tail -n 25 | sed 's/^/        /'; fail=$((fail + 1)); }
skipped() {
  if [ "${REQUIRE_ALL:-0}" = 1 ]; then bad "$1 (tool missing, REQUIRE_ALL=1)"; else echo "SKIP  $1: $2"; skip=$((skip + 1)); fi
}
# run NAME CMD...: PASS when CMD exits 0.
run() { local name="$1"; shift; local out; if out="$("$@" 2>&1)"; then ok "$name"; else bad "$name" "$out"; fi; }
# refuse NAME PATTERN CMD...: PASS when CMD exits non-zero AND its output matches
# PATTERN, so a gate that fails for some other reason does not count as biting.
refuse() {
  local name="$1" pattern="$2"; shift 2
  local out
  if out="$("$@" 2>&1)"; then bad "$name (expected failure, got success)" "$out"
  elif grep -Eq -- "$pattern" <<<"$out"; then ok "$name"
  else bad "$name (failed, but not for the expected reason: $pattern)" "$out"; fi
}
have() { cargo "$1" --version >/dev/null 2>&1; }

echo "== static"
if python3 "$HERE/static_checks.py"; then ok "static checks"; else bad "static checks"; fi

echo "== toolchain"
if ! command -v cargo >/dev/null; then echo "FAIL  cargo not found"; exit 1; fi
if command -v rustup >/dev/null; then
  # shellcheck disable=SC2086
  if ! out="$(rustup toolchain install "$PIN" --profile minimal $COMPONENTS 2>&1)"; then
    bad "rustup installs the pinned toolchain" "$out"
  fi
fi

build_fixture() { # build_fixture DIR
  local d="$1"
  mkdir -p "$d/crates/fixture/src" "$d/crates/fixture/tests" "$d/.config" "$d/.cargo"
  {
    printf '[workspace]\nmembers = ["crates/fixture"]\nresolver = "3"\n\n[workspace.package]\nedition = "2024"\nversion = "0.1.0"\npublish = false\n\n'
    cat "$STD/lints.fragment.toml"
  } > "$d/Cargo.toml"
  cat > "$d/crates/fixture/Cargo.toml" <<'PKG'
[package]
name = "fixture"
version.workspace = true
edition.workspace = true
publish.workspace = true

[dependencies]

[dev-dependencies]
proptest = "=@PROPTEST@"

[lints]
workspace = true
PKG
  sed -i "s/@PROPTEST@/$PROPTEST/" "$d/crates/fixture/Cargo.toml"
  cat > "$d/crates/fixture/src/lib.rs" <<'LIB'
//! Fixture crate for the standards test.

/// Clamp `value` into `low..=high`.
///
/// ```
/// assert_eq!(fixture::clamp(50, 0, 10), 10);
/// ```
#[must_use]
pub fn clamp(value: i64, low: i64, high: i64) -> i64 {
    if value < low {
        low
    } else if value > high {
        high
    } else {
        value
    }
}

#[cfg(test)]
mod tests {
    use super::clamp;

    #[test]
    fn clamps_each_side() {
        assert_eq!(clamp(-5, 0, 10), 0);
        assert_eq!(clamp(50, 0, 10), 10);
        assert_eq!(clamp(5, 0, 10), 5);
        // allowed by clippy.toml in test code
        let parsed: i64 = "7".parse().unwrap();
        assert_eq!(clamp(parsed, 0, 10), 7);
    }
}
LIB
  cp "$STD/rustfmt.toml" "$STD/clippy.toml" "$STD/deny.toml" "$d/"
  cp "$STD/nextest.toml" "$d/.config/nextest.toml"
  cp "$STD/mutants.toml" "$d/.cargo/mutants.toml"
  cp "$STD/proptest_example.rs" "$d/crates/fixture/tests/proptest_example.rs"
  printf 'target/\nmutants.out*/\nlcov.info\n' > "$d/.gitignore"
  (cd "$d" && git init -q -b main && git config user.email t@example.invalid && git config user.name fixture && git add -A && git commit -q -m fixture)
}

FX="$WORK/fx"
# A half-built fixture would let checks for an absence pass on nothing. The
# subshell stands alone: under `||` bash would ignore its errexit.
(set -e; build_fixture "$FX")
built=$?
[ "$built" = 0 ] || { echo "FAIL  the fixture could not be built (exit $built)"; exit 1; }
cd "$FX" || exit 1
echo "rustc: $(rustc --version)"
case "$(rustc --version)" in *"$PIN"*) ok "toolchain is pinned $PIN";; *) bad "toolchain is not $PIN: $(rustc --version)";; esac

echo "== rustfmt"
out="$(bash -c "$(cmd fmt)" 2>&1)" && ok "fmt command passes on formatted fixture" || bad "fmt command passes on formatted fixture" "$out"
case "$out" in *[Ww]arning*) bad "rustfmt.toml causes no warnings (nightly-only option?)" "$out";; *) ok "rustfmt.toml causes no warnings";; esac
cp -r "$FX" "$WORK/fx-fmt"; printf 'pub fn   ugly( a:i32 )->i32{a}\n' >> "$WORK/fx-fmt/crates/fixture/src/lib.rs"
refuse "fmt command rejects badly formatted code" "Diff in" bash -c "cd '$WORK/fx-fmt' && $(cmd fmt)"

echo "== clippy (lints.fragment.toml + clippy.toml)"
run "lint command passes on the fixture, test unwrap allowed by clippy.toml" bash -c "$(cmd lint)"
mutate() { # mutate NAME 'rust code appended to lib.rs'
  rm -rf "$WORK/fx-$1"; cp -r "$FX" "$WORK/fx-$1"; printf '%s\n' "$2" >> "$WORK/fx-$1/crates/fixture/src/lib.rs"
}
mutate unwrap 'pub fn bad(x: Option<i64>) -> i64 { x.unwrap() }'
refuse "clippy rejects unwrap in production code" "unwrap_used" bash -c "cd '$WORK/fx-unwrap' && $(cmd lint)"
mutate expect 'pub fn bad(x: Option<i64>) -> i64 { x.expect("x") }'
refuse "clippy rejects expect in production code" "expect_used" bash -c "cd '$WORK/fx-expect' && $(cmd lint)"
mutate panic 'pub fn bad() { panic!("no"); }'
refuse "clippy rejects panic! in production code" "clippy::panic" bash -c "cd '$WORK/fx-panic' && $(cmd lint)"
mutate unsafe 'pub fn bad(p: *const i64) -> i64 { unsafe { *p } }'
refuse "workspace lints deny unsafe code" "unsafe-code" bash -c "cd '$WORK/fx-unsafe' && $(cmd lint)"
mutate todo 'pub fn bad() { todo!() }'
refuse "clippy rejects todo! in production code" "clippy::todo" bash -c "cd '$WORK/fx-todo' && $(cmd lint)"
mutate unimplemented 'pub fn bad() { unimplemented!() }'
refuse "clippy rejects unimplemented! in production code" "clippy::unimplemented" bash -c "cd '$WORK/fx-unimplemented' && $(cmd lint)"
mutate mustuse '#[must_use]
pub fn answer() -> i64 { 42 }
pub fn bad() { answer(); }'
refuse "rustc denies an ignored must_use value" "unused.must.use" bash -c "cd '$WORK/fx-mustuse' && $(cmd lint)"
mutate dbg 'pub fn bad(x: i64) -> i64 { dbg!(x) }'
refuse "clippy rejects dbg!" "dbg_macro" bash -c "cd '$WORK/fx-dbg' && $(cmd lint)"
mutate pedantic 'pub fn bad(x: i64) -> i64 { let y = x as i32; i64::from(y) }'
refuse "clippy::pedantic is on (cast_possible_truncation)" "cast_possible_truncation" bash -c "cd '$WORK/fx-pedantic' && $(cmd lint)"

# The wide scope (every workspace member, every feature) is the default; a repo
# opts out through the environment variable the lint command reads.
rm -rf "$WORK/fx-scope"; cp -r "$FX" "$WORK/fx-scope"
printf '\n[features]\nclash = []\n' >> "$WORK/fx-scope/crates/fixture/Cargo.toml"
printf '#[cfg(feature = "clash")]\ncompile_error!("clashing features");\n' >> "$WORK/fx-scope/crates/fixture/src/lib.rs"
refuse "lint command covers every feature by default (a clashing feature fails)" "clashing features" bash -c "cd '$WORK/fx-scope' && $(cmd lint)"
CARGO_SCOPE="" run "lint command opts out of the wide scope with an empty CARGO_SCOPE" bash -c "cd '$WORK/fx-scope' && $(cmd lint)"

echo "== house lint rules (bad and good samples, every rule)"
# Each rule must fire on its bad sample and stay quiet on its good one; the
# harness installs the pinned ast-grep itself when uv is present.
lint_out="$(python3 -I "$HERE/lint_rules.py" 2>&1)"; lint_code=$?
printf '%s\n' "$lint_out" | tail -n 4 | sed 's/^/        /'
if [ "$lint_code" = 0 ]; then
  case "$lint_out" in *"skipped="*) skipped "some lint rule tests" "a tool is missing (see the skip reasons above)";; *) ok "lint rules fire on bad samples and stay silent on good ones";; esac
else bad "lint rules fire on bad samples and stay silent on good ones" "$lint_out"; fi

# A root package with a member: only here does the command's scope matter, since
# a virtual workspace covers its members anyway. The root has a feature, so
# members, features and targets are each proven on their own.
build_rooted() { # build_rooted NAME
  local d="$WORK/$1" rc
  # As above: errexit in a standalone subshell, so no failed step is passed over.
  (
    set -e
    rm -rf "$d"; cp -r "$FX" "$d"; rm -rf "$d/target"; mkdir -p "$d/src"
    printf '\n[package]\nname = "rooted"\nversion.workspace = true\nedition.workspace = true\npublish.workspace = true\n\n[features]\nextra = []\n\n[lints]\nworkspace = true\n' >> "$d/Cargo.toml"
    printf '//! Root package.\n\n/// Whether `value` is large.\npub fn large(value: i64) -> bool {\n    value > 3\n}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn large_from_four() {\n        assert!(super::large(4));\n        assert!(!super::large(3));\n    }\n}\n' > "$d/src/lib.rs"
    cd "$d"
    git checkout -q main
    git add Cargo.toml src
    git commit -qm rooted
  )
  rc=$?
  [ "$rc" = 0 ] || { echo "FAIL  fixture $1 could not be built (exit $rc)"; exit 1; }
}
build_rooted rooted
# scoped NAME FILE TEXT COMMAND PATTERN: TEXT appended to FILE must fail COMMAND.
scoped() {
  local name="$1" file="$2" text="$3" command="$4" pattern="$5"
  rm -rf "$WORK/fx-scoped"; cp -r "$WORK/rooted" "$WORK/fx-scoped"
  mkdir -p "$(dirname "$WORK/fx-scoped/$file")"
  printf '%s\n' "$text" >> "$WORK/fx-scoped/$file"
  # One build directory for every scoped case, so dependencies compile once.
  refuse "$name" "$pattern" bash -c "cd '$WORK/fx-scoped' && export CARGO_TARGET_DIR='$WORK/scoped-target' && $(cmd "$command")"
}
MEMBER=crates/fixture/src/lib.rs
GATE='#[cfg(feature = "extra")]'
UNWRAP='pub fn bad(x: Option<i64>) -> i64 { x.unwrap() }'
echo "== scope: members, features, targets"
scoped "lint reaches a member of a root package" "$MEMBER" "$UNWRAP" lint "crates/fixture/src/lib.rs"
scoped "lint reaches feature-gated code" src/lib.rs "$GATE
$UNWRAP" lint "unwrap_used"
scoped "lint reaches targets beyond lib and tests" crates/fixture/examples/demo.rs 'fn main() { let x: Option<u8> = None; x.unwrap(); }' lint "examples/demo.rs"

echo "== nextest + proptest"
if have nextest; then
  run "nextest passes with the ci profile (unit + proptest example)" bash -c "$(cmd test)"
  [ -s target/nextest/ci/junit.xml ] && ok "nextest ci profile writes junit.xml" || bad "nextest ci profile writes junit.xml"
  out="$(bash -c "$(cmd test-doc)" 2>&1)" && grep -Eq 'test result: ok\. [1-9]' <<<"$out" && ok "doctests run and pass (nextest does not run them)" || bad "doctests run and pass (nextest does not run them)" "$out"
  mutate testfail '#[cfg(test)]
mod broken {
    #[test]
    fn broken_unit() {
        assert_eq!(super::clamp(1, 0, 2), 2);
    }
}'
  refuse "test command fails on a failing test" "broken_unit" bash -c "cd '$WORK/fx-testfail' && $(cmd test)"
  mutate docfail '/// ```
/// assert_eq!(1, 2);
/// ```
pub fn documented() {}'
  refuse "test-doc command fails on a failing doctest" "doctest|documented" bash -c "cd '$WORK/fx-docfail' && $(cmd test-doc)"
  member_test='#[cfg(test)]
mod broken { #[test] fn broken_member() { assert_eq!(1, 2); } }'
  gated_test="#[cfg(all(test, feature = \"extra\"))]
mod gated { #[test] fn broken_gated() { assert_eq!(1, 2); } }"
  member_doc='/// ```
/// assert_eq!(1, 2);
/// ```
pub fn member_doc() {}'
  scoped "test command reaches a member of a root package" "$MEMBER" "$member_test" test "broken_member"
  scoped "test command reaches feature-gated tests" src/lib.rs "$gated_test" test "broken_gated"
  scoped "test-doc reaches a member of a root package" "$MEMBER" "$member_doc" test-doc "member_doc"
  scoped "test-doc reaches feature-gated doctests" src/lib.rs "$GATE
${member_doc/member_doc/gated_doc}" test-doc "gated_doc"
  scoped "test command does not retry a flaky test" "$MEMBER" '#[cfg(test)]
mod flaky {
    #[test]
    fn fails_once() {
        let marker = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("flaky.marker");
        if !marker.exists() {
            std::fs::write(&marker, "").expect("marker");
            panic!("first run only");
        }
    }
}' test "fails_once"
  rm -rf "$WORK/fx-two"; cp -r "$FX" "$WORK/fx-two"
  printf '#[cfg(test)]\nmod two {\n    #[test] fn first_failure() { assert_eq!(1, 2); }\n    #[test] fn second_failure() { assert_eq!(1, 2); }\n}\n' >> "$WORK/fx-two/$MEMBER"
  out="$(cd "$WORK/fx-two" && NEXTEST_TEST_THREADS=1 bash -c "$(cmd test)" 2>&1)"
  if grep -q 'FAIL.*first_failure' <<<"$out" && grep -q 'FAIL.*second_failure' <<<"$out"; then ok "test command reports every failure, not only the first"; else bad "test command reports every failure, not only the first" "$out"; fi
  if have llvm-cov; then
    scoped "coverage reaches a member of a root package" "$MEMBER" "$member_test" coverage "broken_member"
    scoped "coverage reaches feature-gated tests" src/lib.rs "$gated_test" coverage "broken_gated"
  else
    skipped "coverage scope" "cargo-llvm-cov is not installed"
  fi
  out="$(cargo nextest list --workspace --all-features 2>&1)"
  if grep -q 'prop_clamp_is_idempotent' <<<"$out"; then ok "proptest example is picked up by nextest"; else bad "proptest example is picked up by nextest"; fi
else
  skipped "nextest + proptest" "cargo-nextest is not installed"
fi

echo "== cargo-deny (licenses bans sources, no advisories)"
if have deny; then
  run "deps command passes on a private crate with no license field" bash -c "$(cmd deps)"
  rm -rf "$WORK/fx-mpl"; cp -r "$FX" "$WORK/fx-mpl"
  printf '\n[dependencies.fixture-mpl]\npath = "../fixture-mpl"\n' >> "$WORK/fx-mpl/crates/fixture/Cargo.toml"
  mkdir -p "$WORK/fx-mpl/crates/fixture-mpl/src"
  printf '[package]\nname = "fixture-mpl"\nversion = "0.1.0"\nedition = "2024"\nlicense = "MPL-2.0"\n' > "$WORK/fx-mpl/crates/fixture-mpl/Cargo.toml"
  : > "$WORK/fx-mpl/crates/fixture-mpl/src/lib.rs"
  sed -i 's#members = \["crates/fixture"\]#members = ["crates/fixture", "crates/fixture-mpl"]#' "$WORK/fx-mpl/Cargo.toml"
  refuse "deny.toml refuses a copyleft licence (permissive only)" "MPL-2.0" bash -c "cd '$WORK/fx-mpl' && $(cmd deps)"
  rm -rf "$WORK/fx-wild"; cp -r "$FX" "$WORK/fx-wild"
  sed -i 's/proptest = "=[0-9.]*"/proptest = "*"/' "$WORK/fx-wild/crates/fixture/Cargo.toml"
  refuse "deny.toml refuses a wildcard dependency" "wildcard" bash -c "cd '$WORK/fx-wild' && $(cmd deps)"
  # A git dependency from a source the policy does not name (a local repository).
  dep="$WORK/git-dep"; mkdir -p "$dep/src"
  printf '[package]\nname = "git-dep"\nversion = "0.1.0"\nedition = "2024"\nlicense = "MIT"\n' > "$dep/Cargo.toml"
  : > "$dep/src/lib.rs"
  (cd "$dep" && git init -q && git config user.email t@example.invalid && git config user.name fixture && git add -A && git commit -q -m dep)
  rm -rf "$WORK/fx-git"; cp -r "$FX" "$WORK/fx-git"
  printf '\n[dependencies.git-dep]\ngit = "file://%s"\n' "$dep" >> "$WORK/fx-git/crates/fixture/Cargo.toml"
  refuse "deny.toml refuses an unknown git source" "source-not-allowed" bash -c "cd '$WORK/fx-git' && $(cmd deps)"
else
  skipped "cargo-deny" "cargo-deny is not installed"
fi

echo "== cargo-llvm-cov"
if have llvm-cov; then
  run "coverage command writes lcov.info" bash -c "$(cmd coverage)"
  [ -s lcov.info ] && ok "lcov.info is non-empty" || bad "lcov.info is non-empty"
else
  skipped "cargo-llvm-cov" "cargo-llvm-cov is not installed"
fi

echo "== cargo-mutants"
if have mutants && have nextest; then
  out="$(cargo mutants --list 2>&1)" && ok "cargo mutants --list reads .cargo/mutants.toml" || bad "cargo mutants --list reads .cargo/mutants.toml" "$out"
  case "$out" in *clamp*) ok "cargo mutants --list finds mutants in clamp";; *) bad "cargo mutants --list finds mutants in clamp" "$out";; esac
  t="$(cargo mutants --list 2>/dev/null | sort)"
  a="$(cargo mutants --list --shard 0/2 2>/dev/null)"; b="$(cargo mutants --list --shard 1/2 2>/dev/null)"
  [ -n "$a" ] && [ -n "$b" ] && [ "$(printf '%s\n%s\n' "$a" "$b" | sort)" = "$t" ] && ok "shards 0 and 1 of 2 partition the mutant list" || bad "shards 0 and 1 of 2 partition the mutant list" "$a
--
$b
--
$t"
  out="$(SHARD=0/2 bash -c "$(cmd mutation-shard)" 2>&1)"; code=$?
  if { [ "$code" = 0 ] || [ "$code" = 2 ]; } && grep -Eq 'Found [1-9][0-9]* mutants?' <<<"$out"; then ok "mutation-shard command tests its shard"; else bad "mutation-shard command tests its shard (exit $code)" "$out"; fi
  refuse "mutation-shard refuses to run without SHARD" "set SHARD" bash -c "unset SHARD; $(cmd mutation-shard)"
  # A real diff run: change clamp, commit on a branch, mutate only the diff.
  git checkout -q -b change && sed -i 's/value < low/value <= low/' crates/fixture/src/lib.rs && git commit -qam change
  out="$(BASE_REF=main bash -c "$(cmd mutation-diff)" 2>&1)"; code=$?
  # Exit 0 is every mutant caught, 2 is survivors; a run that found no mutant proves nothing.
  if { [ "$code" = 0 ] || [ "$code" = 2 ]; } && grep -Eq 'Found [1-9][0-9]* mutants?' <<<"$out"; then ok "mutation-diff mutates the committed diff"; else bad "mutation-diff mutates the committed diff (exit $code)" "$out"; fi
  # An absence proves something only after the command itself has run.
  if { [ "$code" = 0 ] || [ "$code" = 2 ]; } && [ ! -e mutants.diff ]; then ok "mutation-diff leaves no mutants.diff in the repository"; else bad "mutation-diff leaves no mutants.diff in the repository (exit $code)"; fi
  # Uncommitted work must be mutated too, not read as an empty diff.
  rm -rf "$WORK/fx-dirty"
  cp -r "$FX" "$WORK/fx-dirty" && (cd "$WORK/fx-dirty" && git checkout -q main && sed -i 's/value > high/value >= high/' crates/fixture/src/lib.rs && ! git diff --quiet) || { echo "FAIL  the uncommitted-change fixture could not be prepared"; exit 1; }
  out="$(cd "$WORK/fx-dirty" && BASE_REF=main bash -c "$(cmd mutation-diff)" 2>&1)"; code=$?
  if [ "$code" = 0 ] || [ "$code" = 2 ]; then
    if grep -Eq 'Found [1-9][0-9]* mutants?' <<<"$out"; then ok "mutation-diff mutates uncommitted changes"; else bad "mutation-diff mutates uncommitted changes (no mutants found: dirty tree read as empty diff)" "$out"; fi
  else bad "mutation-diff mutates uncommitted changes (exit $code)" "$out"; fi
  if { [ "$code" = 0 ] || [ "$code" = 2 ]; } && [ ! -e "$WORK/fx-dirty/mutants.diff" ]; then ok "mutation-diff leaves no mutants.diff after a dirty-tree run"; else bad "mutation-diff leaves no mutants.diff after a dirty-tree run (exit $code)"; fi
  failed_before=$fail
  refuse "mutation-diff refuses a BASE_REF that looks like an option" "Needed a single revision" bash -c "cd '$WORK/fx-dirty' && BASE_REF=--output=injected; $(cmd mutation-diff)"
  if [ "$fail" = "$failed_before" ] && found="$(find "$WORK/fx-dirty" -name 'injected*')" && [ -z "$found" ]; then ok "a BASE_REF option is not passed to git"; else bad "a BASE_REF option is not passed to git"; fi

  # Each case below once printed that there was nothing to mutate and exited 0.
  # mutates NAME DIR: mutation-diff run in DIR must find mutants and not warn.
  mutates() {
    local name="$1" dir="$2" out code
    out="$(cd "$dir" && BASE_REF=main bash -c "$(cmd mutation-diff)" 2>&1)"; code=$?
    if { [ "$code" = 0 ] || [ "$code" = 2 ]; } && grep -Eq 'Found [1-9][0-9]* mutants?' <<<"$out" && ! grep -q 'tested NOTHING' <<<"$out"; then ok "$name"; else bad "$name (exit $code)" "$out"; fi
  }
  rm -rf "$WORK/sub"; mkdir -p "$WORK/sub"; cp -r "$FX" "$WORK/sub/rust"
  (cd "$WORK/sub/rust" && rm -rf .git target mutants.out* && git -C .. init -q -b main && git -C .. config user.email t@example.invalid && git -C .. config user.name fixture && git checkout -q . 2>/dev/null; git add -A && git commit -qm sub && sed -i 's/value > high/value >= high/' "$MEMBER")
  mutates "mutation-diff works for a workspace below the git root" "$WORK/sub/rust"
  build_rooted fx-member; sed -i 's/value > high/value >= high/' "$WORK/fx-member/$MEMBER"
  mutates "mutation-diff mutates a changed member of a root package" "$WORK/fx-member"
  build_rooted fx-inner; sed -i 's/value > high/value >= high/' "$WORK/fx-inner/$MEMBER"
  mutates "mutation-diff run from a subdirectory sees the whole workspace" "$WORK/fx-inner/src"
  # A package exclusion for the other commands is a file pattern to the mutation
  # tool: the mutation commands must not read it.
  CARGO_SCOPE="--workspace --exclude fixture" mutates "mutation-diff ignores the other commands' scope" "$WORK/fx-inner"
  out="$(cd "$WORK/fx-inner" && MUTANTS_SCOPE="--package rooted" BASE_REF=main bash -c "$(cmd mutation-diff)" 2>&1)"; code=$?
  if [ "$code" = 0 ] && grep -q 'tested NOTHING' <<<"$out"; then ok "mutation-diff takes its scope from MUTANTS_SCOPE"; else bad "mutation-diff takes its scope from MUTANTS_SCOPE (exit $code)" "$out"; fi
  # A .gitattributes filter or a "binary" mark must not hide an edit.
  build_rooted fx-textconv; (cd "$WORK/fx-textconv" && echo "$MEMBER diff=rustview" > .git/info/attributes && git config diff.rustview.textconv 'head -n 1' && sed -i 's/value > high/value >= high/' "$MEMBER")
  mutates "mutation-diff applies no textconv filter" "$WORK/fx-textconv"
  build_rooted fx-nodiff; (cd "$WORK/fx-nodiff" && echo "$MEMBER -diff" > .git/info/attributes && sed -i 's/value > high/value >= high/' "$MEMBER")
  mutates "mutation-diff reads a source file marked as binary" "$WORK/fx-nodiff"
  build_rooted fx-binary; (cd "$WORK/fx-binary" && printf '\000\377\376' > blob.bin && git add blob.bin && sed -i 's/value > high/value >= high/' "$MEMBER")
  mutates "mutation-diff works beside a changed binary file" "$WORK/fx-binary"
  # A new module that was never staged, beside a tracked edit that yields mutants
  # of its own: the run must cover both, and must leave the real index alone.
  build_rooted fx-new
  (cd "$WORK/fx-new" && printf '//! A module.\n\n/// Whether `value` is odd.\n#[must_use]\npub fn odd(value: i64) -> bool {\n    value %% 2 == 1\n}\n' > crates/fixture/src/odd.rs && printf '\npub mod odd;\n' >> "$MEMBER" && sed -i 's/value > high/value >= high/' "$MEMBER") || { echo "FAIL  the new-module fixture could not be prepared"; exit 1; }
  out="$(cd "$WORK/fx-new" && BASE_REF=main bash -c "$(cmd mutation-diff)" 2>&1)"; code=$?
  if { [ "$code" = 0 ] || [ "$code" = 2 ]; } && grep -q 'src/odd.rs' "$WORK/fx-new/mutants.out/missed.txt" 2>/dev/null; then ok "mutation-diff mutates a new file that was never staged"; else bad "mutation-diff mutates a new file that was never staged (exit $code)" "$out"; fi
  if [ "$(git -C "$WORK/fx-new" status --porcelain -- crates/fixture/src/odd.rs)" = "?? crates/fixture/src/odd.rs" ]; then ok "mutation-diff leaves the index as it found it"; else bad "mutation-diff leaves the index as it found it"; fi
  # A module may be named build.rs; only a package's own build script is not code.
  build_rooted fx-module
  (cd "$WORK/fx-module" && printf '//! A module.\n\n/// Whether `value` is small.\n#[must_use]\npub fn small(value: i64) -> bool {\n    value < 3\n}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn small_below_three() {\n        assert!(super::small(2));\n        assert!(!super::small(3));\n    }\n}\n' > crates/fixture/src/build.rs && printf '\npub mod build;\n' >> "$MEMBER" && printf 'fn main() {\n    let _ = 1 + 1;\n}\n' > crates/fixture/build.rs && git add crates && git commit -qm module && sed -i 's/value < 3/value <= 2/' crates/fixture/src/build.rs) || { echo "FAIL  the build.rs module fixture could not be prepared"; exit 1; }
  mutates "mutation-diff mutates a module named build.rs" "$WORK/fx-module"
  out="$(cd "$WORK/fx-module" && cargo mutants --workspace --list 2>&1)"
  if grep -q '^crates/fixture/src/build.rs:' <<<"$out" && ! grep -q '^crates/fixture/build.rs:' <<<"$out"; then ok "a package build script is not mutated, without a glob for it"; else bad "a package build script is not mutated, without a glob for it" "$out"; fi
  # skip_calls would drop a method by its bare name, with its arguments.
  build_rooted fx-info
  printf 'pub struct Ledger;\nimpl Ledger {\n    pub fn info(&self, _total: i64) {}\n}\npub fn charge(ledger: &Ledger, price: i64, quantity: i64) {\n    ledger.info(price * quantity);\n}\n' >> "$WORK/fx-info/$MEMBER"
  out="$(cd "$WORK/fx-info" && cargo mutants --workspace --list 2>&1)"
  if grep -q 'replace \* with .* in charge' <<<"$out"; then ok "mutation reaches the arguments of a method named info"; else bad "mutation reaches the arguments of a method named info" "$out"; fi
  build_rooted fx-shard; rm -rf "$WORK/fx-shard/mutants.out"*
  out="$(cd "$WORK/fx-shard" && SHARD=0/1 bash -c "$(cmd mutation-shard)" 2>&1)"
  if grep -q '^crates/fixture/src/lib.rs' "$WORK/fx-shard/mutants.out/caught.txt" 2>/dev/null; then ok "mutation-shard mutates members of a root package"; else bad "mutation-shard mutates members of a root package" "$out"; fi
  build_rooted fx-prefix; (cd "$WORK/fx-prefix" && git config diff.mnemonicPrefix true && sed -i 's/value > 3/value >= 4/' src/lib.rs)
  mutates "mutation-diff ignores a git config that renames the diff prefixes" "$WORK/fx-prefix"
  build_rooted fx-none; printf '// a comment only\n' >> "$WORK/fx-none/$MEMBER"
  out="$(cd "$WORK/fx-none" && BASE_REF=main bash -c "$(cmd mutation-diff)" 2>&1)"; code=$?
  if [ "$code" = 0 ] && grep -q 'tested NOTHING' <<<"$out" && grep -q "^$MEMBER" <<<"$out"; then ok "mutation-diff warns when changed production code has no mutant"; else bad "mutation-diff warns when changed production code has no mutant (exit $code)" "$out"; fi
  build_rooted fx-tests; printf '// a comment only\n' >> "$WORK/fx-tests/crates/fixture/tests/proptest_example.rs"
  out="$(cd "$WORK/fx-tests" && BASE_REF=main bash -c "$(cmd mutation-diff)" 2>&1)"; code=$?
  if ! git -C "$WORK/fx-tests" diff --quiet && [ "$code" = 0 ] && ! grep -q 'tested NOTHING' <<<"$out"; then ok "mutation-diff does not warn for a change to tests only"; else bad "mutation-diff does not warn for a change to tests only (exit $code)" "$out"; fi
else
  skipped "cargo-mutants" "cargo-mutants or cargo-nextest is not installed"
fi

echo "== Config is stated once"
# plant NAME PATTERN FILE TEXT: a copy of this directory with TEXT appended to
# FILE (created if absent) must make the static checks fail with PATTERN.
plant() {
  local name="$1" pattern="$2" file="$3" text="$4"
  rm -rf "$WORK/std-copy" "$WORK/lint"; cp -r "$STD" "$WORK/std-copy"; cp -r "$STD/../lint" "$WORK/lint"
  printf '%b' "$text" >> "$WORK/std-copy/$file"
  refuse "$name" "$pattern" python3 -I "$WORK/std-copy/test/static_checks.py"
}
plant "static check fails when Markdown repeats a pinned version" "FAIL  static: README.md repeats no pinned version" README.md "\nPinned at $PIN.\n"
plant "static check fails when a Rust file repeats a pinned version" "FAIL  static: proptest_example.rs repeats no pinned version" proptest_example.rs "\n// proptest $PROPTEST\n"
plant "static check fails when a TOML comment repeats a pinned version" "FAIL  static: mutants.toml repeats no pinned version" mutants.toml "\n# toolchain $PIN\n"
plant "static check fails when a TOML comment repeats a threshold" "FAIL  static: mutants.toml repeats no configured threshold" mutants.toml "\n# minimum_test_timeout = 60.0\n"
plant "static check fails when Markdown repeats a command" "FAIL  static: commands.md repeats no command string" commands.md "\nRun \`$(cmd lint)\`.\n"
plant "static check fails when a command is wrapped across lines" "FAIL  static: README.md repeats no command string" README.md "\nRun $(cmd deps | sed 's/ /\n   /3').\n"
plant "static check fails when a command is wrapped inside a comment" "FAIL  static: deny.toml repeats no command string" deny.toml "\n# $(cmd deps | sed 's/ /\n# /3')\n"
plant "static check fails on a partial cargo command in Markdown" "FAIL  static: README.md names no cargo subcommand" README.md "\nRun cargo fmt --check first.\n"
plant "static check fails on a cargo command in a TOML comment" "FAIL  static: nextest.toml names no cargo subcommand" nextest.toml "\n# cargo nextest run\n"
plant "static check fails on a tool flag in Markdown" "FAIL  static: README.md names no tool flag" README.md "\nUse --in-diff locally.\n"
plant "static check fails on -D warnings in Markdown" "FAIL  static: commands.md names no tool flag" commands.md "\nPass -D warnings.\n"
plant "static check fails when Markdown names a lint" "FAIL  static: README.md names no lint or rule" README.md "\nWe deny unwrap_used everywhere.\n"
plant "static check fails when Markdown names an ast-grep rule" "FAIL  static: commands.md names no lint or rule" commands.md "\nThe comment-ticket-id rule applies.\n"
plant "static check fails when a TOML comment names a clippy.toml key" "FAIL  static: deny.toml names no lint or rule" deny.toml "\n# see too-many-arguments-threshold\n"
plant "static check fails when Markdown repeats a configured threshold" "FAIL  static: README.md repeats no configured threshold" README.md "\nThe cognitive complexity threshold is 10.\n"
plant "static check fails when Markdown names the ast-grep filter flag" "FAIL  static: README.md names no tool flag" README.md "\nPass --filter to pick one rule.\n"
plant "static check fails when a rust-toolchain.toml is shipped" "FAIL  static: ships no rust-toolchain.toml" rust-toolchain.toml "[toolchain]\nchannel = \"stable\"\n"
# Spelled in two halves so this script holds no ticket id itself.
plant "static check fails on a ticket id" "FAIL  static: README.md has no ticket IDs" README.md "\nSee ABC""-123.\n"
plant "static check fails on a ticket id that shares a standard's prefix" "FAIL  static: deny.toml has no ticket IDs" deny.toml "\n# SHA""-9999\n"
rm -rf "$WORK/std-copy"; cp -r "$STD" "$WORK/std-copy"
sed -i 's/ -D warnings//' "$WORK/std-copy/commands.toml"
refuse "static check fails when the lint command stops denying warnings" "FAIL  static: commands.toml lint denies warnings" python3 -I "$WORK/std-copy/test/static_checks.py"
rm -rf "$WORK/std-copy"; cp -r "$STD" "$WORK/std-copy"
sed -i '/^\[licenses\.private\]/,+1d' "$WORK/std-copy/deny.toml"
refuse "static check fails when deny.toml stops ignoring private crates" "FAIL  static: deny.toml ignores private crates" python3 -I "$WORK/std-copy/test/static_checks.py"

echo
echo "passed=$pass failed=$fail skipped=$skip"
[ "$fail" = 0 ]
