// Ownership and containment rules of the sync that each need a repository in an awkward state to show.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { apply, blockedOf, plan } from "../sync.mjs";
import {
  REAL_STANDARDS, appendStd, cargoRepo, exists, makeStandards, makeTarget, put, read, realStandards, rewriteManifest, sync, tmp, removeFixturesAfterEachTest,
} from "./helpers.mjs";

removeFixturesAfterEachTest();

const LOCK = ".github/standards.lock";
const HOOKS = ".claude/settings.json";
const CHECK = "standards/check/check.mjs";
const state = (r, path) => r.json.files.find((f) => f.path === path)?.state;
const planFor = (std, t, more = {}) => plan({ standardsDir: std, targetDir: t, langs: null, ...more });

/** The fixture standards with the check script as a managed file, as the real manifest has it. */
function withCheck() {
  const std = makeStandards();
  put(std, "check/check.mjs", "// the standard's check\n");
  rewriteManifest(std, (m) => {
    m.files.push({ path: CHECK, source: "check/check.mjs", root: "standards", mode: "managed", languages: "all" });
  });
  return std;
}

test("hooks are not installed while another check.mjs is in the way, and are once it is settled", () => {
  const std = withCheck();
  const t = makeTarget("node");
  put(t, CHECK, "// the repository's own\n");
  const first = sync(std, t, "--write");
  assert.equal(first.code, 3, first.stderr);
  assert.equal(state(first, HOOKS), "blocked");
  assert.ok(first.json.blocked.includes(HOOKS));
  assert.ok(!exists(t, HOOKS), "no hooks to run the repository's script");
  assert.ok(!(HOOKS in JSON.parse(read(t, LOCK)).files));
  rmSync(join(t, CHECK));
  assert.equal(sync(std, t, "--write").code, 0);
  assert.ok(exists(t, HOOKS));
});

test("hooks are not installed beside a locally edited check.mjs that --keep-local keeps", () => {
  const std = withCheck();
  const t = makeTarget("node");
  sync(std, t, "--write");
  rmSync(join(t, HOOKS));
  put(t, CHECK, "// edited here\n");
  const kept = sync(std, t, "--write", "--keep-local");
  assert.equal(state(kept, HOOKS), "blocked");
  assert.ok(!exists(t, HOOKS));
  const overwritten = sync(std, t, "--write");
  assert.equal(overwritten.code, 0, overwritten.stderr);
  assert.ok(exists(t, HOOKS), "once the script is the standard's again the hooks go back");
});

test("hooks already in place beside another check.mjs are reported, stay, and stay tracked", () => {
  const std = withCheck();
  const t = makeTarget("node");
  sync(std, t, "--write");
  const hooks = read(t, HOOKS);
  const tracked = JSON.parse(read(t, LOCK)).files[HOOKS];
  put(t, CHECK, "// edited here\n");
  const kept = sync(std, t, "--write", "--keep-local");
  assert.equal(kept.code, 3);
  assert.equal(state(kept, HOOKS), "blocked");
  assert.match(kept.json.files.find((f) => f.path === HOOKS).detail, /never removes them/);
  assert.equal(read(t, HOOKS), hooks);
  assert.equal(JSON.parse(read(t, LOCK)).files[HOOKS], tracked);
});

test("hooks are not written when check.mjs changes between the plan and the write", () => {
  const std = withCheck();
  const t = makeTarget("node");
  const p = planFor(std, t);
  put(t, CHECK, "// appeared after the plan\n");
  const changed = apply(p);
  assert.ok(!changed.includes(HOOKS) && !exists(t, HOOKS));
  assert.deepEqual(blockedOf(p, changed), [HOOKS, CHECK]);
  assert.equal(read(t, CHECK), "// appeared after the plan\n");
});

const ESLINT = "eslint.shared.mjs";
const RULES = "standards/lint/match-rules.ts";

/** The fixture standards with the ESLint config and the rule file it loads, as the real manifest has them. */
function withRules() {
  const std = makeStandards();
  put(std, "lint/eslint.shared.mjs", "// the standard's config\n");
  put(std, "lint/match-rules.ts", "// the standard's rules\n");
  rewriteManifest(std, (m) => {
    for (const [path, source] of [[ESLINT, "lint/eslint.shared.mjs"], [RULES, "lint/match-rules.ts"]]) {
      m.files.push({ path, source, root: "standards", mode: "managed", languages: "all" });
    }
  });
  return std;
}

