#!/usr/bin/env python3
"""Static checks for standards/rust: no cargo needed, only python3 (3.11+).

Proves every TOML file parses, the policy shapes hold (no advisories in
deny.toml, no `jobs` key in mutants.toml, the lint table has the panic lints),
and that commands.md and README.md quote the verified tool versions exactly.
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
TOOLCHAIN = load("rust-toolchain.toml")["toolchain"]
COMMANDS = load("commands.toml")["commands"]


for name in ["rustfmt.toml", "clippy.toml", "lints.fragment.toml", "deny.toml", "mutants.toml", "nextest.toml", "versions.toml", "rust-toolchain.toml", "commands.toml"]:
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

mutants = load("mutants.toml")
check("mutants.toml has no `jobs` key (jobs is CLI-only: -j)", "jobs" not in mutants)
check("mutants.toml uses nextest", mutants.get("test_tool") == "nextest")

lints = load("lints.fragment.toml")["workspace"]["lints"]
check("lint fragment forbids unsafe_code", lints["rust"]["unsafe_code"] == "forbid")
for lint in ["unwrap_used", "expect_used", "panic", "todo", "unimplemented", "dbg_macro"]:
    check(f"lint fragment denies clippy::{lint}", lints["clippy"].get(lint) == "deny")
check("lint fragment enables pedantic below the specific lints", lints["clippy"]["pedantic"]["priority"] < 0)

clippy = load("clippy.toml")
check("clippy.toml allows unwrap/expect/panic in tests", all(clippy.get(k) is True for k in ["allow-unwrap-in-tests", "allow-expect-in-tests", "allow-panic-in-tests"]))

nextest = load("nextest.toml")
check("nextest.toml pins nextest-version", nextest.get("nextest-version") == VERSIONS["tools"]["cargo-nextest"])
check("nextest.toml has ci and mutants profiles", {"ci", "mutants"} <= set(nextest["profile"]))

fmt = load("rustfmt.toml")
check("rustfmt.toml sets no nightly-only option", not {"imports_granularity", "group_imports", "wrap_comments", "format_code_in_doc_comments"} & set(fmt))

expected = {
    "fmt": "cargo fmt --all -- --check",
    "lint": "cargo clippy --workspace --all-targets --all-features -- -D warnings",
    "test": "cargo nextest run",
    "test-doc": "cargo test --workspace --doc",
    "coverage": "cargo llvm-cov nextest",
    "mutation-diff": "cargo mutants --in-diff",
    "mutation-shard": "cargo mutants --shard",
    "deps": "cargo deny check licenses bans sources",
}
for name, prefix in expected.items():
    check(f"commands.toml defines {name}", prefix in COMMANDS.get(name, ""))
check("commands.toml lint denies warnings", "-D warnings" in COMMANDS["lint"])
check("commands.toml deps names the three checks (never a bare check)", COMMANDS["deps"].endswith("licenses bans sources"))
check("toolchain channel is an exact version", re.fullmatch(r"\d+\.\d+\.\d+", TOOLCHAIN["channel"]) is not None)
check("toolchain has the components the commands need", {"rustfmt", "clippy", "llvm-tools-preview"} <= set(TOOLCHAIN["components"]))
for tool, version in VERSIONS["tools"].items():
    check(f"versions.toml pins {tool} exactly", re.fullmatch(r"\d+\.\d+\.\d+", version) is not None)

# ---- No hard-coded config in Markdown: every pinned value lives once, in a config file.
def scalars(prefix, node):
    if isinstance(node, dict):
        for key, value in node.items():
            yield from scalars(f"{prefix}.{key}" if prefix else key, value)
    elif isinstance(node, list):
        for item in node:
            yield from scalars(prefix, item)
    else:
        yield prefix, node


config_files = ["rustfmt.toml", "clippy.toml", "lints.fragment.toml", "deny.toml", "mutants.toml", "nextest.toml", "versions.toml", "rust-toolchain.toml"]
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
markdown = sorted(ROOT.rglob("*.md"))
check("there are Markdown files to scan", len(markdown) >= 2)
for md in markdown:
    text = md.read_text()
    rel = md.relative_to(ROOT)
    found = sorted(v for v in version_like if re.search(rf"(?<![\d.]){re.escape(v)}(?![\d])", text))
    check(f"{rel} repeats no pinned version", not found, ", ".join(found))
    hits = []
    for key, value in numeric:
        key_re = re.escape(key).replace("_", "[-_ ]").replace("\\-", "[-_ ]")
        pattern = rf"\b{key_re}\b[^\n]{{0,12}}(?<![\d.]){re.escape(str(value))}(?![\d])"
        if re.search(pattern, text, re.IGNORECASE):
            hits.append(f"{key}={value}")
    check(f"{rel} repeats no configured threshold", not hits, ", ".join(hits))
    cmds = [c for c in COMMANDS.values() if c in text]
    check(f"{rel} repeats no command string from commands.toml", not cmds, "; ".join(cmds))
    check(f"{rel} has no TOML code block (config is not kept in Markdown)", not re.search(r"```\s*toml", text))
    flags = re.findall(r"(?<![\w-])-j ?\d|--profile[ =]\w+|--fail-under-lines \d+|--shard \d", text)
    check(f"{rel} repeats no flag value", not flags, ", ".join(flags))

example = (ROOT / "proptest_example.rs").read_text()
check("proptest_example.rs uses the proptest! macro", "proptest!" in example)

for path in ROOT.rglob("*"):
    if path.is_file() and path.suffix in {".md", ".toml", ".rs", ".sh", ".py"}:
        text = path.read_text()
        check(f"{path.relative_to(ROOT)} has no ticket IDs", not re.search(r"\b[A-Z]{2,6}-\d{1,5}\b", re.sub(r"\b(BSD-\d|MPL-\d|UTF-8|SHA-256)", "", text)), "ticket-like id")

sys.exit(1 if failures else 0)
