// The language sets (TypeScript, Rust, Python) shipped through the sync: who owns each path, the
// repo-type profiles, the append-if-absent mode, one Biome rule set, and the template that goes
// with them. Branch heads are read when reachable, pinned fixtures otherwise.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ALLOWED_PATHS, LOCK_PATH, loadStandards } from "../sync.mjs";
import {
  CARGO, FIXTURES, FRAGMENT, MARKER, REAL_STANDARDS, appendStd, assertHeadsWhenRequired, cargoRepo, cargoState, exists, headsTree, isOwnDoc, makeStandards, makeTarget, put, read, realStandards, rewriteManifest, run, snapshot, sync, tmp, removeFixturesAfterEachTest,
} from "./helpers.mjs";

removeFixturesAfterEachTest();

const json = (root, rel) => JSON.parse(readFileSync(join(root, rel), "utf8"));
const STD = realStandards();
const MANIFEST = json(REAL_STANDARDS, "sync/manifest.json");
const ROOT = join(REAL_STANDARDS, "..");
const TEMPLATE = join(REAL_STANDARDS, "template");
const entry = (path) => MANIFEST.files.find((f) => f.path === path);
const states = (j) => Object.fromEntries(j.files.map((f) => [f.path, f.state]));

// ---- 1. one owner per path, from the language branches -------------------------------------------
const OWNED = {
  // TypeScript (managed files, then the repo-owned seeds that extend them)
  "biome.shared.json": { mode: "managed", source: "typescript/biome.shared.json", languages: ["node"] },
  "tsconfig.shared.json": { mode: "managed", source: "typescript/tsconfig.shared.json", languages: ["node"] },
  "tsconfig.bundler.shared.json": { mode: "managed", source: "typescript/tsconfig.bundler.shared.json", languages: ["node"], profiles: ["workers", "astro"] },
  "standards/typescript/mutate-diff.mjs": { mode: "managed", source: "typescript/mutate-diff.mjs", languages: ["node"] },
  "biome.json": { mode: "seed", source: "typescript/stubs/biome.json", languages: ["node"] },
  "tsconfig.json": {
    mode: "seed", languages: ["node"],
    profile_sources: { node: "typescript/stubs/tsconfig.node.json", workers: "typescript/stubs/tsconfig.workers.json", astro: "typescript/stubs/tsconfig.astro.json" },
  },
  "vitest.config.ts": {
    mode: "seed", languages: ["node"],
    profile_sources: { node: "typescript/vitest.config.example.ts", workers: "typescript/vitest.config.workers.example.ts", astro: "typescript/vitest.config.example.ts" },
  },
  "stryker.config.json": { mode: "seed", source: "typescript/stryker.config.example.json", languages: ["node"] },
  "knip.json": { mode: "seed", source: "typescript/knip.json", languages: ["node"] },
  // Rust
  "deny.toml": { mode: "managed", source: "rust/deny.toml", languages: ["rust"] },
  ".config/nextest.toml": { mode: "managed", source: "rust/nextest.toml", languages: ["rust"] },
  ".cargo/mutants.toml": { mode: "managed", source: "rust/mutants.toml", languages: ["rust"] },
  "rustfmt.toml": { mode: "managed", source: "rust/rustfmt.toml", languages: ["rust"] },
  "clippy.toml": { mode: "managed", source: "rust/clippy.toml", languages: ["rust"] },
  "standards/rust/versions.toml": { mode: "managed", source: "rust/versions.toml", languages: ["rust"] },
  "standards/rust/commands.toml": { mode: "managed", source: "rust/commands.toml", languages: ["rust"] },
  "Cargo.toml": { mode: "append-if-absent", source: "rust/lints.fragment.toml", languages: ["rust"], create: false },
  // Python
  "standards/python/commands.toml": { mode: "managed", source: "python/commands.toml", languages: ["python"] },
  "standards/python/versions.toml": { mode: "managed", source: "python/versions.toml", languages: ["python"] },
  "ruff-ratchet.toml": { mode: "managed", source: "python/ruff-ratchet.pyproject.toml", languages: ["python"] },
  "scripts/unsafe-allowlist.py": { mode: "managed", source: "rust/unsafe-allowlist.py", languages: ["rust"] },
  "scripts/mutmut-diff.py": { mode: "managed", source: "python/mutmut-diff.py", languages: ["python"] },
  "pyproject.toml": { mode: "append-if-absent", source: "python/pyproject.fragment.toml", languages: ["python"], create: true },
};

test("the manifest gives every language-branch file one owner, in the mode and at the path its branch asks for", () => {
  for (const [path, want] of Object.entries(OWNED)) {
    const e = entry(path);
    assert.ok(e, `${path} is in the manifest`);
    assert.equal(e.root, "standards", `${path} is read from the standards tree`);
    for (const [k, v] of Object.entries(want)) assert.deepEqual(e[k], v, `${path}.${k}`);
  }
});

test("every source named by a standards-root entry loads from the standards tree (stand-ins where a branch is not merged)", () => {
  const { entries } = loadStandards(STD);
  assert.ok(entries.length >= Object.keys(OWNED).length);
});

test("the allow-list is exactly the manifest's paths and the lock: nothing dead, nothing extra", () => {
  assert.deepEqual([...ALLOWED_PATHS].sort(), [...new Set([...MANIFEST.files.map((f) => f.path), LOCK_PATH])].sort());
});

test("the template keeps no copy of a config the language branches own", () => {
  const files = [];
  const walk = (d) => readdirSync(d, { withFileTypes: true }).forEach((n) => (n.isDirectory() ? walk(join(d, n.name)) : files.push(join(d, n.name).slice(TEMPLATE.length + 1))));
  walk(join(TEMPLATE, "lang"));
  assert.deepEqual(files.sort(), [
    "lang/node/.github/workflows/ci.yml", "lang/node/.nvmrc",
    "lang/node/astro/src/pages/index.astro", "lang/node/astro/src/title.ts", "lang/node/astro/test/title.test.ts",
    "lang/node/gitignore", "lang/node/src/clamp.ts", "lang/node/src/index.ts", "lang/node/test/clamp.test.ts",
    "lang/node/workers/src/greeting.ts", "lang/node/workers/src/index.ts", "lang/node/workers/test/index.test.ts", "lang/node/workers/wrangler.jsonc",
    "lang/python/.github/workflows/ci.yml", "lang/python/gitignore", "lang/python/pyproject.toml", "lang/python/ratchet-baseline.json",
    "lang/python/src/template_python/__init__.py", "lang/python/src/template_python/api/__init__.py", "lang/python/src/template_python/domain/__init__.py",
    "lang/python/src/template_python/service/__init__.py", "lang/python/tests/test_clamp.py",
    "lang/rust/.github/workflows/ci.yml", "lang/rust/Cargo.toml", "lang/rust/gitignore", "lang/rust/src/lib.rs",
  ]);
  for (const forbidden of ["biome.shared.json", "biome.json", "ruff.toml", "ruff.shared.toml", "rustfmt.toml", "clippy.toml"]) {
    assert.ok(!MANIFEST.files.some((f) => f.root !== "standards" && f.source.endsWith(forbidden)), forbidden);
  }
});

