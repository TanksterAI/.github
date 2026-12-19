#!/usr/bin/env bash
# Proves standards/rust on a small fixture crate built in a temp dir.
#
#   standards/rust/test/run.sh              run everything; a missing tool is SKIP
#   REQUIRE_ALL=1 standards/rust/test/run.sh   a missing tool is FAIL (use this in CI)
#
# Nothing here touches the repository: the fixture lives under mktemp and is
# removed on exit. Needs: python3 (3.11+), git, and rustup or a matching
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
PIN="$(tomlget rust-toolchain.toml toolchain channel)"
PROPTEST="$(tomlget versions.toml dev-dependencies proptest)"
cmd() { tomlget commands.toml commands "$1"; }
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export CARGO_TERM_COLOR=never CARGO_INCREMENTAL=0
unset RUSTFLAGS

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
  elif printf '%s\n' "$out" | grep -Eq -- "$pattern"; then ok "$name"
  else bad "$name (failed, but not for the expected reason: $pattern)" "$out"; fi
}
have() { cargo "$1" --version >/dev/null 2>&1; }

echo "== static"
if python3 "$HERE/static_checks.py"; then ok "static checks"; else bad "static checks"; fi

echo "== toolchain"
if ! command -v cargo >/dev/null; then echo "FAIL  cargo not found"; exit 1; fi
if command -v rustup >/dev/null; then
  rustup toolchain install "$PIN" --profile minimal -c rustfmt -c clippy -c llvm-tools-preview >/dev/null 2>&1
fi

build_fixture() { # build_fixture DIR
  local d="$1"
  mkdir -p "$d/crates/fixture/src" "$d/crates/fixture/tests" "$d/.config" "$d/.cargo"
  cp "$STD/rust-toolchain.toml" "$d/"
  {
    printf '[workspace]\nmembers = ["crates/fixture"]\nresolver = "3"\n\n[workspace.package]\nedition = "2024"\nversion = "0.1.0"\nlicense = "MIT"\npublish = false\n\n'
    cat "$STD/lints.fragment.toml"
  } > "$d/Cargo.toml"
  cat > "$d/crates/fixture/Cargo.toml" <<'PKG'
[package]
name = "fixture"
version.workspace = true
edition.workspace = true
license.workspace = true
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
  mkdir -p "$d/.cargo" && cp "$STD/mutants.toml" "$d/.cargo/mutants.toml"
  cp "$STD/proptest_example.rs" "$d/crates/fixture/tests/proptest_example.rs"
  (cd "$d" && git init -q -b main && git config user.email t@example.invalid && git config user.name fixture && git add -A && git commit -q -m fixture)
}

FX="$WORK/fx"
build_fixture "$FX"
cd "$FX" || exit 1
echo "rustc: $(rustc --version)"
case "$(rustc --version)" in *"$PIN"*) ok "toolchain is pinned $PIN";; *) bad "toolchain is not $PIN: $(rustc --version)";; esac

echo "== rustfmt"
out="$(bash -c "$(cmd fmt)" 2>&1)" && ok "fmt command passes on formatted fixture" || bad "fmt command passes on formatted fixture" "$out"
case "$out" in *[Ww]arning*) bad "rustfmt.toml causes no warnings (nightly-only option?)" "$out";; *) ok "rustfmt.toml causes no warnings";; esac
cp -r "$FX" "$WORK/fx-fmt"; printf 'pub fn   ugly( a:i32 )->i32{a}\n' >> "$WORK/fx-fmt/crates/fixture/src/lib.rs"
refuse "fmt command rejects badly formatted code" "Diff in|ugly" bash -c "cd '$WORK/fx-fmt' && $(cmd fmt)"

