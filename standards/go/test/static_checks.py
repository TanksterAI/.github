#!/usr/bin/env python3
"""Static checks for standards/go: no Go toolchain needed, only python3 (3.11+).

Proves the TOML parses, the policy shapes hold, and that no file repeats a value
a config file already holds (versions, commands, flags, thresholds, linter and
rule names), however it is wrapped or commented.
"""

import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LINT = ROOT.parent / "lint"
failures = []


def check(name, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'}  static: {name}" + (f" ({detail})" if detail and not ok else ""))
    if not ok:
        failures.append(name)


def load(name):
    return tomllib.loads((ROOT / name).read_text())


for name in ["versions.toml", "commands.toml"]:
    try:
        load(name)
        check(f"{name} parses as TOML", True)
    except Exception as exc:  # noqa: BLE001 - report any parse failure
        check(f"{name} parses as TOML", False, str(exc))

VERSIONS = load("versions.toml")
COMMANDS = load("commands.toml")["commands"]
GOLANGCI = (ROOT / ".golangci.yml").read_text()
RATCHET = (ROOT / ".golangci-ratchet.yml").read_text()

EXACT = re.compile(r"\d+\.\d+\.\d+")
check("toolchain is an exact version", EXACT.fullmatch(VERSIONS["toolchain"]["go"]) is not None)
for table in ("tools", "optional-tools", "dev-dependencies", "cross-language"):
    for tool, version in VERSIONS[table].items():
        check(f"versions.toml pins {tool} exactly", EXACT.fullmatch(version) is not None)
for tool in list(VERSIONS["tools"]) + list(VERSIONS["optional-tools"]):
    check(f"versions.toml names the module of {tool}", tool in VERSIONS["modules"])

for name in ("fmt", "lint", "vet", "test", "coverage", "mutation-diff", "mutation", "ast", "ratchet", "arch"):
    check(f"commands.toml defines {name}", name in COMMANDS)
check("commands.toml ast refuses ast-grep suppressions in Go files", "-name '*.go'" in COMMANDS["ast"] and "grep -HnaF ast-grep-ignore" in COMMANDS["ast"])
check("commands.toml fmt fails on a diff", "fmt --diff" in COMMANDS["fmt"])
check("commands.toml test shuffles test order", "-shuffle=on" in COMMANDS["test"])
check("commands.toml ratchet never fails the lint run itself", "--issues-exit-code 0" in COMMANDS["ratchet"])
check("commands.toml ratchet reads the ratchet config, not the house one", ".golangci-ratchet.yml" in COMMANDS["ratchet"])

check("house config is golangci-lint v2", re.search(r'^version: "2"$', GOLANGCI, re.MULTILINE) is not None)
check("house config starts from no linters (every rule is named)", re.search(r"^\s+default: none$", GOLANGCI, re.MULTILINE) is not None)
check("house config reports every finding on a line", "uniq-by-line: false" in GOLANGCI)
check("house config requires a named linter and a reason for nolint", "require-explanation: true" in GOLANGCI and "require-specific: true" in GOLANGCI)
check("house config reports unused nolint directives", "allow-unused: false" in GOLANGCI)
check("house config bans unsafe", re.search(r"pkg: unsafe\b", GOLANGCI) is not None)
check("house config checks blank-assigned errors", "check-blank: true" in GOLANGCI)
check("house config enables the gofumpt formatter", re.search(r"formatters:\s+enable:\s+- gofumpt", GOLANGCI) is not None)
check("ratchet config enables no linter the house config enables", not set(re.findall(r"^\s+- (\w+)$", RATCHET, re.MULTILINE)) & set(re.findall(r"^\s+- (\w+)$", GOLANGCI.split("settings:")[0], re.MULTILINE)))
check("ships no go.mod at the standards root (samples carry their own)", not (ROOT / "go.mod").exists())

# ---- Config is stated once: no text file repeats a value a config file holds.
def scalars(prefix, node):
    if isinstance(node, dict):
        for key, value in node.items():
            yield from scalars(f"{prefix}.{key}" if prefix else key, value)
    else:
        yield prefix, node


version_like = {v for key, v in scalars("", VERSIONS) if isinstance(v, str) and EXACT.fullmatch(v)}

# Numeric settings in the YAML configs: `key: 15` and `arguments: [3]`.
numeric = []
for cfg in (GOLANGCI, RATCHET, (ROOT / ".gremlins.yaml").read_text()):
    for key, value in re.findall(r"^\s+([a-z][\w-]*): (\d+)\s*(?:#.*)?$", cfg, re.MULTILINE):
        numeric.append((key, value))
    for value in re.findall(r"arguments: \[(\d+)\]", cfg):
        numeric.append(("argument-limit", value))

# Linter, rule and ast-grep rule names are config too.
RULE_NAMES = set(re.findall(r"^\s+- ([a-z][a-z0-9]+)\s*$", GOLANGCI + RATCHET, re.MULTILINE))
RULE_NAMES |= set(re.findall(r"- name: ([\w-]+)", GOLANGCI))
RULE_NAMES |= {p.stem for p in (LINT / "ast-grep" / "go" / "rules").glob("*.yml")}
# Plain words that are also linter names are ordinary English: scan only the others.
COMMON = {"unused", "errcheck", "govet", "gofumpt", "depguard", "revive", "mnd"}
MULTIWORD = {n for n in RULE_NAMES if "-" in n or n in {
    "errorlint", "nilerr", "bodyclose", "forbidigo", "godox", "gocritic", "nolintlint", "thelper", "tparallel",
    "paralleltest", "usetesting", "staticcheck", "ineffassign", "unparam", "cyclop", "gocognit", "nestif", "funlen",
}} - COMMON

SUBCOMMAND = re.compile(r"\b(?:golangci-lint (?:run|fmt)|go (?:vet|test)|gremlins unleash|go-arch-lint check|ast-grep scan)\b")
FLAG = re.compile(
    r"(?<![\w-])(?:--(?:diff|issues-exit-code|output\.json\.path|show-stats|config|shuffle|covermode|coverprofile|dry-run|threshold-efficacy)\b"
    r"|-shuffle=|-covermode=|-coverprofile=|-race\b|-run\b)"
)


def readable(path):
    """The prose of a text file, whitespace and comment markers normalised."""
    text = path.read_text()
    if path.suffix in {".toml", ".yml", ".yaml"}:
        text = "\n".join(re.findall(r"#([^\n]*)", text))
    else:
        text = re.sub(r"(?m)^[ \t]*(?://[/!]?|#|\*|>)[ \t]?", "", text)
    return re.sub(r"\s+", " ", text)


TEXT_SUFFIXES = {".md", ".toml", ".py", ".yml", ".yaml", ".go", ".sh"}
files = sorted(
    p for p in ROOT.rglob("*")
    if p.is_file() and "lint-cases" not in p.parts and "__pycache__" not in p.parts and (p.suffix in TEXT_SUFFIXES or p.name.startswith(".golangci") or p.name == ".gremlins.yaml")
)
check("there are text files to scan", len(files) >= 8)
commands_normal = {name: re.sub(r"\s+", " ", cmd) for name, cmd in COMMANDS.items()}
for path in files:
    rel = path.relative_to(ROOT)
    text = readable(path)
    in_tests = rel.parts[0] == "test"
    found = sorted(v for v in version_like if re.search(rf"(?<![\d.]){re.escape(v)}(?![\d])", text))
    check(f"{rel} repeats no pinned version", not found, ", ".join(found))
    if in_tests or rel.name in {"commands.toml", "versions.toml"} or rel.name.startswith(".golangci"):
        continue
    hits = []
    for key, value in numeric:
        key_re = re.escape(key).replace("\\-", "[-_ ]")
        if path.suffix != ".toml" and re.search(rf"\b{key_re}\b[^\n]{{0,12}}(?<![\d.]){value}(?![\d])", text, re.IGNORECASE):
            hits.append(f"{key}={value}")
    check(f"{rel} repeats no configured threshold", not hits, ", ".join(hits))
    cmds = [n for n, c in commands_normal.items() if c in text]
    check(f"{rel} repeats no command string from commands.toml", not cmds, "; ".join(cmds))
    check(f"{rel} names no tool subcommand (commands live in commands.toml)", not SUBCOMMAND.findall(text), ", ".join(SUBCOMMAND.findall(text)))
    check(f"{rel} names no tool flag (flags live in commands.toml or a config)", not FLAG.findall(text), ", ".join(FLAG.findall(text)))
    named = sorted(n for n in MULTIWORD if re.search(rf"(?<![\w-]){re.escape(n)}(?![\w-])", text))
    check(f"{rel} names no linter or rule (they live in the golangci-lint configs and the ast-grep rules)", not named, ", ".join(named))
    if path.suffix == ".md":
        check(f"{rel} has no code block holding config (config is not kept in Markdown)", not re.search(r"```\s*(?:toml|ya?ml)", path.read_text()))

# One definition of the exact-shape allowlist: the `not` regex of the ast-grep rule.
ticket_rule = (LINT / "ast-grep" / "go" / "rules" / "comment-ticket-id.yml").read_text()
allow = re.search(r"not:\s*\n\s*regex:\s*'([^']+)'", ticket_rule)
check("comment-ticket-id rule carries its exact-shape allowlist", allow is not None)
allowlist = re.compile(allow.group(1)) if allow else re.compile(r"(?!)")
for path in files:
    text = path.read_text()
    check(f"{path.relative_to(ROOT)} has no ticket IDs", not re.search(r"\b[A-Z][0-9A-Z]{1,9}" + "-" + r"[A-Z]?\d+\b", allowlist.sub("", text)), "ticket-like id")

sys.exit(1 if failures else 0)