test("rust-toolchain.toml is never shipped, appended or allowed: it would override the CI toolchain input", () => {
  assert.ok(!ALLOWED_PATHS.includes("rust-toolchain.toml"));
  assert.ok(!MANIFEST.files.some((f) => /rust-toolchain/.test(f.path + f.source)));
  const out = join(tmp("std-asm-"), "repo");
  assert.equal(spawnSync(process.execPath, [join(STD, "template", "assemble.mjs"), "--lang", "rust", "--out", out], { encoding: "utf8" }).status, 0);
  assert.ok(!exists(out, "rust-toolchain.toml"));
});

// ---- 2. one Biome rule set, and the pinned version written once ---------------------------------
const walkFiles = (dir, skip, out = [], base = dir) => {
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    const rel = p.slice(base.length + 1);
    if (n === ".git" || n === "node_modules" || skip(rel)) continue;
    if (lstatSync(p).isDirectory()) walkFiles(p, skip, out, base);
    else out.push(rel);
  }
  return out;
};
const filesMatching = (root, re, skip = () => false) =>
  walkFiles(root, skip).filter((rel) => re.test(readFileSync(join(root, rel), "utf8")));
const SCHEMA_URL = /biomejs\.dev\/schemas\//;
const versionRe = (v) => new RegExp(`(?<![\\d.])${v.replace(/\./g, "\\.")}(?![\\d])`);
// The sync's own tests hold pinned copies and synthetic ones on purpose; everything else is scanned.
const PINNED_COPIES = (rel) => rel.startsWith("standards/sync/test/");

test("the scanner finds a second copy of the Biome schema URL or version", () => {
  const t = tmp("std-copies-");
  put(t, "a/biome.shared.json", '{"$schema":"https://biomejs.dev/schemas/9.9.9/schema.json"}\n');
  put(t, "b/other.json", '{"$schema":"https://biomejs.dev/schemas/9.9.9/schema.json"}\n');
  assert.deepEqual(filesMatching(t, SCHEMA_URL), ["a/biome.shared.json", "b/other.json"]);
  assert.deepEqual(filesMatching(t, versionRe("9.9.9")), ["a/biome.shared.json", "b/other.json"]);
  put(t, "c/longer.json", '{"v":"19.9.9","w":"9.9.99"}\n');
  assert.ok(!filesMatching(t, versionRe("9.9.9")).includes("c/longer.json"), "a longer version is not a copy");
});

test("exactly one Biome config exists, its schema URL carries the version from versions.json, and no other file repeats either", () => {
  const version = json(STD, "typescript/versions.json").tools["@biomejs/biome"];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const shared = json(STD, "typescript/biome.shared.json");
  assert.ok(shared.$schema.includes(`/${version}/`), "the schema URL is for the pinned version");
  const own = (rel) => rel.startsWith("sync/test/");
  assert.deepEqual(filesMatching(STD, SCHEMA_URL, own), ["typescript/biome.shared.json"]);
  assert.deepEqual(filesMatching(STD, versionRe(version), own).sort(), ["typescript/biome.shared.json", "typescript/versions.json"]);
  assert.equal(json(STD, "typescript/stubs/biome.json").$schema, undefined, "the stub extends the shared file and has no schema URL of its own");
  // the whole repository, pinned fixtures aside: no copy outside the one file that ships it
  const hits = [...filesMatching(ROOT, SCHEMA_URL, PINNED_COPIES), ...filesMatching(ROOT, versionRe(version), PINNED_COPIES)];
  for (const rel of hits) assert.ok(["standards/typescript/biome.shared.json", "standards/typescript/versions.json"].includes(rel), `${rel} repeats the Biome schema URL or version`);
  assert.ok(!MANIFEST.files.some((f) => f.root !== "standards" && /biome/.test(f.source)), "the template has no Biome config of its own");
  assert.equal(entry("biome.shared.json").source, "typescript/biome.shared.json");
});

test("the Biome rule set the sync ships is the strict one, not a looser copy", () => {
  const shared = json(STD, "typescript/biome.shared.json");
  assert.equal(shared.linter.rules.style.noEnum, "error");
  assert.equal(shared.linter.rules.correctness.noUnusedVariables, "error");
});

// ---- 3. repo-type profiles --------------------------------------------------------------------------
const nodeRepo = (extra = {}) => {
  const t = makeTarget("node");
  for (const [rel, text] of Object.entries(extra)) put(t, rel, text);
  return t;
};
const planFor = (target, ...flags) => {
  const r = sync(STD, target, ...flags);
  assert.equal(r.code, 0, r.stderr);
  return r.json;
};
const source = (j, path) => j.files.find((f) => f.path === path)?.source;
const std = (rel) => readFileSync(join(STD, rel), "utf8");

test("a plain TypeScript repo gets the Node profile: Node tsconfig and Vitest stubs, no bundler base", () => {
  const j = planFor(nodeRepo());
  assert.deepEqual(j.profiles, { node: "node" });
  assert.equal(source(j, "tsconfig.json"), "typescript/stubs/tsconfig.node.json");
  assert.equal(source(j, "vitest.config.ts"), "typescript/vitest.config.example.ts");
  assert.equal(states(j)["tsconfig.bundler.shared.json"], undefined);
});

for (const file of ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
  test(`${file} makes it a Workers repo: the Workers tsconfig and Vitest stubs, with the bundler base`, () => {
    const j = planFor(nodeRepo({ [file]: "name = 'x'\n" }));
    assert.deepEqual(j.profiles, { node: "workers" });
    assert.equal(source(j, "tsconfig.json"), "typescript/stubs/tsconfig.workers.json");
    assert.equal(source(j, "vitest.config.ts"), "typescript/vitest.config.workers.example.ts");
    assert.equal(states(j)["tsconfig.bundler.shared.json"], "missing");
  });
}

for (const group of ["dependencies", "devDependencies"]) {
  test(`an astro entry in ${group} makes it an Astro repo`, () => {
    const t = tmp("std-tgt-");
    put(t, "package.json", JSON.stringify({ [group]: { astro: "7.0.0" } }));
    const j = planFor(t);
    assert.deepEqual(j.profiles, { node: "astro" });
    assert.equal(source(j, "tsconfig.json"), "typescript/stubs/tsconfig.astro.json");
    assert.equal(source(j, "vitest.config.ts"), "typescript/vitest.config.example.ts");
    assert.equal(states(j)["tsconfig.bundler.shared.json"], "missing");
  });
}

