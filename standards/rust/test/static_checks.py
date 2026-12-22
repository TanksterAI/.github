#!/usr/bin/env python3
"""Static checks for standards/rust: no cargo needed, only python3 (3.11+).

Proves every TOML file parses, the policy shapes hold (no advisories in
deny.toml, no `jobs` key in mutants.toml, the lint table has the panic lints),
and that no file repeats a value a config file already holds (versions, commands,
flags, thresholds), however it is wrapped or commented.
"""

import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
failures = []


def check(name, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'}  static: {name}" + (f" ({detail})" if detail and not ok else ""))
    if not ok:
        failures.append(name)


def load(name):
    return tomllib.loads((ROOT / name).read_text())


VERSIONS = load("versions.toml")
TOOLCHAIN = VERSIONS["toolchain"]
COMMANDS = load("commands.toml")["commands"]


for name in ["rustfmt.toml", "clippy.toml", "lints.fragment.toml", "deny.toml", "mutants.toml", "nextest.toml", "versions.toml", "commands.toml"]:
    try:
        load(name)
        check(f"{name} parses as TOML", True)
    except Exception as exc:  # noqa: BLE001 - report any parse failure
        check(f"{name} parses as TOML", False, str(exc))

deny = load("deny.toml")
check("deny.toml has no [advisories] table (osv-scanner covers advisories)", "advisories" not in deny)
check("deny.toml denies unknown registries and git sources", deny["sources"]["unknown-registry"] == "deny" and deny["sources"]["unknown-git"] == "deny")
check("deny.toml denies wildcard version requirements", deny["bans"]["wildcards"] == "deny")
check("deny.toml has a licence allow-list", len(deny["licenses"]["allow"]) > 0)
check("deny.toml checks every feature's dependencies", deny.get("graph", {}).get("all-features") is True)
check("deny.toml needs a confident licence match", deny["licenses"].get("confidence-threshold", 0) >= 0.9)
check("deny.toml ignores private crates (publish = false crates carry no licence field)", deny["licenses"].get("private", {}).get("ignore") is True)
check("deny.toml allows no copyleft licence (permissive only)", not [x for x in deny["licenses"]["allow"] if re.match(r"(A?L?GPL|MPL|EPL|CDDL|OSL|EUPL)", x)])
check("ships no rust-toolchain.toml (it would override rust-ci's toolchain input)", not (ROOT / "rust-toolchain.toml").exists())

mutants = load("mutants.toml")
check("mutants.toml has no `jobs` key (jobs is CLI-only: -j)", "jobs" not in mutants)
check("mutants.toml uses nextest", mutants.get("test_tool") == "nextest")
check("mutants.toml runs the mutants nextest profile", "--profile=mutants" in mutants.get("additional_cargo_test_args", []))
check("mutants.toml never mutates tests or benches", {"tests/**", "**/tests/**", "benches/**"} <= set(mutants.get("exclude_globs", [])))
check("mutants.toml excludes no build.rs by name (it would hide every module so named)", not [g for g in mutants.get("exclude_globs", []) if g.endswith("build.rs")])
check("mutants.toml skips no call by name (the key matches any method so named)", "skip_calls" not in mutants)
check("mutants.toml bounds each mutant's test run", mutants.get("timeout_multiplier", 0) >= 1 and mutants.get("minimum_test_timeout", 0) > 0)

lints = load("lints.fragment.toml")["workspace"]["lints"]
# deny, not forbid: forbid cannot be lifted for one site, and the allow-list file is the gate.
check("lint fragment denies unsafe_code (the allow-list script names where it may live)", lints["rust"]["unsafe_code"] == "deny")
for lint in [
    "unwrap_used", "expect_used", "panic", "todo", "unimplemented", "dbg_macro", "unwrap_in_result",
    "print_stdout", "print_stderr", "allow_attributes", "allow_attributes_without_reason",
    "undocumented_unsafe_blocks", "multiple_unsafe_ops_per_block", "missing_safety_doc",
    "let_underscore_must_use", "map_err_ignore", "too_many_arguments", "fn_params_excessive_bools",
    "ignore_without_reason",
]:
    check(f"lint fragment denies clippy::{lint}", lints["clippy"].get(lint) == "deny")
for lint in ["excessive_nesting", "too_many_lines"]:
    # Both are on by default once clippy.toml sets a threshold, so only "allow" keeps them out.
    check(f"lint fragment allows clippy::{lint} (the ratchet measures it)", lints["clippy"].get(lint) == "allow")
check("lint fragment does not deny clippy::cognitive_complexity (the ratchet measures it)", lints["clippy"].get("cognitive_complexity") != "deny")
check("lint fragment enables pedantic below the specific lints", lints["clippy"]["pedantic"]["priority"] < 0)

clippy = load("clippy.toml")
for key in ["too-many-arguments-threshold", "max-fn-params-bools", "cognitive-complexity-threshold", "excessive-nesting-threshold", "too-many-lines-threshold"]:
    check(f"clippy.toml sets {key}", key in clippy)
check("clippy.toml bans every boolean parameter", clippy.get("max-fn-params-bools") == 0)
check("clippy.toml allows unwrap/expect/panic in tests", all(clippy.get(k) is True for k in ["allow-unwrap-in-tests", "allow-expect-in-tests", "allow-panic-in-tests"]))

nextest = load("nextest.toml")
check("nextest.toml pins nextest-version", nextest.get("nextest-version") == VERSIONS["tools"]["cargo-nextest"])
check("nextest.toml has ci and mutants profiles", {"ci", "mutants"} <= set(nextest["profile"]))
profiles = nextest["profile"]
check("nextest.toml ci reports every failure and retries nothing", profiles["ci"].get("fail-fast") is False and profiles["ci"].get("retries") == 0)
check("nextest.toml mutants stops at the first failure and retries nothing", profiles["mutants"].get("fail-fast") is True and profiles["mutants"].get("retries") == 0)
for name in ["default", "ci", "mutants"]:
    check(f"nextest.toml {name} kills a hung test", profiles.get(name, {}).get("slow-timeout", {}).get("terminate-after", 0) > 0)

fmt = load("rustfmt.toml")
check("rustfmt.toml sets no nightly-only option", not {"imports_granularity", "group_imports", "wrap_comments", "format_code_in_doc_comments"} & set(fmt))

checks = {
    "fmt": lambda c: c.startswith("cargo fmt") and "--check" in c,
    "lint": lambda c: c.startswith("cargo clippy") and "-D warnings" in c,
    "test": lambda c: c.startswith("cargo nextest run"),
    "test-doc": lambda c: c.startswith("cargo test") and "--doc" in c,
    "coverage": lambda c: c.startswith("cargo llvm-cov"),
    "mutation-diff": lambda c: c.startswith(("cargo mutants", "d=")) and "--in-diff" in c,
    "mutation-shard": lambda c: c.startswith("cargo mutants") and "--shard" in c,
    "deps": lambda c: c.startswith("cargo deny check"),
}
for name, holds in checks.items():
    check(f"commands.toml defines {name}", name in COMMANDS and holds(COMMANDS[name]))
check("commands.toml lint denies warnings", "-D warnings" in COMMANDS["lint"])
check("commands.toml deps names the three checks (never a bare check)", COMMANDS["deps"].endswith("licenses bans sources"))
check("commands.toml mutation-diff writes its diff outside the repository", "mktemp" in COMMANDS["mutation-diff"] and "mutants.diff >" not in COMMANDS["mutation-diff"].replace('"$d/mutants.diff"', ""))
check("commands.toml mutation-diff covers uncommitted work (diffs the working tree)", '"$base" --' in COMMANDS["mutation-diff"] and "..HEAD" not in COMMANDS["mutation-diff"])
check("commands.toml defines ast, unsafe-allowlist and ratchet", all(k in COMMANDS for k in ("ast", "unsafe-allowlist", "ratchet")))
check("commands.toml ratchet counts warnings only (denied lints already fail the lint command)", "--level warning" in COMMANDS["ratchet"])
check("commands.toml unsafe-allowlist reads the unsafe-code rule only", "unsafe-code" in COMMANDS["unsafe-allowlist"])
for name in ("ast", "unsafe-allowlist"):
    check(f"commands.toml {name} refuses ast-grep suppressions in Rust files", "-name '*.rs'" in COMMANDS[name] and "grep -HnaF ast-grep-ignore" in COMMANDS[name])
check("deny.toml has a bans.deny list for repo boundaries", isinstance(deny["bans"].get("deny"), list))
check("versions.toml pins ast-grep exactly", re.fullmatch(r"\d+\.\d+\.\d+", VERSIONS["cross-language"]["ast-grep"]) is not None)
check("toolchain channel is an exact version", re.fullmatch(r"\d+\.\d+\.\d+", TOOLCHAIN["channel"]) is not None)
check("toolchain has the components the commands need", {"rustfmt", "clippy", "llvm-tools-preview"} <= set(TOOLCHAIN["components"]))
for tool, version in VERSIONS["tools"].items():
    check(f"versions.toml pins {tool} exactly", re.fullmatch(r"\d+\.\d+\.\d+", version) is not None)
for crate, version in VERSIONS["dev-dependencies"].items():
    check(f"versions.toml pins {crate} exactly", re.fullmatch(r"\d+\.\d+\.\d+", version) is not None)

# ---- Config is stated once: no text file repeats a value a config file holds.
def scalars(prefix, node):
    if isinstance(node, dict):
        for key, value in node.items():
            yield from scalars(f"{prefix}.{key}" if prefix else key, value)
    elif isinstance(node, list):
        for item in node:
            yield from scalars(prefix, item)
    else:
        yield prefix, node


config_files = ["rustfmt.toml", "clippy.toml", "lints.fragment.toml", "deny.toml", "mutants.toml", "nextest.toml", "versions.toml"]
version_like = set()
numeric = []  # (config key, value) pairs for thresholds
for cfg in config_files:
    for key, value in scalars("", load(cfg)):
        leaf = key.split(".")[-1]
        if isinstance(value, str) and re.fullmatch(r"=?\d+\.\d+(\.\d+)?", value):
            version_like.add(value.lstrip("="))
        elif isinstance(value, (int, float)) and not isinstance(value, bool):
            numeric.append((leaf, value))
        elif isinstance(value, str) and re.search(r"\d+s$", value):
            numeric.append((leaf, value))
version_like.add(TOOLCHAIN["channel"])
for tool, version in VERSIONS["tools"].items():
    version_like.add(version)

# Cargo subcommands and flag names are config too: they belong in commands.toml.
SUBCOMMAND = re.compile(r"\bcargo (?:fmt|clippy|nextest|test|llvm-cov|mutants|deny)\b|\bast-grep scan\b")
FLAG = re.compile(r"(?<![\w-])(?:--(?:filter|message-format|in-diff|shard|test-tool|fail-under-lines|profile|no-shuffle|workspace|all-features|all-targets|lcov|doc)\b|-D ?warnings|-j ?\d)")


def readable(path):
    """The prose of a text file, with whitespace and comment markers normalised.

    TOML files are config: their values are the definitions, so only their
    comments are prose. Everything else is read whole, minus the comment
    markers at the start of a line, so a command wrapped over several lines or
    comment lines is one string again.
    """
    text = path.read_text()
    if path.suffix == ".toml":
        text = "\n".join(re.findall(r"#([^\n]*)", text))
    else:
        text = re.sub(r"(?m)^[ \t]*(?://[/!]?|#|\*|>)[ \t]?", "", text)
    return re.sub(r"\s+", " ", text)


TEXT_SUFFIXES = {".md", ".toml", ".rs", ".sh", ".py", ".txt", ".yml", ".yaml", ".json"}
files = sorted(
    p for p in ROOT.rglob("*") if p.is_file() and "__pycache__" not in p.parts and "lint-cases" not in p.parts and p.suffix in TEXT_SUFFIXES
)
check("there are text files to scan", len(files) >= 10)
commands_normal = {name: re.sub(r"\s+", " ", cmd) for name, cmd in COMMANDS.items()}
for path in files:
    rel = path.relative_to(ROOT)
    text = readable(path)
    in_tests = "test" in path.relative_to(ROOT).parts[:1]
    found = sorted(v for v in version_like if re.search(rf"(?<![\d.]){re.escape(v)}(?![\d])", text))
    check(f"{rel} repeats no pinned version", not found, ", ".join(found))
    if in_tests:
        continue
    hits = []
    for key, value in numeric:
        key_re = re.escape(key).replace("_", "[-_ ]").replace("\\-", "[-_ ]")
        # TOML keeps 60.0 apart from 60; a document may write either.
        number = re.escape(str(value))
        if isinstance(value, float) and value.is_integer():
            number = rf"{int(value)}(?:\.0)?"
        pattern = rf"\b{key_re}\b[^\n]{{0,12}}(?<![\d.]){number}(?![\d])"
        if re.search(pattern, text, re.IGNORECASE):
            hits.append(f"{key}={value}")
    check(f"{rel} repeats no configured threshold", not hits, ", ".join(hits))
    if rel.name == "commands.toml":
        continue
    cmds = [name for name, c in commands_normal.items() if c in text]
    check(f"{rel} repeats no command string from commands.toml", not cmds, "; ".join(cmds))
    check(f"{rel} names no cargo subcommand (commands live in commands.toml)", not SUBCOMMAND.findall(text), ", ".join(SUBCOMMAND.findall(text)))
    check(f"{rel} names no tool flag (flags live in commands.toml or a config)", not FLAG.findall(text), ", ".join(FLAG.findall(text)))
    if path.suffix == ".md":
        check(f"{rel} has no TOML code block (config is not kept in Markdown)", not re.search(r"```\s*toml", path.read_text()))

# Rule names are config too: the lint table, clippy.toml keys and the ast-grep rule ids are
# stated once, in their own files, and prose points to them. Only multi-word names are
# scanned: a plain word such as "panic" is ordinary English.
RULE_NAMES = set()
for family in lints.values():
    RULE_NAMES |= {name for name in family if "_" in name}
RULE_NAMES |= {key for key in clippy if "-" in key}
RULE_NAMES |= {p.stem for p in (ROOT.parent / "lint" / "ast-grep" / "rust" / "rules").glob("*.yml")}
OWN_FILES = {"lints.fragment.toml", "clippy.toml"}
for path in files:
    rel = path.relative_to(ROOT)
    if path.name in OWN_FILES or path.suffix in {".yml", ".yaml"} or "test" in rel.parts[:1]:
        continue
    text = readable(path)
    named = sorted(n for n in RULE_NAMES if re.search(rf"(?<![\w-]){re.escape(n)}(?![\w-])|(?<![\w-]){re.escape(n.replace('_', '-'))}(?![\w-])", text))
    check(f"{rel} names no lint or rule (they live in the lint table, clippy.toml and the ast-grep rules)", not named, ", ".join(named))

example = (ROOT / "proptest_example.rs").read_text()
check("proptest_example.rs uses the proptest! macro", "proptest!" in example)

# Ticket ids: a tracker-key shape is refused unless it is exactly one of the
# standard identifiers these files name. No prefix or digit range stands in for
# a standard, so a key that shares a standard's letters is still caught. The
# licence identifiers come from deny.toml, where they are config.
# The standards' own list is the `not` regex of the ast-grep rule, shared with Go.
ticket_rule = (ROOT.parent / "lint" / "ast-grep" / "rust" / "rules" / "comment-ticket-id.yml").read_text()
exact = re.search(r"not:\s*\n\s*regex:\s*'([^']+)'", ticket_rule)
check("comment-ticket-id rule carries its exact-shape allowlist", exact is not None)
licences = "|".join(map(re.escape, sorted(deny["licenses"]["allow"], key=len, reverse=True)))
allowed = re.compile(r"(?<![\w-])(?:" + licences + r")(?![\w]|\.\d)" + (f"|{exact.group(1)}" if exact else ""))
TICKET = re.compile(r"\b[A-Z][0-9A-Z]{1,9}" + "-" + r"[A-Z]?\d+\b")
for path in files:  # the samples, which plant ids on purpose, are not in this list
    found_ids = TICKET.findall(allowed.sub(" ", path.read_text()))
    check(f"{path.relative_to(ROOT)} has no ticket IDs", not found_ids, ", ".join(found_ids))

sys.exit(1 if failures else 0)