echo "== clippy (lints.fragment.toml + clippy.toml)"
run "lint command passes on the fixture, test unwrap allowed by clippy.toml" bash -c "$(cmd lint)"
mutate() { # mutate NAME 'rust code appended to lib.rs'
  rm -rf "$WORK/fx-$1"; cp -r "$FX" "$WORK/fx-$1"; printf '%s\n' "$2" >> "$WORK/fx-$1/crates/fixture/src/lib.rs"
}
mutate unwrap 'pub fn bad(x: Option<i64>) -> i64 { x.unwrap() }'
refuse "clippy rejects unwrap in production code" "unwrap_used" bash -c "cd '$WORK/fx-unwrap' && cargo clippy --workspace --all-targets -- -D warnings"
mutate expect 'pub fn bad(x: Option<i64>) -> i64 { x.expect("x") }'
refuse "clippy rejects expect in production code" "expect_used" bash -c "cd '$WORK/fx-expect' && cargo clippy --workspace --all-targets -- -D warnings"
mutate panic 'pub fn bad() { panic!("no"); }'
refuse "clippy rejects panic! in production code" "clippy::panic" bash -c "cd '$WORK/fx-panic' && cargo clippy --workspace --all-targets -- -D warnings"
mutate unsafe 'pub fn bad(p: *const i64) -> i64 { unsafe { *p } }'
refuse "workspace lints forbid unsafe_code" "unsafe-code" bash -c "cd '$WORK/fx-unsafe' && cargo clippy --workspace --all-targets -- -D warnings"
mutate dbg 'pub fn bad(x: i64) -> i64 { dbg!(x) }'
refuse "clippy rejects dbg!" "dbg_macro" bash -c "cd '$WORK/fx-dbg' && cargo clippy --workspace --all-targets -- -D warnings"
mutate pedantic 'pub fn bad(x: i64) -> i64 { let y = x as i32; i64::from(y) }'
refuse "clippy::pedantic is on (cast_possible_truncation)" "cast_possible_truncation" bash -c "cd '$WORK/fx-pedantic' && cargo clippy --workspace --all-targets -- -D warnings"

echo "== nextest + proptest"
if have nextest; then
  run "nextest passes with the ci profile (unit + proptest example)" bash -c "$(cmd test)"
  [ -s target/nextest/ci/junit.xml ] && ok "nextest ci profile writes junit.xml" || bad "nextest ci profile writes junit.xml"
  run "doctests pass (nextest does not run them)" bash -c "$(cmd test-doc)"
  if cargo nextest list --workspace --all-features 2>&1 | grep -q 'prop_clamp_is_idempotent'; then ok "proptest example is picked up by nextest"; else bad "proptest example is picked up by nextest"; fi
else
  skipped "nextest + proptest" "cargo-nextest is not installed"
fi

echo "== cargo-deny (licenses bans sources, no advisories)"
if have deny; then
  run "deps command passes (licenses bans sources)" bash -c "$(cmd deps)"
  rm -rf "$WORK/fx-wild"; cp -r "$FX" "$WORK/fx-wild"
  sed -i 's/proptest = "=[0-9.]*"/proptest = "*"/' "$WORK/fx-wild/crates/fixture/Cargo.toml"
  refuse "deny.toml refuses a wildcard dependency" "wildcard" bash -c "cd '$WORK/fx-wild' && cargo deny check bans"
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
  a="$(cargo mutants --list --shard 0/2 2>&1 | wc -l)"; b="$(cargo mutants --list --shard 1/2 2>&1 | wc -l)"; t="$(cargo mutants --list 2>&1 | wc -l)"
  [ "$((a + b))" = "$t" ] && [ "$a" -gt 0 ] && ok "--shard 0/2 and 1/2 partition the mutant list" || bad "--shard 0/2 and 1/2 partition the mutant list ($a+$b vs $t)"
  # A real diff run: change clamp, commit on a branch, mutate only the diff.
  git checkout -q -b change && sed -i 's/value < low/value <= low/' crates/fixture/src/lib.rs && git commit -qam change
  out="$(BASE_REF=main bash -c "$(cmd mutation-diff)" 2>&1)"; code=$?
  if [ "$code" = 0 ]; then ok "cargo mutants --in-diff runs on the diff and every mutant is caught"
  elif [ "$code" = 2 ]; then ok "cargo mutants --in-diff runs on the diff (exit 2: survivors reported, config works)"; echo "$out" | tail -n 5 | sed 's/^/        /'
  else bad "cargo mutants --in-diff runs on the diff (exit $code)" "$out"; fi
else
  skipped "cargo-mutants" "cargo-mutants or cargo-nextest is not installed"
fi

echo "== Markdown holds no config"
rm -rf "$WORK/std-copy"; cp -r "$STD" "$WORK/std-copy"
printf '\nPinned at %s.\n' "$PIN" >> "$WORK/std-copy/README.md"
refuse "static check fails when Markdown repeats a pinned version" "FAIL" python3 "$WORK/std-copy/test/static_checks.py"
rm -rf "$WORK/std-copy"; cp -r "$STD" "$WORK/std-copy"
printf '\nRun `%s`.\n' "$(cmd lint)" >> "$WORK/std-copy/commands.md"
refuse "static check fails when Markdown repeats a command" "FAIL" python3 "$WORK/std-copy/test/static_checks.py"

echo
echo "passed=$pass failed=$fail skipped=$skip"
[ "$fail" = 0 ]