test("Astro wins over Workers when a site is both", () => {
  const t = tmp("std-tgt-");
  put(t, "package.json", JSON.stringify({ dependencies: { astro: "7.0.0" } }));
  put(t, "wrangler.jsonc", "{}\n");
  assert.deepEqual(planFor(t).profiles, { node: "astro" });
});

test("a malformed package.json, or one that only names astro in a script, is the Node profile", () => {
  const bad = tmp("std-tgt-");
  put(bad, "package.json", "{ not json");
  assert.deepEqual(planFor(bad).profiles, { node: "node" });
  const script = tmp("std-tgt-");
  put(script, "package.json", JSON.stringify({ scripts: { dev: "astro dev" }, dependencies: { "astro-icon": "1.0.0" } }));
  assert.deepEqual(planFor(script).profiles, { node: "node" });
});

test("--profile chooses the profile; an unknown one, or one no detected language has, is refused with nothing written", () => {
  const t = nodeRepo();
  assert.deepEqual(planFor(t, "--profile", "workers").profiles, { node: "workers" });
  const before = snapshot(t);
  for (const bad of ["nope", "../x", ""]) {
    const r = run(["--standards", STD, "--target", t, "--write", "--profile", bad]);
    assert.equal(r.code, 2, bad);
    assert.match(r.stderr, /profile/);
  }
  assert.equal(run(["--standards", STD, "--target", makeTarget("python"), "--write", "--profile", "workers"]).code, 2, "no Python profile is named workers");
  assert.deepEqual(snapshot(t), before);
});

test("the profile's stubs are what lands in the repo, seeds are never overwritten, managed files are tracked", () => {
  for (const [profile, tsconfig, vitest] of [
    ["node", "typescript/stubs/tsconfig.node.json", "typescript/vitest.config.example.ts"],
    ["workers", "typescript/stubs/tsconfig.workers.json", "typescript/vitest.config.workers.example.ts"],
    ["astro", "typescript/stubs/tsconfig.astro.json", "typescript/vitest.config.example.ts"],
  ]) {
    const t = nodeRepo();
    const w = sync(STD, t, "--write", "--profile", profile);
    assert.equal(w.code, 0, w.stderr);
    assert.equal(read(t, "tsconfig.json"), std(tsconfig), profile);
    assert.equal(read(t, "vitest.config.ts"), std(vitest), profile);
    assert.equal(read(t, "biome.json"), std("typescript/stubs/biome.json"));
    assert.equal(read(t, "biome.shared.json"), std("typescript/biome.shared.json"));
    assert.equal(read(t, "tsconfig.shared.json"), std("typescript/tsconfig.shared.json"));
    assert.equal(read(t, "standards/typescript/mutate-diff.mjs"), std("typescript/mutate-diff.mjs"));
    assert.equal(exists(t, "tsconfig.bundler.shared.json"), profile !== "node", profile);
    const lock = json(t, LOCK_PATH);
    assert.deepEqual(lock.profiles, { node: profile });
    for (const seed of ["tsconfig.json", "biome.json", "vitest.config.ts", "stryker.config.json", "knip.json"]) assert.ok(!(seed in lock.files), `${seed} is a seed`);
    assert.ok("tsconfig.shared.json" in lock.files);
    assert.equal(sync(STD, t, "--check").code, 0, `${profile}: in sync after a write`);
    // a repo edit of a seed survives, and is not drift
    put(t, "tsconfig.json", '{"extends":"./mine.json"}\n');
    assert.equal(sync(STD, t, "--write").code, 0);
    assert.equal(read(t, "tsconfig.json"), '{"extends":"./mine.json"}\n');
    // an edit of a managed file is drift
    put(t, "tsconfig.shared.json", "{}\n");
    assert.equal(states(sync(STD, t, "--check").json)["tsconfig.shared.json"], "locally-edited");
  }
});

test("the lock remembers the profile, so a repo that lost its detection marker keeps it; --profile node overrides", () => {
  const t = nodeRepo({ "wrangler.jsonc": "{}\n" });
  assert.equal(sync(STD, t, "--write").code, 0);
  assert.equal(read(t, "tsconfig.bundler.shared.json"), std("typescript/tsconfig.bundler.shared.json"));
  const moved = tmp("std-tgt-");
  for (const [rel, h] of Object.entries(snapshot(t))) if (h !== "symlink") put(moved, rel, readFileSync(join(t, rel)));
  writeFileSync(join(moved, "wrangler.jsonc"), "{}\n");
  assert.equal(run(["--standards", STD, "--target", moved, "--check"]).code, 0);
  const noMarker = tmp("std-tgt-");
  for (const [rel, h] of Object.entries(snapshot(moved))) if (rel !== "wrangler.jsonc" && h !== "symlink") put(noMarker, rel, readFileSync(join(moved, rel)));
  assert.deepEqual(planFor(noMarker).profiles, { node: "workers" });
  assert.equal(sync(STD, noMarker, "--check").code, 0);
  assert.deepEqual(planFor(noMarker, "--profile", "node").profiles, { node: "node" });
});

