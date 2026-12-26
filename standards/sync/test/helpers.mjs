// Shared fixtures for the sync tests: a throw-away standards tree, throw-away
// target repositories, and a runner for the CLI. Everything lives in temp dirs.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const SYNC = join(HERE, "..", "sync.mjs");
export const REAL_STANDARDS = join(HERE, "..", "..");

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/**
 * Fixtures live in one directory per test process. Each test's own are removed when it ends, pass or fail (see
 * removeFixturesAfterEachTest); the rest go when the process does, a signal included. A run makes hundreds.
 */
let home = null;
const removeHome = () => {
  if (home !== null) rmSync(home, { recursive: true, force: true });
  home = null;
};
process.on("exit", removeHome);
for (const [signal, number] of [["SIGHUP", 1], ["SIGINT", 2], ["SIGTERM", 15]]) process.on(signal, () => process.exit(128 + number));

export function tmp(prefix = "std-sync-") {
  home ??= mkdtempSync(join(tmpdir(), "std-sync-tests-"));
  return mkdtempSync(join(home, prefix));
}

/** Called once by each test file: what a test made is removed when it ends; what the file made before its tests is kept. */
export function removeFixturesAfterEachTest() {
  let kept = new Set();
  const made = () => (home === null ? [] : readdirSync(home));
  beforeEach(() => {
    kept = new Set(made());
  });
  afterEach(() => {
    for (const name of made()) if (!kept.has(name)) rmSync(join(home, name), { recursive: true, force: true });
  });
}

export function put(root, rel, content) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

export const read = (root, rel) => readFileSync(join(root, rel), "utf8");

/** A recursive listing of path -> sha256 (symlinks marked). */
export function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = lstatSync(p);
      const rel = p.slice(root.length + 1);
      if (st.isSymbolicLink()) out[rel] = "symlink";
      else if (st.isDirectory()) walk(p);
      else out[rel] = sha256(readFileSync(p));
    }
  };
  walk(root);
  return out;
}

export const exists = (root, rel) => {
  try {
    statSync(join(root, rel));
    return true;
  } catch {
    return false;
  }
};

export const GOOD_SETTINGS = {
  hooks: {
    SessionStart: [
      { hooks: [{ type: "command", command: "[ -f standards/check/check.mjs ] && node standards/check/check.mjs --preflight || true" }] },
    ],
    PostToolUse: [
      { matcher: "Edit|Write", hooks: [{ type: "command", command: "cd \"${CLAUDE_PROJECT_DIR:-.}\" && if [ -f standards/check/check.mjs ]; then node standards/check/check.mjs --edit-hook; fi" }] },
    ],
    Stop: [
      { hooks: [{ type: "command", command: "cd \"${CLAUDE_PROJECT_DIR:-.}\" && if [ -f standards/check/check.mjs ]; then node standards/check/check.mjs --stop-hook; fi" }] },
    ],
  },
};

/** A small standards tree: common files, a node set and a python set. */
export function makeStandards() {
  const root = tmp("std-src-");
  const files = {
    "template/common/.editorconfig": "root = true\n[*]\nindent_size = 2\n",
    "template/common/quality.json": '{\n  "version": 1\n}\n',
    "template/common/AGENTS.md": "# Agents\nRun the preflight.\n",
    "template/common/claude-settings.json": JSON.stringify(GOOD_SETTINGS, null, 2) + "\n",
    "template/lang/node/biome.shared.json": '{\n  "linter": { "enabled": true }\n}\n',
    "template/lang/node/biome.json": '{\n  "extends": ["./biome.shared.json"]\n}\n',
    "template/lang/node/lefthook.yml": "pre-commit:\n  jobs: []\n",
    "template/lang/python/mutmut-diff.py": "print('diff')\n",
    "template/lang/python/pyproject.toml": '[project]\nname = "app"\nversion = "0.1.0"\n',
    "template/lang/python/lefthook.yml": "pre-push:\n  jobs: []\n",
  };
  for (const [rel, content] of Object.entries(files)) put(root, rel, content);
  const m = (path, source, mode, languages) => ({ path, source, mode, languages });
  const manifest = {
    version: 1,
    standards_version: "7",
    detect: { node: ["package.json"], python: ["pyproject.toml"], rust: ["Cargo.toml"] },
    files: [
      m(".editorconfig", "common/.editorconfig", "managed", "all"),
      m(".claude/settings.json", "common/claude-settings.json", "managed", "all"),
      m("AGENTS.md", "common/AGENTS.md", "seed", "all"),
      m(".github/quality.json", "common/quality.json", "seed", "all"),
      m("biome.shared.json", "lang/node/biome.shared.json", "managed", ["node"]),
      m("biome.json", "lang/node/biome.json", "seed", ["node"]),
      m("lefthook.yml", "lang/node/lefthook.yml", "managed", ["node"]),
      m("scripts/mutmut-diff.py", "lang/python/mutmut-diff.py", "managed", ["python"]),
      m("pyproject.toml", "lang/python/pyproject.toml", "seed", ["python"]),
      m("lefthook.yml", "lang/python/lefthook.yml", "managed", ["python"]),
    ],
  };
  put(root, "sync/manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  return root;
}

export function makeTarget(kind = "node") {
  const root = tmp("std-tgt-");
  if (kind === "node") put(root, "package.json", '{"private":true}\n');
  if (kind === "python") put(root, "pyproject.toml", "[project]\nname = 'x'\n");
  if (kind === "rust") put(root, "Cargo.toml", "[package]\nname = 'x'\n");
  put(root, "README.md", "hello\n");
  return root;
}

export function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [SYNC, ...args], {
    encoding: "utf8",
    cwd: opts.cwd ?? tmp("std-cwd-"),
  });
  let json = null;
  if (args.includes("--json")) {
    try {
      json = JSON.parse(r.stdout);
    } catch {
      json = null;
    }
  }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