test("the ESLint config is not installed while another match-rules.ts is in the way, and is once it is settled", () => {
  const std = withRules();
  const t = makeTarget("node");
  put(t, RULES, "// the repository's own\n");
  const first = sync(std, t, "--write");
  assert.equal(first.code, 3, first.stderr);
  assert.equal(state(first, ESLINT), "blocked");
  assert.match(first.json.files.find((f) => f.path === ESLINT).detail, /loads standards\/lint\/match-rules\.ts/);
  assert.ok(!exists(t, ESLINT), "nothing to load the repository's rules");
  assert.ok(!(ESLINT in JSON.parse(read(t, LOCK)).files));
  rmSync(join(t, RULES));
  assert.equal(sync(std, t, "--write").code, 0);
  assert.ok(exists(t, ESLINT));
});

test("an ESLint config already in place beside a kept match-rules.ts is reported, stays, and stays tracked", () => {
  const std = withRules();
  const t = makeTarget("node");
  sync(std, t, "--write");
  const tracked = JSON.parse(read(t, LOCK)).files[ESLINT];
  put(t, RULES, "// edited here\n");
  const kept = sync(std, t, "--write", "--keep-local");
  assert.equal(kept.code, 3);
  assert.equal(state(kept, ESLINT), "blocked");
  assert.match(kept.json.files.find((f) => f.path === ESLINT).detail, /never removes it/);
  assert.equal(JSON.parse(read(t, LOCK)).files[ESLINT], tracked);
});

test("the ESLint config is not written when match-rules.ts changes between the plan and the write", () => {
  const std = withRules();
  const t = makeTarget("node");
  const p = planFor(std, t);
  put(t, RULES, "// appeared after the plan\n");
  const changed = apply(p);
  assert.ok(!changed.includes(ESLINT) && !exists(t, ESLINT));
  assert.deepEqual(blockedOf(p, changed), [ESLINT, RULES]);
});

test("a first adoption writes match-rules.ts and then the ESLint config that loads it", () => {
  const std = withRules();
  const t = makeTarget("node");
  const changed = apply(planFor(std, t));
  assert.ok(changed.indexOf(RULES) >= 0 && changed.indexOf(RULES) < changed.indexOf(ESLINT), changed.join());
});

const ENTRY_POINTS = ["eslint.config.mjs", "eslint.typed.config.mjs"];

/** The rule file, the config that loads it, and the two seeds that import that config. */
function withEntryPoints() {
  const std = withRules();
  for (const path of ENTRY_POINTS) put(std, `lint/stubs/${path}`, "import './eslint.shared.mjs';\n");
  rewriteManifest(std, (m) => {
    for (const path of ENTRY_POINTS) m.files.push({ path, source: `lint/stubs/${path}`, root: "standards", mode: "seed", languages: "all" });
  });
  return std;
}

test("the ESLint entry points are not seeded while the config they import is held back", () => {
  const std = withEntryPoints();
  const t = makeTarget("node");
  put(t, RULES, "// the repository's own\n");
  const first = sync(std, t, "--write");
  assert.equal(first.code, 3, first.stderr);
  for (const path of ENTRY_POINTS) {
    assert.equal(state(first, path), "blocked", path);
    assert.match(first.json.files.find((f) => f.path === path).detail, /imports eslint\.shared\.mjs/);
    assert.ok(!exists(t, path), path);
  }
  rmSync(join(t, RULES));
  assert.equal(sync(std, t, "--write").code, 0);
  for (const path of ENTRY_POINTS) assert.ok(exists(t, path), path);
});

test("the ESLint entry points are not seeded beside an eslint.shared.mjs of the repository's own", () => {
  const std = withEntryPoints();
  const t = makeTarget("node");
  put(t, ESLINT, "// the repository's own\n");
  const first = sync(std, t, "--write");
  assert.equal(first.code, 3, first.stderr);
  for (const path of ENTRY_POINTS) assert.ok(!exists(t, path), path);
});

test("an ESLint entry point of the repository's own is left to it while the config is held back", () => {
  const std = withEntryPoints();
  const t = makeTarget("node");
  put(t, RULES, "// the repository's own\n");
  put(t, ENTRY_POINTS[0], "// mine\n");
  const first = sync(std, t, "--write");
  assert.equal(state(first, ENTRY_POINTS[0]), "seed-present");
  assert.equal(read(t, ENTRY_POINTS[0]), "// mine\n");
});