test("a hand-edited lock cannot name a profile the manifest does not have", () => {
  const t = nodeRepo();
  assert.equal(sync(STD, t, "--write").code, 0);
  const lock = json(t, LOCK_PATH);
  lock.profiles = { node: "../../etc" };
  put(t, LOCK_PATH, JSON.stringify(lock));
  const r = run(["--standards", STD, "--target", t, "--check"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /profile/);
});

test("rust repos have no profiles, and the manifest rejects a profile it cannot place", () => {
  assert.deepEqual(planFor(makeTarget("rust")).profiles, {});
  assert.deepEqual(planFor(makeTarget("python")).profiles, { python: "plain" });
  for (const bad of [
    { profiles: ["nope"] },
    { profiles: ["workers"], languages: ["node", "python"] },
    { profile_sources: { node: "typescript/stubs/biome.json", nope: "typescript/stubs/biome.json" } },
    { profile_sources: { node: "typescript/stubs/biome.json" }, source: "typescript/stubs/biome.json" },
    { profile_sources: { node: "../README.md" } },
  ]) {
    const copy = copyTree(STD, tmp("std-bad-"));
    rewriteManifest(copy, (m) => Object.assign(m.files.find((f) => f.path === "tsconfig.bundler.shared.json"), bad));
    const r = run(["--standards", copy, "--target", makeTarget("node")]);
    assert.equal(r.code, 2, JSON.stringify(bad));
    assert.match(r.stderr, /profile|escapes|source/i, JSON.stringify(bad));
  }
});

test("the process runner goes only to a python repository that opts in, and stays managed once it has it", () => {
  const runner = "tankster_exec/__init__.py";
  const plain = makeTarget("python");
  assert.equal(run(["--standards", STD, "--target", plain, "--write"]).code, 0);
  assert.equal(existsSync(join(plain, runner)), false);

  const chosen = makeTarget("python");
  assert.equal(run(["--standards", STD, "--target", chosen, "--profile", "exec", "--write"]).code, 0);
  assert.equal(readFileSync(join(chosen, runner), "utf8"), readFileSync(join(STD, "python/tankster_exec.py"), "utf8"));
  assert.deepEqual(planFor(chosen).profiles, { python: "exec" });
});

/** Python 3.11+ reads TOML. Without it the check cannot run: a loud skip here, a failure under REQUIRE_HEADS. */
function haveTomllib(ctx) {
  if (spawnSync("python3", ["-c", "import tomllib"]).status === 0) return true;
  if (process.env.REQUIRE_HEADS) assert.fail("python3 with tomllib (3.11 or later) is required to check the appended TOML");
  ctx.skip("python3 with tomllib (3.11 or later) is not available, so the appended TOML was not parsed");
  return false;
}

function copyTree(from, into) {
  cpSync(from, into, { recursive: true });
  return into;
}

// ---- 4. the append-if-absent mode --------------------------------------------------------------------
const markerLine = new RegExp(`^# ${MARKER} v[0-9a-f]{12}$`, "m");

test("append: the fragment goes on the end after a marker; every byte already there is untouched", () => {
  const s = appendStd();
  const t = cargoRepo();
  const dry = cargoState(t, s);
  assert.equal(dry.state.state, "append-pending");
  assert.equal(read(t, "Cargo.toml"), CARGO, "a dry run writes nothing");
  assert.equal(cargoState(t, s, "--check").code, 1, "pending is drift");
  const w = cargoState(t, s, "--write");
  assert.equal(w.code, 0, w.stderr);
  const after = read(t, "Cargo.toml");
  assert.ok(after.startsWith(CARGO), "the existing text is a byte-for-byte prefix");
  assert.match(after, markerLine);
  assert.ok(after.includes(FRAGMENT.trim()), "the fragment is there in full");
  assert.ok(after.endsWith("\n"));
  assert.ok(w.json.changed.includes("Cargo.toml"));
});

test("append: running it again changes nothing, and --check is clean (idempotent)", () => {
  const s = appendStd();
  const t = cargoRepo();
  assert.equal(sync(s, t, "--write").code, 0);
  const once = snapshot(t);
  for (let i = 0; i < 3; i++) {
    const again = cargoState(t, s, "--write");
    assert.equal(again.state.state, "ok");
    assert.deepEqual(again.json.changed, []);
    assert.deepEqual(snapshot(t), once);
  }
  assert.equal(sync(s, t, "--check").code, 0);
  assert.equal([...read(t, "Cargo.toml").matchAll(new RegExp(`^# ${MARKER} v[0-9a-f]{12}$`, "gm"))].length, 1, "one marker");
});

test("append: a file with no final newline gets one before the block, and an empty file just gets the block", () => {
  const s = appendStd();
  const t = cargoRepo('[package]\nname = "x"');
  assert.equal(sync(s, t, "--write").code, 0);
  assert.ok(read(t, "Cargo.toml").startsWith('[package]\nname = "x"\n'));
  const empty = cargoRepo("");
  assert.equal(sync(s, empty, "--write").code, 0);
  assert.match(read(empty, "Cargo.toml"), new RegExp(`^# ${MARKER} v[0-9a-f]{12}\\n`));
});

const CONFLICTS = {
  "a header": '[workspace.lints]\nrust = { unsafe_code = "warn" }\n',
  "a sub-table": '[workspace.lints.clippy]\nunwrap_used = "warn"\n',
  "a quoted header": '[ workspace . "lints" . rust ]\nunsafe_code = "warn"\n',
  "a dotted key at the top": { top: 'workspace.lints.rust.unsafe_code = "warn"\n' },
  "a key in [workspace]": '[workspace]\nmembers = ["a"]\nlints = { rust = { unsafe_code = "warn" } }\n',
  "a dotted key in [workspace]": '[workspace]\nlints.rust.unsafe_code = "warn"\n',
};
for (const [what, text] of Object.entries(CONFLICTS)) {
  test(`append: ${what} for [workspace.lints] makes it blocked, and nothing is changed`, () => {
    const s = appendStd();
    const original = typeof text === "object" ? text.top + "\n" + CARGO : CARGO + "\n" + text;
    const t = cargoRepo(original);
    const check = cargoState(t, s, "--check");
    assert.equal(check.state.state, "blocked");
    assert.match(check.state.detail, /workspace\.lints/);
    assert.equal(check.code, 1);
    const w = cargoState(t, s, "--write");
    assert.equal(w.state.state, "blocked");
    assert.equal(w.code, 3, "a person is needed");
    assert.ok(exists(t, LOCK_PATH), "other files are still written");
    assert.equal(read(t, "Cargo.toml"), original, "the file is exactly as it was");
    assert.deepEqual(w.json.changed.includes("Cargo.toml"), false);
  });
}

test("append: text that only looks like the table is not a conflict", () => {
  const s = appendStd();
  const lookalikes = [
    '# [workspace.lints]\n[package]\nname = "x"\n',
    '[package]\nname = "x"\ndescription = """\n[workspace.lints]\n"""\n',
    '[package]\nname = "x"\n[lints]\nworkspace = true\n',
    '[package]\nname = "x"\n[lints.clippy]\npedantic = "warn"\n',
    '[workspace]\nmembers = ["a"]\n[workspace.dependencies]\nserde = "1"\n[workspace.package]\nedition = "2024"\n',
    '[package]\nname = "workspace.lints"\n',
  ];
  for (const text of lookalikes) {
    const t = cargoRepo(text);
    assert.equal(cargoState(t, s).state.state, "append-pending", text);
  }
});

test("append: once the marker is there the block is ours, so the lint tables it added are not a conflict", () => {
  const s = appendStd();
  const t = cargoRepo();
  assert.equal(sync(s, t, "--write").code, 0);
  assert.match(read(t, "Cargo.toml"), /\[workspace\.lints\.rust\]/);
  assert.equal(cargoState(t, s, "--check").state.state, "ok");
});

test("append: a repo that edits the appended block is told so (blocked), and the edit is never rewritten", () => {
  const s = appendStd();
  const t = cargoRepo();
  assert.equal(sync(s, t, "--write").code, 0);
  const edited = read(t, "Cargo.toml").replace('unsafe_code = "deny"', 'unsafe_code = "warn"');
  assert.notEqual(edited, read(t, "Cargo.toml"), "the edit touches the block");
  put(t, "Cargo.toml", edited);
  assert.equal(sync(s, t, "--write").code, 3);
  assert.equal(read(t, "Cargo.toml"), edited);
  assert.equal(cargoState(t, s, "--check").state.state, "blocked");
});

test("append: a missing file is created only when the manifest says create, and never for Cargo.toml's rule", () => {
  const noCreate = appendStd();
  const t = tmp("std-tgt-");
  const r = sync(noCreate, t, "--lang", "rust", "--write");
  assert.equal(r.code, 3);
  assert.equal(r.json.files.find((f) => f.path === "Cargo.toml").state, "blocked");
  assert.match(r.json.files.find((f) => f.path === "Cargo.toml").detail, /missing|absent|not exist/i);
  assert.ok(!exists(t, "Cargo.toml"));
  const create = appendStd({ create: true });
  const w = sync(create, t, "--lang", "rust", "--write");
  assert.equal(w.code, 0);
  assert.match(read(t, "Cargo.toml"), new RegExp(`^# ${MARKER} v[0-9a-f]{12}\\n`));
  assert.equal(sync(create, t, "--lang", "rust", "--check").code, 0);
});

test("append: it is not tracked in the lock, never deletes, and a lock entry for it is an orphan, not a hash", () => {
  const s = appendStd();
  const t = cargoRepo();
  sync(s, t, "--write");
  assert.ok(!("Cargo.toml" in json(t, LOCK_PATH).files));
  rewriteManifest(s, (m) => (m.files = m.files.filter((f) => f.path !== "Cargo.toml")));
  const r = sync(s, t, "--write");
  assert.equal(r.code, 0);
  assert.ok(exists(t, "Cargo.toml"), "dropping the entry never removes the file");
});

test("append: it refuses a symlinked target, and writes only inside the allow-list", () => {
  const s = appendStd();
  const t = tmp("std-tgt-");
  const real = join(tmp("std-out-"), "Cargo.toml");
  writeFileSync(real, CARGO);
  symlinkSync(real, join(t, "Cargo.toml"));
  const r = run(["--standards", s, "--target", t, "--lang", "rust", "--write"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /symlink/);
  assert.equal(readFileSync(real, "utf8"), CARGO);
  const bad = appendStd();
  rewriteManifest(bad, (m) => (m.files.find((f) => f.mode === "append-if-absent").path = "src/main.rs"));
  assert.equal(run(["--standards", bad, "--target", cargoRepo()]).code, 2);
});

test("append: the manifest must give a marker comment, a known conflict list and a boolean create", () => {
  for (const over of [
    { marker: undefined },
    { marker: "" },
    { marker: "two\nlines" },
    { marker: "no prefix" },
    { create: "yes" },
    { conflict_tables: "workspace.lints" },
    { conflict_tables: ["a b"] },
    { conflict_files: ["../x"] },
    { conflict_files: ["/etc/passwd"] },
  ]) {
    const r = run(["--standards", appendStd(over), "--target", cargoRepo()]);
    assert.equal(r.code, 2, JSON.stringify(over));
    assert.match(r.stderr, /marker|create|conflict/, JSON.stringify(over));
  }
  const withMarkerOnSeed = makeStandards();
  rewriteManifest(withMarkerOnSeed, (m) => (m.files.find((f) => f.mode === "seed").marker = MARKER));
  assert.equal(run(["--standards", withMarkerOnSeed, "--target", makeTarget("node")]).code, 2, "a marker belongs to the append mode only");
});

test("append: conflict files shadow the block, so a repo that has one is blocked", () => {
  const s = appendStd({ conflict_files: ["clippy-shadow.toml"] });
  const t = cargoRepo();
  put(t, "clippy-shadow.toml", "x = 1\n");
  const r = cargoState(t, s);
  assert.equal(r.state.state, "blocked");
  assert.match(r.state.detail, /clippy-shadow\.toml/);
});

test("append: the real Rust entry appends valid TOML that cargo accepts next to a package", (ctx) => {
  const t = cargoRepo(CARGO + "\n[lints]\nworkspace = true\n");
  assert.equal(run(["--standards", STD, "--target", t, "--write"]).code, 0);
  const text = read(t, "Cargo.toml");
  assert.ok(text.startsWith(CARGO));
  if (!haveTomllib(ctx)) return;
  const py = spawnSync("python3", ["-c", "import sys,tomllib;d=tomllib.loads(sys.stdin.read());print(d['workspace']['lints']['clippy']['unwrap_used'], d['package']['name'], d['lints']['workspace'])"], { input: text, encoding: "utf8" });
  assert.equal(py.stdout.trim(), "deny x True", py.stderr);
  if (spawnSync("cargo", ["--version"]).status !== 0) {
    if (process.env.REQUIRE_HEADS) assert.fail("cargo is required to check the appended manifest");
    return;
  }
  put(t, "src/lib.rs", "");
  const m = spawnSync("cargo", ["metadata", "--offline", "--no-deps", "--format-version", "1"], { cwd: t, encoding: "utf8" });
  assert.ok(m.status === 0 || /offline|network|index|registry/i.test(m.stderr), m.stderr);
});

// Python: the pyproject fragment
const PYPROJECT = '[project]\nname = "x"\nversion = "0.1.0"\n\n[tool.black]\nline-length = 88\n';
const pyState = (t, ...flags) => {
  const r = sync(STD, t, ...flags);
  return { ...r, state: r.json?.files.find((f) => f.path === "pyproject.toml") };
};
const pyRepo = (text = PYPROJECT, extra = {}) => {
  const t = tmp("std-tgt-");
  put(t, "pyproject.toml", text);
  for (const [rel, c] of Object.entries(extra)) put(t, rel, c);
  return t;
};

test("python: the pyproject fragment is appended once after the repo's own tables", (ctx) => {
  const t = pyRepo();
  const w = pyState(t, "--write");
  assert.equal(w.code, 0, w.stderr);
  const text = read(t, "pyproject.toml");
  assert.ok(text.startsWith(PYPROJECT));
  assert.match(text, /^# tankster-standards: python tools v[0-9a-f]{12}$/m);
  if (!haveTomllib(ctx)) return;
  const py = spawnSync("python3", ["-c", "import sys,tomllib;d=tomllib.loads(sys.stdin.read());print(d['tool']['ruff']['line-length'], d['tool']['mypy']['strict'], d['tool']['black']['line-length'], d['project']['name'])"], { input: text, encoding: "utf8" });
  assert.equal(py.stdout.trim(), "100 True 88 x", py.stderr);
  const once = snapshot(t);
  assert.equal(pyState(t, "--write").state.state, "ok");
  assert.deepEqual(snapshot(t), once);
  assert.equal(sync(STD, t, "--check").code, 0);
});

for (const table of ["tool.ruff", "tool.ruff.lint", "tool.mypy", "tool.pytest.ini_options", "tool.pytest", "tool.coverage.run", "tool.mutmut"]) {
  test(`python: an existing [${table}] table blocks the append`, () => {
    const original = `${PYPROJECT}\n[${table}]\nx = 1\n`;
    const t = pyRepo(original);
    const r = pyState(t, "--write");
    assert.equal(r.state.state, "blocked");
    assert.match(r.state.detail, new RegExp(table.split(".").slice(0, 2).join("\\.")));
    assert.equal(read(t, "pyproject.toml"), original);
  });
}

for (const file of ["ruff.toml", ".ruff.toml", "mypy.ini", "pytest.ini", ".coveragerc"]) {
  test(`python: a repo's own ${file} would shadow the fragment, so the append is blocked`, () => {
    const t = pyRepo(PYPROJECT, { [file]: "[x]\n" });
    const r = pyState(t, "--write");
    assert.equal(r.state.state, "blocked");
    assert.ok(r.state.detail.includes(file));
    assert.equal(read(t, "pyproject.toml"), PYPROJECT);
  });
}

test("python: a repo with no pyproject.toml gets one holding only the tool tables", () => {
  const t = tmp("std-tgt-");
  put(t, "requirements.txt", "requests\n");
  const w = pyState(t, "--write");
  assert.equal(w.code, 0, w.stderr);
  const text = read(t, "pyproject.toml");
  assert.match(text, /^# tankster-standards: python tools v[0-9a-f]{12}\n/);
  assert.doesNotMatch(text, /^\[project\]/m);
  assert.equal(sync(STD, t, "--check").code, 0);
});

test("python: the diff-mutation wrapper lands where the check script and the python README look; no test file is ever synced", () => {
  const t = pyRepo();
  assert.equal(sync(STD, t, "--write").code, 0);
  assert.equal(read(t, "scripts/mutmut-diff.py"), std("python/mutmut-diff.py"));
  assert.ok("scripts/mutmut-diff.py" in json(t, LOCK_PATH).files);
  assert.ok(!exists(t, "tests/test_properties.py"), "the property test is for new repositories (the template layout), not a sync seed");
});

test("rust: the baseline configs land at the paths cargo, nextest and the check script read", () => {
  const t = cargoRepo();
  assert.equal(sync(STD, t, "--write").code, 0);
  for (const [path, src] of [
    ["deny.toml", "rust/deny.toml"], [".config/nextest.toml", "rust/nextest.toml"], [".cargo/mutants.toml", "rust/mutants.toml"],
    ["rustfmt.toml", "rust/rustfmt.toml"], ["clippy.toml", "rust/clippy.toml"],
    ["standards/rust/versions.toml", "rust/versions.toml"], ["standards/rust/commands.toml", "rust/commands.toml"],
  ]) assert.equal(read(t, path), std(src), path);
  assert.ok(!exists(t, "rust-toolchain.toml"));
  const lock = json(t, LOCK_PATH);
  for (const p of [".config/nextest.toml", ".cargo/mutants.toml", "deny.toml", "standards/rust/versions.toml"]) assert.ok(p in lock.files, p);
  assert.ok(!("Cargo.toml" in lock.files));
  assert.equal(sync(STD, t, "--check").code, 0);
});

test("a repository's own ESLint or dependency-cruiser config is kept: the lint seeds are not written beside it", () => {
  for (const [own, seed] of [["eslint.config.js", "eslint.config.mjs"], [".eslintrc.json", "eslint.config.mjs"], [".dependency-cruiser.cjs", ".dependency-cruiser.mjs"]]) {
    const t = nodeRepo({ [own]: "{}\n" });
    const r = sync(STD, t, "--write");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.files.find((f) => f.path === seed).state, "seed-equivalent", own);
    assert.ok(!exists(t, seed), `${seed} beside ${own}`);
  }
});

// ---- 5. the template CI callers --------------------------------------------------------------------
const ciText = (lang) => read(TEMPLATE, `lang/${lang}/.github/workflows/ci.yml`);

test("the Rust caller reads the toolchain from versions.toml in a repo-owned job and passes it on; it never says stable or repeats the channel", () => {
  const y = ciText("rust");
  assert.doesNotMatch(y, /toolchain:\s*stable/);
  assert.match(y, /toolchain:\s*\$\{\{\s*needs\.toolchain\.outputs\.channel\s*\}\}/);
  assert.match(y, /^  toolchain:\n/m);
  assert.match(y, /standards\/rust\/versions\.toml/);
  assert.match(y, /needs:\s*toolchain/);
  assert.match(y, /needs:\s*\[toolchain,\s*ci,\s*security,\s*workflows-lint\]/);
  const versions = readFileSync(join(STD, "rust/versions.toml"), "utf8");
  const channel = /^channel\s*=\s*"([^"]+)"/m.exec(versions)[1];
  assert.ok(!y.includes(channel), "the pinned channel is written in versions.toml only");
  for (const c of /components\s*=\s*\[([^\]]*)\]/.exec(versions)[1].match(/[\w-]+/g)) assert.ok(!y.includes(c), `${c} is named in versions.toml only`);
});