export const rewriteManifest = (standards, fn) => {
  const p = join(standards, "sync", "manifest.json");
  const m = JSON.parse(readFileSync(p, "utf8"));
  fn(m);
  writeFileSync(p, JSON.stringify(m, null, 2) + "\n");
};

// ---- upstream standards files -------------------------------------------------------------
// Some managed sources live outside template/ (the check script and its schema, the lefthook file,
// the pull request limits, and each language's config files). Where the checkout does not have
// them yet, tests that load the real manifest run against a temporary copy of the tree with pinned
// stand-ins (fixtures/upstream, laid out like the standards tree). The heads of the branches that
// ship them are read too, when reachable (see headsTree).
import { cpSync, existsSync } from "node:fs";

export const FIXTURES = join(HERE, "fixtures", "upstream");
export const STAND_IN_CHECK = "// stand-in for the check script; the real one ships in the standards tree\n";

/** Files the template assembler and the tests read from the standards tree without syncing them. */
export const REFERENCE_FILES = ["typescript/versions.json", "typescript/package-scripts.json", "typescript/package-fragment.mjs"];

/** Standards directory -> the branch that ships it. */
export const HEAD_BRANCHES = {
  check: "standards/check-and-hooks",
  "pr-policy": "standards/trunk-xp",
  typescript: "standards/typescript",
  rust: "standards/rust",
  python: "standards/python",
};

/** [standard part, repo-owned part] of each fragment that is split in two. */
export const SPLIT_PAIRS = [["python/pyproject.fragment.toml", "python/pyproject.repo.toml"]];

/** Every source file a manifest entry names (an entry may name one per profile). */
export const sourcesOf = (e) => [...(e.profile_sources ? Object.values(e.profile_sources) : [e.source]), ...(e.seed_source ? [e.seed_source] : [])];

/** The real manifest entries whose source is read from the standards root, not template/. */
export const upstreamEntries = () =>
  JSON.parse(readFileSync(join(REAL_STANDARDS, "sync", "manifest.json"), "utf8")).files.filter((f) => f.root === "standards");

/** Layout entries that read their file from the standards tree (template-only files the sync does not carry). */
export const layoutStandardsSources = () =>
  JSON.parse(readFileSync(join(REAL_STANDARDS, "template", "layout.json"), "utf8")).files.filter((f) => f.root === "standards").map((f) => f.from);

export const upstreamSources = () => [...new Set([...upstreamEntries().flatMap(sourcesOf), ...layoutStandardsSources()])];
export const upstreamMissing = () => upstreamSources().filter((s) => !existsSync(join(REAL_STANDARDS, s)));

const fixtureFor = (source) => {
  const from = join(FIXTURES, source);
  return existsSync(from) ? readFileSync(from) : source === "check/check.mjs" ? STAND_IN_CHECK : null;
};

/** The documents of the sync and the template: the only markdown the "no repeated value" rules judge. */
const OWN_DOCS = ["standards/sync/", "standards/template/", "docs/standards-github-app.md"];
export const isOwnDoc = (rel) => rel.endsWith(".md") && OWN_DOCS.some((own) => (own.endsWith("/") ? rel.startsWith(own) : rel === own));

/** Leaves out this checkout's own sync/test directory (by path prefix, so a checkout path that merely contains "sync/test" is copied whole). */
const OWN_TESTS = join(REAL_STANDARDS, "sync", "test");
const withoutOwnTests = (src) => src !== OWN_TESTS && !src.startsWith(OWN_TESTS + sep);

/** A copy of REAL_STANDARDS without this checkout's own tests, with a pinned stand-in for any source it does not have. */
export function realStandards() {
  const missing = upstreamMissing();
  const reference = REFERENCE_FILES.filter((s) => !existsSync(join(REAL_STANDARDS, s)));
  const copy = tmp("std-real-");
  cpSync(REAL_STANDARDS, copy, { recursive: true, filter: withoutOwnTests });
  for (const source of [...missing, ...reference]) {
    const content = fixtureFor(source);
    if (content === null) throw new Error(`no pinned stand-in for ${source}: add it to fixtures/upstream`);
    put(copy, source, content);
  }
  return copy;
}