test("the ESLint entry points are not written when match-rules.ts changes between the plan and the write", () => {
  const std = withEntryPoints();
  const t = makeTarget("node");
  const p = planFor(std, t);
  put(t, RULES, "// appeared after the plan\n");
  const changed = apply(p);
  for (const path of ENTRY_POINTS) assert.ok(!changed.includes(path) && !exists(t, path), path);
  assert.deepEqual(blockedOf(p, changed), [ENTRY_POINTS[0], ESLINT, ENTRY_POINTS[1], RULES]);
});

test("a first adoption writes the ESLint config before the entry points that import it", () => {
  const std = withEntryPoints();
  const t = makeTarget("node");
  const changed = apply(planFor(std, t));
  for (const path of ENTRY_POINTS) assert.ok(changed.indexOf(ESLINT) >= 0 && changed.indexOf(ESLINT) < changed.indexOf(path), changed.join());
});

test("another closed-types.ts holds back the rules that import it, the config that loads them and its entry points", () => {
  const std = withEntryPoints();
  const types = "standards/lint/closed-types.ts";
  put(std, "lint/closed-types.ts", "// the standard's types\n");
  rewriteManifest(std, (m) => {
    m.files.push({ path: types, source: "lint/closed-types.ts", root: "standards", mode: "managed", languages: "all" });
  });
  const t = makeTarget("node");
  put(t, types, "// the repository's own\n");
  const first = sync(std, t, "--write");
  assert.equal(first.code, 3, first.stderr);
  for (const path of [RULES, ESLINT, ...ENTRY_POINTS]) {
    assert.equal(state(first, path), "blocked", path);
    assert.ok(!exists(t, path), path);
  }
  rmSync(join(t, types));
  const changed = apply(planFor(std, t));
  const order = [types, RULES, ESLINT, ENTRY_POINTS[0]].map((path) => changed.indexOf(path));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), changed.join());
  assert.ok(order[0] >= 0, changed.join());
});

test("nothing that loads match-rules.ts is written when the file it imports changes between the plan and the write", () => {
  const std = withEntryPoints();
  const types = "standards/lint/closed-types.ts";
  put(std, "lint/closed-types.ts", "// the standard's types\n");
  rewriteManifest(std, (m) => {
    m.files.push({ path: types, source: "lint/closed-types.ts", root: "standards", mode: "managed", languages: "all" });
  });
  const t = makeTarget("node");
  assert.equal(sync(std, t, "--write").code, 0);
  for (const path of [ESLINT, ...ENTRY_POINTS]) rmSync(join(t, path));
  const p = planFor(std, t);
  put(t, types, "// appeared after the plan\n");
  const changed = apply(p);
  for (const path of [ESLINT, ...ENTRY_POINTS]) assert.ok(!changed.includes(path) && !exists(t, path), path);
  assert.deepEqual(blockedOf(p, changed), [ENTRY_POINTS[0], ESLINT, ENTRY_POINTS[1]]);
});

test("a managed file edited after the plan is not overwritten, and the lock does not claim it was", () => {
  const std = makeStandards();
  const t = makeTarget("node");
  sync(std, t, "--write");
  const before = JSON.parse(read(t, LOCK)).files;
  put(std, "template/common/.editorconfig", "root = true\n# new\n");
  put(std, "template/lang/node/lefthook.yml", "pre-commit: {}\n");
  const p = planFor(std, t, { keepLocal: true });
  put(t, ".editorconfig", "# the owner's, written after the plan\n");
  const changed = apply(p);
  assert.equal(read(t, ".editorconfig"), "# the owner's, written after the plan\n");
  assert.deepEqual(blockedOf(p, changed), [".editorconfig"]);
  const after = JSON.parse(read(t, LOCK)).files;
  assert.equal(after[".editorconfig"], before[".editorconfig"]);
  assert.notEqual(after["lefthook.yml"], before["lefthook.yml"], "what was written is recorded");
});

test("a seed or a managed file that appears after the plan is left alone", () => {
  const std = makeStandards();
  const t = makeTarget("node");
  const p = planFor(std, t);
  put(t, "biome.json", "{ \"mine\": true }\n");
  put(t, ".editorconfig", "# mine\n");
  const changed = apply(p);
  assert.equal(read(t, "biome.json"), "{ \"mine\": true }\n");
  assert.equal(read(t, ".editorconfig"), "# mine\n");
  assert.deepEqual(blockedOf(p, changed), [".editorconfig"], "a seed that exists is simply the repository's");
  assert.ok(!(".editorconfig" in JSON.parse(read(t, LOCK)).files));
});