/** The `run:` script of the step with the given id, taken from a workflow file as text. */
function stepScript(yaml, id) {
  const lines = yaml.split("\n");
  const at = lines.findIndex((l) => new RegExp(`^\\s*(- )?id:\\s*${id}\\s*$`).test(l));
  assert.ok(at >= 0, `step ${id}`);
  const runAt = lines.findIndex((l, i) => i > at && /^\s*run:\s*\|\s*$/.test(l));
  assert.ok(runAt > at);
  const indent = /^\s*/.exec(lines[runAt + 1])[0].length;
  const out = [];
  for (let i = runAt + 1; i < lines.length && (lines[i].trim() === "" || /^\s*/.exec(lines[i])[0].length >= indent); i++) out.push(lines[i].slice(indent));
  return out.join("\n");
}

test("the toolchain step reads the channel from versions.toml and refuses anything that is not a version", () => {
  const script = stepScript(ciText("rust"), "read");
  const exec = (versionsToml) => {
    const dir = tmp("std-ci-");
    put(dir, "standards/rust/versions.toml", versionsToml);
    const out = join(dir, "out");
    writeFileSync(out, "");
    const r = spawnSync("sh", ["-c", script], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: out }, encoding: "utf8" });
    return { code: r.status, out: readFileSync(out, "utf8") };
  };
  const real = readFileSync(join(STD, "rust/versions.toml"), "utf8");
  const want = /^channel\s*=\s*"([^"]+)"/m.exec(real)[1];
  assert.deepEqual(exec(real), { code: 0, out: `channel=${want}\n` });
  assert.equal(exec('[toolchain]\nchannel = "1.2.3"\n[tools]\nchannel = "9.9.9"\n').out, "channel=1.2.3\n", "only the [toolchain] table counts");
  assert.equal(exec('[tools]\nchannel = "9.9.9"\n').code, 1, "no channel in [toolchain]");
  assert.equal(exec("").code, 1);
  for (const bad of ["stable", "1.2.3\\nx=y", "$(id)", "1.2.3 --evil", "nightly-2026-01-01"]) {
    const r = exec(`[toolchain]\nchannel = "${bad}"\n`);
    assert.equal(r.code, 1, bad);
    assert.equal(r.out, "", `${bad}: nothing is written to the job output`);
  }
});