const git = (...args) => spawnSync("git", ["-C", REAL_STANDARDS, ...args], { encoding: "buffer" });

/** A source as this checkout has it (its slice is merged), or null. */
const checkoutFile = (source) => {
  const at = join(REAL_STANDARDS, source);
  return existsSync(at) ? readFileSync(at) : null;
};

/**
 * True when every directory in HEAD_BRANCHES is in this checkout (merged, its branch usually deleted) or
 * its branch is a ref of this checkout.
 */
export const headsReachable = () =>
  Object.entries(HEAD_BRANCHES).every(
    ([dir, b]) => existsSync(join(REAL_STANDARDS, dir)) || git("rev-parse", "--verify", "--quiet", `origin/${b}^{commit}`).status === 0,
  );

/** A file as this checkout has it, else as it is on the branch head that ships it, or null. */
export function headFile(source) {
  const here = checkoutFile(source);
  if (here !== null) return here;
  const branch = HEAD_BRANCHES[source.split("/")[0]];
  if (!branch) return null;
  const r = git("show", `origin/${branch}:standards/${source}`);
  return r.status === 0 ? r.stdout : null;
}

/**
 * A copy of the standards tree whose standards-root sources are the real ones (merged, or the current branch
 * heads) when they are all reachable, and the pinned fixtures otherwise. A merged file always wins over both.
 * Returns { dir, from, missing }: `missing` lists sources neither has (the test that uses it fails on it).
 */
export function headsTree() {
  const copy = tmp("std-heads-");
  cpSync(REAL_STANDARDS, copy, { recursive: true, filter: withoutOwnTests });
  const reachable = headsReachable();
  const missing = [];
  // A fragment that is being split into a standard part and a repo-owned part on its branch: until the head
  // has the repo-owned file, the pair is read from the fixtures that mirror the split (the head's unsplit
  // fragment would define the same tables twice). The moment the head has it, the head is used.
  const pending = SPLIT_PAIRS.filter((pair) => reachable && headFile(pair[1]) === null).flat();
  for (const source of [...upstreamSources(), ...REFERENCE_FILES]) {
    const content = pending.includes(source) ? fixtureFor(source) : reachable ? headFile(source) : (checkoutFile(source) ?? fixtureFor(source));
    if (content === null) {
      missing.push(source);
      continue;
    }
    put(copy, source, content);
  }
  // A pair still read from the fixtures means this tree was not built from the heads alone.
  return { dir: copy, from: reachable && pending.length === 0 ? "heads" : "fixtures", missing, pending };
}

// ---- append-if-absent fixtures ----------------------------------------------------------------
// One synthetic standards tree with a Cargo.toml append entry, and small target repos for it.
export const FRAGMENT = readFileSync(join(FIXTURES, "rust/lints.fragment.toml"), "utf8");
export const MARKER = "tankster-standards: rust lints";
export const CARGO = '[package]\nname = "x"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1"\n';

/** A block's version as the README states it: the hash of its LF-normalised body, first 12 hex digits. */
export const blockVersion = (body) => sha256(Buffer.from(`${body.replace(/\r\n/g, "\n").replace(/\n*$/, "")}\n`)).slice(0, 12);
export const startMarker = (marker, body) => `# ${marker} v${blockVersion(body)}`;

export function appendStd(over = {}, fragment = FRAGMENT) {
  const s = makeStandards();
  put(s, "rust/lints.fragment.toml", fragment);
  rewriteManifest(s, (m) => {
    m.files.push({
      path: "Cargo.toml", source: "rust/lints.fragment.toml", root: "standards", mode: "append-if-absent", languages: ["rust"],
      marker: MARKER, create: false, conflict_tables: ["workspace.lints"], ...over,
    });
  });
  return s;
}

export const cargoRepo = (text = CARGO) => {
  const t = tmp("std-tgt-");
  put(t, "Cargo.toml", text);
  return t;
};

export const sync = (std, target, ...flags) => run(["--standards", std, "--target", target, "--json", ...flags]);
export const cargoState = (t, s, ...flags) => {
  const r = sync(s, t, ...flags);
  return { ...r, state: r.json?.files.find((f) => f.path === "Cargo.toml") };
};

/**
 * When a heads run is required (the CI switch), a fallback to the pinned fixtures is a failure, not a
 * quiet pass: the tests that read the branch heads would otherwise prove nothing about them.
 */
export function assertHeadsWhenRequired(heads, env = process.env) {
  if (env.REQUIRE_HEADS && heads.from !== "heads") {
    throw new Error(`REQUIRE_HEADS is set but the tree was not built from the standards branch heads alone (built from ${heads.from}): fetch the standards/* branches`);
  }
}