/** Runs apply with `dest` created by someone else after it was read again and before it is put in place. */
function applyRacing(context, p, dest, content) {
  const chmod = fs.chmodSync;
  context.mock.method(fs, "chmodSync", (path, mode) => {
    chmod(path, mode);
    if (String(path).startsWith(`${dest}.tmp-`)) fs.writeFileSync(dest, content);
  });
  syncBuiltinESMExports();
  try {
    return apply(p);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

for (const [kind, path] of [["managed file", ".editorconfig"], ["seed", "biome.json"], ["lock", LOCK]]) {
  test(`a ${kind} created in the instant before the write is not replaced, and is reported`, (context) => {
    const std = makeStandards();
    const t = makeTarget("node");
    const p = planFor(std, t);
    mkdirSync(join(t, ".github"), { recursive: true });
    const changed = applyRacing(context, p, join(p.targetRoot, path), "{ \"theirs\": true }\n");
    assert.equal(read(t, path), "{ \"theirs\": true }\n");
    assert.ok(!changed.includes(path));
    assert.deepEqual(blockedOf(p, changed), [path]);
    if (path !== LOCK) assert.ok(!(path in JSON.parse(read(t, LOCK)).files), "the planned hash is not recorded");
    assert.deepEqual(readdirSync(join(p.targetRoot, path, "..")).filter((n) => n.includes(".tmp-")), []);
  });
}

test("a lock another run wrote after the plan is not replaced by the older view", () => {
  const std = makeStandards();
  const t = makeTarget("node");
  sync(std, t, "--write");
  put(std, "template/common/.editorconfig", "root = true\n# one\n");
  const older = planFor(std, t);
  put(std, "template/common/.editorconfig", "root = true\n# two\n");
  assert.equal(sync(std, t, "--write").code, 0);
  const lock = read(t, LOCK);
  const changed = apply(older);
  assert.equal(read(t, LOCK), lock);
  assert.equal(read(t, ".editorconfig"), "root = true\n# two\n");
  assert.ok(blockedOf(older, changed).includes(LOCK));
});

test("an append another run finished since the plan is satisfied, not blocked", () => {
  const s = appendStd();
  const t = cargoRepo();
  const p = planFor(s, t);
  assert.equal(sync(s, t, "--write").code, 0);
  const now = read(t, "Cargo.toml");
  const changed = apply(p);
  assert.ok(!changed.includes("Cargo.toml"));
  assert.deepEqual(blockedOf(p, changed), []);
  assert.equal(read(t, "Cargo.toml"), now);
});

test("a symlinked lock is refused before it is read", () => {
  const std = makeStandards();
  const t = makeTarget("node");
  const outside = tmp("std-out-");
  put(outside, "secret", "not JSON");
  mkdirSync(join(t, ".github"), { recursive: true });
  symlinkSync(join(outside, "secret"), join(t, LOCK));
  const r = sync(std, t, "--check");
  assert.equal(r.code, 2);
  assert.match(r.stderr, /is a symlink/);
  assert.doesNotMatch(r.stderr, /not valid JSON/);
});

const CRATE = '[package]\nname = "c"\nversion = "0.1.0"\n';
const optInTarget = (rootToml) => {
  const s = appendStd({ opt_in: "cargo-lints" });
  const t = cargoRepo(rootToml);
  return { s, t };
};
const notOptedIn = (s, t) => {
  const r = sync(s, t, "--write");
  return r.json.findings.find((f) => f.code === "lints-not-opted-in")?.members ?? [];
};

test("a member reached through a symlink further down its path is not read", () => {
  const { s, t } = optInTarget('[workspace]\nmembers = ["crates/link/one"]\n');
  const outside = tmp("std-out-");
  put(outside, "one/Cargo.toml", CRATE);
  mkdirSync(join(t, "crates"), { recursive: true });
  symlinkSync(outside, join(t, "crates", "link"));
  assert.deepEqual(notOptedIn(s, t), []);
});

test("path dependencies are members too, however they are written, unless excluded or outside", () => {
  const { s, t } = optInTarget(
    '[workspace]\nmembers = ["app"]\nexclude = ["vendor"]\n\n[workspace.dependencies]\nshared = { path = "libs/shared" }\n',
  );
  put(t, "app/Cargo.toml", `${CRATE}\n[lints]\nworkspace = true\n\n[dependencies]\na = { path = "../libs/a" }\nshared.workspace = true\n`
    + 'v = { path = "../vendor/v" }\nout = { path = "../../elsewhere" }\n\n[dev-dependencies.b]\npath = "../libs/b"\n'
    + "\n[target.'cfg(unix)'.build-dependencies]\nc = { path = \"../libs/c\" }\n");
  put(t, "libs/a/Cargo.toml", `${CRATE}\n[dependencies]\ndeep = { path = "../deep" }\n`);
  for (const d of ["libs/b", "libs/c", "libs/deep", "libs/shared", "libs/unused", "vendor/v"]) put(t, `${d}/Cargo.toml`, CRATE);
  assert.deepEqual(notOptedIn(s, t), ["libs/a", "libs/b", "libs/c", "libs/deep", "libs/shared"]);
});

test("a change of profile remembers the file left behind, so going back updates an untouched copy and only that", () => {
  const std = realStandards();
  const file = "tsconfig.bundler.shared.json";
  const untouched = makeTarget("node");
  const edited = makeTarget("node");
  for (const t of [untouched, edited]) {
    assert.equal(sync(std, t, "--write", "--profile", "workers").code, 0);
    assert.equal(state(sync(std, t, "--write", "--profile", "node"), file), "orphaned");
  }
  put(edited, file, "{ \"mine\": true }\n");
  put(std, `typescript/${file}`, "{ \"compilerOptions\": {} }\n");
  const back = sync(std, untouched, "--write", "--profile", "workers");
  assert.equal(state(back, file), "outdated", back.stderr);
  assert.equal(read(untouched, file), "{ \"compilerOptions\": {} }\n");
  assert.equal(state(sync(std, edited, "--write", "--profile", "workers"), file), "blocked");
  assert.equal(read(edited, file), "{ \"mine\": true }\n");
});

test("a tree that takes a split pair from the fixtures does not call itself built from the heads", () => {
  const base = tmp("std-pending-");
  cpSync(REAL_STANDARDS, join(base, "standards"), { recursive: true });
  rmSync(join(base, "standards", "python", "pyproject.repo.toml"));
  const out = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { headsTree } from ${JSON.stringify(pathToFileURL(join(base, "standards", "sync", "test", "helpers.mjs")).href)};
     const h = headsTree();
     console.log(h.from, h.pending.length);`],
  { encoding: "utf8", env: { ...process.env, REQUIRE_HEADS: "" } });
  // Outside a git checkout with the branch refs the head has no copy of the deleted file.
  assert.equal(out.stdout.trim(), "fixtures 2", out.stderr);
});

test("the README runs the tests the way CI does", () => {
  const command = /node --test "standards\/sync\/test\/[^"]*"/;
  const workflow = read(REAL_STANDARDS, "../.github/workflows/standards-sync.yml").match(command)[0];
  assert.equal(read(REAL_STANDARDS, "sync/README.md").match(command)[0], workflow);
});

test("the Node caller keeps off the light lane while its lint script needs python3", () => {
  const scripts = JSON.parse(read(REAL_STANDARDS, "typescript/package-scripts.json")).profiles;
  assert.ok(Object.values(scripts).some((p) => /\bpython3\b/.test(p.scripts["lint:ratchet"])), "if not, the caller may take the light lane again");
  assert.match(read(REAL_STANDARDS, "template/lang/node/.github/workflows/ci.yml"), /^      light: false$/m);
});

test("an interrupted first adoption is finished from the same standards, and the README says when it is not", () => {
  const std = makeStandards();
  const t = makeTarget("node");
  // as a first run leaves it when it stops after a file and before the lock
  put(t, ".editorconfig", read(std, "template/common/.editorconfig"));
  assert.equal(state(sync(std, t, "--check"), ".editorconfig"), "ok");
  put(std, "template/common/.editorconfig", "root = true\n# moved on\n");
  assert.equal(state(sync(std, t, "--check"), ".editorconfig"), "blocked");
  assert.match(read(REAL_STANDARDS, "sync/README.md"), /standards moved on in between/);
});

test("the agent rules do not hand workflow files to the sync, which never writes them", () => {
  const rules = read(REAL_STANDARDS, "template/common/AGENTS.md").replace(/\s+/g, " ");
  assert.match(rules, /sync never writes workflow files/);
  assert.doesNotMatch(rules, /Do not edit workflow files/);
});