test("a step in a template caller may only be the pinned checkout; every job-level call is an org workflow at @v1", () => {
  for (const lang of ["node", "python", "rust"]) {
    const y = ciText(lang);
    for (const m of y.matchAll(/^    uses:\s*(\S+)\s*$/gm)) assert.match(m[1], /^TanksterAI\/\.github\/\.github\/workflows\/[a-z-]+\.yml@v1$/, `${lang}: ${m[1]}`);
    for (const m of y.matchAll(/^\s+- uses:\s*(.*)$/gm)) assert.match(m[1], /^actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${lang}: step ${m[1]}`);
    assert.equal([...y.matchAll(/uses:/g)].length, [...y.matchAll(/^    uses:/gm)].length + [...y.matchAll(/^\s+- uses:/gm)].length, `${lang}: every uses is one of the two shapes`);
  }
});

test("the Node caller runs only stages whose scripts the TypeScript baseline requires, and passes no build command unless it does", () => {
  const required = json(STD, "typescript/package-scripts.json").required;
  const nodeCi = readFileSync(join(ROOT, ".github/workflows/node-ci.yml"), "utf8");
  const caller = ciText("node");
  let used = 0;
  for (const stage of ["lint", "typecheck", "test", "build"]) {
    const def = new RegExp(`^      ${stage}:\\n(?:        .*\\n)*?        default:\\s*(.*)$`, "m").exec(nodeCi)?.[1].trim() ?? "";
    const over = new RegExp(`^      ${stage}:\\s*(.*)$`, "m").exec(caller)?.[1];
    const command = (over !== undefined ? over.replace(/^"(.*)"$/, "$1") : def).trim();
    if (command === "") continue;
    used++;
    const name = /^npm (?:run )?([\w:-]+)/.exec(command)?.[1];
    assert.ok(name && required.includes(name), `the ${stage} stage runs "${command}", which the baseline does not require`);
  }
  assert.ok(used >= 3, "lint, typecheck and test run");
  if (!required.includes("build")) assert.match(caller, /^      build:\s*""\s*$/m, "an empty build command skips a stage the baseline does not require");
});

test("lint:fast and lint:typed are optional scripts: never required, never passed by the template caller", () => {
  const required = json(STD, "typescript/package-scripts.json").required;
  for (const name of ["lint:fast", "lint:typed"]) {
    assert.ok(!required.includes(name), name);
    assert.ok(!ciText("node").includes(name), name);
  }
});

test("the template says where the required scripts live instead of listing them", () => {
  const required = json(STD, "typescript/package-scripts.json").required;
  for (const [name, text] of [["README", read(TEMPLATE, "README.md")], ["node ci.yml", ciText("node")]]) {
    for (const line of text.split("\n").filter((l) => /npm scripts?|package scripts?/i.test(l))) {
      assert.deepEqual(required.filter((r) => line.includes(`\`${r}\``) || new RegExp(`\\b${r}\\b[,:]`).test(line)), [], `${name}: ${line}`);
    }
  }
  assert.match(read(TEMPLATE, "README.md"), /package-scripts\.json/);
});

test("no markdown repeats the Rust channel or components; coverage's extra component is pointed to, not named", () => {
  const versions = readFileSync(join(STD, "rust/versions.toml"), "utf8");
  const values = [/^channel\s*=\s*"([^"]+)"/m.exec(versions)[1], ...(/components\s*=\s*\[([^\]]*)\]/.exec(versions)[1].match(/[\w-]+/g) ?? [])];
  const md = [...walkFiles(join(ROOT, "standards"), (rel) => rel.includes("fixtures")).filter((f) => f.endsWith(".md")).map((f) => join("standards", f)), ...walkFiles(join(ROOT, "docs"), () => false).filter((f) => f.endsWith(".md")).map((f) => join("docs", f))];
  assert.ok(md.filter(isOwnDoc).length >= 3, "the sync and template documents are checked");
  for (const f of md.filter(isOwnDoc)) for (const v of values) assert.ok(!readFileSync(join(ROOT, f), "utf8").includes(v), `${f} repeats ${v}`);
  const readme = read(TEMPLATE, "README.md");
  assert.match(readme, /coverage[^\n]*component|component[^\n]*coverage/i);
  assert.match(readme, /versions\.toml/);
});

// ---- 6. the assembler ------------------------------------------------------------------------------
const assemble = (std2, ...args) => {
  const out = join(tmp("std-asm-"), "repo");
  const r = spawnSync(process.execPath, [join(std2, "template", "assemble.mjs"), ...args, "--out", out], { encoding: "utf8" });
  return { ...r, out };
};
const fragmentFor = (profile) => JSON.parse(spawnSync(process.execPath, [join(STD, "typescript/package-fragment.mjs"), profile], { encoding: "utf8" }).stdout);

for (const profile of ["node", "workers", "astro"]) {
  test(`assemble --lang node --profile ${profile}: package.json is the baseline fragment for that repo type, and the repo starts in sync`, () => {
    const a = assemble(STD, "--lang", "node", "--profile", profile);
    assert.equal(a.status, 0, a.stderr);
    const pkg = json(a.out, "package.json");
    const frag = fragmentFor(profile);
    assert.deepEqual(pkg.scripts, frag.scripts);
    assert.deepEqual(pkg.devDependencies, frag.devDependencies);
    assert.equal(pkg.type, "module");
    assert.equal(pkg.private, true);
    const required = json(STD, "typescript/package-scripts.json").required;
    for (const name of required) assert.equal(typeof pkg.scripts[name], "string", name);
    assert.equal("build" in pkg.scripts, required.includes("build") || "build" in frag.scripts);
    assert.equal(read(a.out, "tsconfig.json"), std(`typescript/stubs/tsconfig.${profile}.json`));
    assert.deepEqual(json(a.out, LOCK_PATH).profiles, { node: profile });
    assert.equal(run(["--standards", STD, "--target", a.out, "--check", "--json"]).code, 0, `${profile} is in sync with no flag: the lock remembers the profile`);
    assert.equal(exists(a.out, "tsconfig.bundler.shared.json"), profile !== "node");
  });
}

test("assemble: --profile defaults to node, and an unknown one, or one for a language without profiles, exits 2 without writing", () => {
  assert.deepEqual(json(assemble(STD, "--lang", "node").out, LOCK_PATH).profiles, { node: "node" });
  for (const args of [["--lang", "node", "--profile", "nope"], ["--lang", "rust", "--profile", "workers"], ["--lang", "python", "--profile", "astro"]]) {
    const a = assemble(STD, ...args);
    assert.equal(a.status, 2, args.join(" "));
    assert.ok(!exists(a.out, "package.json") && !exists(a.out, LOCK_PATH));
  }
});

test("assemble: a missing fragment script, not a stale package.json, is the loud failure", () => {
  const s = tmp("std-nofrag-");
  copyTree(STD, s);
  spawnSync("rm", ["-f", join(s, "typescript/package-fragment.mjs")]);
  const a = assemble(s, "--lang", "node");
  assert.equal(a.status, 2);
  assert.match(a.stderr, /package-fragment\.mjs/);
});

test("assemble: Rust and Python templates are in sync, hold the appended tables and no Rust toolchain file", () => {
  const rust = assemble(STD, "--lang", "rust");
  assert.equal(rust.status, 0, rust.stderr);
  assert.match(read(rust.out, "Cargo.toml"), /^# tankster-standards: rust lints v[0-9a-f]{12}$/m);
  assert.match(read(rust.out, "Cargo.toml"), /^\[lints\]\nworkspace = true$/m, "the crate inherits the workspace lints");
  assert.ok(exists(rust.out, "standards/rust/versions.toml") && exists(rust.out, "deny.toml"));
  assert.ok(!exists(rust.out, "rust-toolchain.toml"));
  assert.equal(run(["--standards", STD, "--target", rust.out, "--lang", "rust", "--check"]).code, 0);
  const py = assemble(STD, "--lang", "python");
  assert.equal(py.status, 0, py.stderr);
  assert.match(read(py.out, "pyproject.toml"), /^# tankster-standards: python tools v[0-9a-f]{12}$/m);
  assert.ok(!exists(py.out, "ruff.toml"));
  assert.equal(run(["--standards", STD, "--target", py.out, "--lang", "python", "--check"]).code, 0);
});

test("lefthook has one owner and the node template carries no hook commands of its own", () => {
  assert.equal(MANIFEST.files.filter((f) => f.path === "lefthook.yml").length, 1);
  const a = assemble(STD, "--lang", "node");
  assert.equal(read(a.out, "lefthook.yml"), readFileSync(join(FIXTURES, "check/lefthook.yml"), "utf8"));
  const pkg = json(a.out, "package.json");
  for (const k of Object.keys(pkg.scripts)) assert.ok(!/lefthook|husky/.test(k + pkg.scripts[k]), k);
  assert.ok(!pkg.devDependencies.husky && !("lint-staged" in pkg) && !pkg.devDependencies["lint-staged"]);
  assert.ok(!exists(a.out, ".husky") && !exists(a.out, "lint-staged.config.js"));
  assert.equal(pkg.lefthook, undefined);
});

// ---- 7. the branch heads -----------------------------------------------------------------------------
const HEADS = headsTree();
assertHeadsWhenRequired(HEADS);

test(`the managed and seed sources exist on the branch heads that ship them (built from ${HEADS.from})`, () => {
  assert.deepEqual(HEADS.missing, [], "a branch head no longer has a file the manifest copies from it");
  const { entries } = loadStandards(HEADS.dir);
  assert.ok(entries.length >= Object.keys(OWNED).length);
});

test("on the heads: every language and profile syncs clean, the lock remembers it, and nothing is blocked", () => {
  for (const [kind, flags] of [["node", []], ["node", ["--profile", "workers"]], ["node", ["--profile", "astro"]], ["python", []], ["rust", []]]) {
    const t = makeTarget(kind);
    const w = sync(HEADS.dir, t, "--write", ...flags);
    assert.equal(w.code, 0, `${kind} ${flags}: ${w.stderr}`);
    const c = sync(HEADS.dir, t, "--check");
    assert.equal(c.code, 0, `${kind} ${flags}: ${JSON.stringify(c.json?.files.filter((f) => !["ok", "seed-present"].includes(f.state)))}`);
    assert.ok(!c.json.files.some((f) => f.state === "blocked"));
  }
});

test("on the heads: the Biome schema URL is unique and matches versions.json, and the seed quality.json validates against the check schema", () => {
  const version = json(HEADS.dir, "typescript/versions.json").tools["@biomejs/biome"];
  assert.ok(json(HEADS.dir, "typescript/biome.shared.json").$schema.includes(`/${version}/`));
  assert.deepEqual(filesMatching(HEADS.dir, SCHEMA_URL), ["typescript/biome.shared.json"]);
  const schema = json(HEADS.dir, "check/quality.schema.json");
  const seed = json(TEMPLATE, "common/quality.json");
  const bad = [];
  for (const k of Object.keys(seed)) if (!(k in schema.properties)) bad.push(`${k} is not in the schema`);
  for (const k of schema.required ?? []) if (!(k in seed)) bad.push(`${k} is required`);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(bad, []);
  assert.equal(seed.version, schema.properties.version.const);
  for (const [k, v] of Object.entries(seed)) {
    const p = schema.properties[k];
    if (p.enum) assert.ok(p.enum.includes(v), `${k}: ${v}`);
    if (p.type === "boolean") assert.equal(typeof v, "boolean", k);
    if (p.type === "string") assert.equal(typeof v, "string", k);
  }
});

test("on the heads: the check script's python wrapper path and the rust command files are where the manifest puts them", () => {
  const check = readFileSync(join(HEADS.dir, "check/check.mjs"), "utf8");
  // The script may build the path from the name, so ask for the name and that it looks in the repository's scripts/.
  if (HEADS.from === "heads") {
    assert.match(check, /mutmut-diff\.py/);
    assert.match(check, /\.\/scripts\/(\$\{name\}|mutmut-diff\.py)/);
  }
  assert.match(check, /standards\/rust\/commands\.toml/, "the check script reads the Rust command files next to itself");
  for (const rel of ["rust/commands.toml", "rust/versions.toml"]) {
    const t2 = makeTarget("rust");
    assert.equal(sync(HEADS.dir, t2, "--write").code, 0);
    assert.deepEqual(readFileSync(join(t2, "standards", rel)), readFileSync(join(HEADS.dir, rel)), `${rel} is shipped byte for byte`);
  }
  for (const rel of ["rust/commands.toml", "rust/versions.toml"]) assert.ok(exists(HEADS.dir, rel), rel);
  assert.equal(entry("standards/rust/commands.toml").source, "rust/commands.toml");
  assert.equal(entry("standards/rust/versions.toml").source, "rust/versions.toml");
});
