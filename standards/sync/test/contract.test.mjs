// What a caller of the sync may rely on: it runs however it is reached, its exit code says what happened, it
// never replaces a file the repository made, and nothing it prints can be mistaken for its own output.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { apply, blockedOf, plan } from "../sync.mjs";
import { CARGO, REAL_STANDARDS, SYNC, appendStd, cargoRepo, cargoState, exists, makeStandards, makeTarget, put, read, realStandards, rewriteManifest, run, sha256, snapshot, sync, tmp, removeFixturesAfterEachTest } from "./helpers.mjs";

removeFixturesAfterEachTest();

const LOCK = ".github/standards.lock";
const STD = realStandards();
const json = (root, rel) => JSON.parse(read(root, rel));
const file = (r, path) => r.json.files.find((f) => f.path === path);
const node = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: "utf8", ...opts });
const synced = (std = makeStandards(), kind = "node") => {
  const t = makeTarget(kind);
  assert.equal(sync(std, t, "--write").code, 0);
  return { std, t };
};

// ---- the entry point ------------------------------------------------------------------------------
test("run through a symlinked path, the tool still does its work", () => {
  const base = tmp("std-link-");
  cpSync(join(SYNC, ".."), join(base, "real"), { recursive: true });
  symlinkSync(join(base, "real"), join(base, "dir"));
  symlinkSync(join(base, "real", "sync.mjs"), join(base, "file.mjs"));
  for (const via of [join(base, "dir", "sync.mjs"), join(base, "file.mjs")]) {
    const r = node([via, "--standards", makeStandards(), "--target", makeTarget("node"), "--check"]);
    assert.equal(r.status, 1, `${via}: drift is reported, not a silent 0`);
    assert.match(r.stdout, /drift: yes/);
  }
});

test("importing the module runs nothing", () => {
  const r = node(["--input-type=module", "-e", `await import(${JSON.stringify(SYNC)}); console.log("loaded")`]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "loaded\n");
});

// ---- exit codes -------------------------------------------------------------------------------------
test("a report that cannot be written exits 2, never the 1 that means drift", { skip: !existsSync("/dev/full") && "no /dev/full here" }, () => {
  const { std, t } = synced();
  for (const flags of [["--check"], ["--check", "--json"], []]) {
    const r = node([SYNC, "--standards", std, "--target", t, ...flags], { stdio: ["ignore", openSync("/dev/full", "w"), "pipe"] });
    assert.equal(r.status, 2, flags.join(" "));
    assert.match(r.stderr, /^sync: .*report/);
  }
});

test("a reader that went away (a closed pipe) is a failed report too", () => {
  const { std, t } = synced();
  const r = spawnSync("bash", ["-c", 'set -o pipefail; { sleep 1; "$@"; echo "code $?" >&2; } | true', "bash", process.execPath, SYNC, "--standards", std, "--target", t, "--check"], { encoding: "utf8" });
  assert.match(r.stderr, /code 2/);
});

test("a manifest with no files, or files that are not a list of objects, is refused: it would call every repository clean", () => {
  for (const files of [[], undefined, {}, "all", [null], ["x"]]) {
    const std = makeStandards();
    rewriteManifest(std, (m) => {
      m.files = files;
    });
    const t = makeTarget("node");
    for (const mode of ["--check", "--write"]) {
      const r = run(["--standards", std, "--target", t, mode]);
      assert.equal(r.code, 2, `${JSON.stringify(files)} ${mode}`);
      assert.match(r.stderr, /manifest\.json: files/);
    }
    assert.ok(!exists(t, LOCK));
  }
});

test("--write exits 3 when it had to leave a file for a person, and still writes the rest", () => {
  const std = makeStandards();
  const t = makeTarget("node");
  put(t, "lefthook.yml", "mine: true\n");
  const w = sync(std, t, "--write");
  assert.equal(w.code, 3);
  assert.deepEqual(w.json.blocked, ["lefthook.yml"]);
  assert.ok(exists(t, ".editorconfig"));
  assert.equal(sync(std, t, "--check").code, 1, "a blocked file is drift under --check");
  assert.equal(sync(std, t).code, 0, "a dry run only reports");
});

// ---- first contact ----------------------------------------------------------------------------------
test("a managed file the repository already had, which no lock tracks, is blocked and kept", () => {
  const std = makeStandards();
  const t = makeTarget("node");
  put(t, ".editorconfig", "root = false\n");
  const w = sync(std, t, "--write");
  assert.equal(file(w, ".editorconfig").state, "blocked");
  assert.match(file(w, ".editorconfig").detail, /delete/, "says how to accept the standard");
  assert.equal(read(t, ".editorconfig"), "root = false\n");
  assert.ok(!(".editorconfig" in json(t, LOCK).files), "and it is not recorded as ours");
  assert.equal(sync(std, t, "--write").json.files.find((f) => f.path === ".editorconfig").state, "blocked", "a second run does not take it either");
  rmSync(join(t, ".editorconfig"));
  assert.equal(sync(std, t, "--write").code, 0, "deleting it accepts the standard");
  assert.equal(sync(std, t, "--check").code, 0);
});

test("an untracked file that already is the standard is adopted", () => {
  const std = makeStandards();
  const t = makeTarget("node");
  put(t, ".editorconfig", read(std, "template/common/.editorconfig"));
  assert.equal(sync(std, t, "--write").code, 0);
  assert.ok(".editorconfig" in json(t, LOCK).files);
});

test("a tracked file that moved on both sides is diverged: replaced and named, or kept with --keep-local under the lock's old hash", () => {
  const { std, t } = synced();
  const old = json(t, LOCK).files[".editorconfig"];
  put(t, ".editorconfig", "mine\n");
  put(std, "template/common/.editorconfig", "root = true\n# new\n");
  const kept = sync(std, t, "--write", "--keep-local");
  assert.equal(file(kept, ".editorconfig").state, "diverged");
  assert.equal(read(t, ".editorconfig"), "mine\n");
  assert.equal(json(t, LOCK).files[".editorconfig"], old, "the lock must not claim the new standard is in place");
  assert.equal(file(sync(std, t, "--check"), ".editorconfig").state, "diverged", "so the edit stays visible");
  assert.ok(sync(std, t, "--write").json.changed.includes(".editorconfig"));
  assert.equal(read(t, ".editorconfig"), "root = true\n# new\n");
});

// ---- seeds and the configs a repository already has ----------------------------------------------------
for (const [seed, own, text] of [
  ["vitest.config.ts", "vite.config.ts", "export default { plugins: [], test: { globals: true } };\n"],
  ["vitest.config.ts", "vitest.config.mts", "export default {};\n"],
  ["biome.json", "biome.jsonc", "{}\n"],
  ["knip.json", "knip.jsonc", "{}\n"],
  ["knip.json", "package.json", '{"private":true,"knip":{"entry":["a.ts"]}}\n'],
  ["stryker.config.json", "stryker.config.mjs", "export default {};\n"],
]) {
  test(`${seed} is not seeded over the repository's own ${own}`, () => {
    const t = makeTarget("node");
    put(t, own, text);
    const w = sync(STD, t, "--write");
    assert.equal(w.code, 0, w.stderr);
    assert.equal(file(w, seed).state, "seed-equivalent");
    assert.ok(file(w, seed).detail.includes(own));
    assert.ok(!exists(t, seed));
    assert.equal(read(t, own), text);
    assert.equal(sync(STD, t, "--check").code, 0, "and it is not drift");
  });
}

test("a managed config is not added beside the repository's own config for the same tool", () => {
  for (const [kind, path, own] of [["node", "lefthook.yml", "lefthook.yaml"], ["rust", "rustfmt.toml", ".rustfmt.toml"], ["rust", "clippy.toml", ".clippy.toml"], ["rust", "deny.toml", ".deny.toml"]]) {
    const t = makeTarget(kind);
    put(t, own, "# mine\n");
    const w = sync(STD, t, "--write");
    assert.equal(file(w, path).state, "blocked", path);
    assert.ok(file(w, path).detail.includes(own));
    assert.ok(!exists(t, path));
  }
});

test("equivalents are checked like every other manifest path, and append entries take none", () => {
  for (const [path, bad] of [["biome.json", { equivalents: ["../biome.jsonc"] }], ["biome.json", { equivalents: "biome.jsonc" }], ["biome.json", { equivalents: [] }], ["biome.json", { equivalent_keys: { "package.json": "biome" } }], ["biome.json", { equivalent_keys: { "/etc/x.json": ["a"] } }]]) {
    const std = makeStandards();
    rewriteManifest(std, (m) => Object.assign(m.files.find((f) => f.path === path), bad));
    const r = run(["--standards", std, "--target", makeTarget("node")]);
    assert.equal(r.code, 2, JSON.stringify(bad));
    assert.match(r.stderr, /equivalent/);
  }
  const s = appendStd({ equivalents: ["x.toml"] });
  assert.equal(run(["--standards", s, "--target", cargoRepo()]).code, 2);
});

// ---- the Rust workspace root -----------------------------------------------------------------------------
const crate = (name) => `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n`;

test("a plain package with a nested crate is blocked: the lint tables would make it a workspace root and break that crate", (ctx) => {
  const s = appendStd();
  const t = cargoRepo(crate("top"));
  put(t, "src/lib.rs", "");
  put(t, "tools/gen/Cargo.toml", crate("gen"));
  put(t, "tools/gen/src/lib.rs", "");
  const w = cargoState(t, s, "--write");
  assert.equal(w.code, 3);
  assert.equal(w.state.state, "blocked");
  assert.match(w.state.detail, /tools\/gen\/Cargo\.toml/);
  assert.match(w.state.detail, /workspace/);
  assert.equal(read(t, "Cargo.toml"), crate("top"));
  if (spawnSync("cargo", ["--version"]).status !== 0) return process.env.REQUIRE_HEADS ? assert.fail("cargo is required") : ctx.skip("no cargo");
  const meta = () => spawnSync("cargo", ["metadata", "--offline", "--no-deps", "--format-version", "1"], { cwd: join(t, "tools/gen"), encoding: "utf8" });
  assert.equal(meta().status, 0, "the nested crate still works");
  put(t, "Cargo.toml", `${crate("top")}\n[workspace.lints.rust]\nunsafe_code = "forbid"\n`);
  assert.match(meta().stderr, /believes it's in a workspace/, "the breakage this guards against is real");
});

test("a repository that already is a workspace, one with no nested crate, and one whose nested crates are their own workspace still get the block", () => {
  const cases = [
    [`[workspace]\nmembers = ["a"]\n`, { "a/Cargo.toml": crate("a") }],
    [crate("top"), {}],
    [crate("top"), { "fuzz/Cargo.toml": `${crate("fuzz")}\n[workspace]\nmembers = ["inner"]\n`, "fuzz/inner/Cargo.toml": crate("inner") }],
    [crate("top"), { "target/package/x/Cargo.toml": crate("x"), "node_modules/y/Cargo.toml": crate("y") }],
  ];
  for (const [root, files] of cases) {
    const t = cargoRepo(root);
    for (const [rel, text] of Object.entries(files)) put(t, rel, text);
    assert.equal(cargoState(t, appendStd(), "--write").state.state, "append-pending", Object.keys(files).join(" "));
    assert.match(read(t, "Cargo.toml"), /\[workspace\.lints\.rust\]/);
  }
});

// ---- languages below the root ------------------------------------------------------------------------------
test("a repository whose languages all sit in subdirectories is never called clean", () => {
  const std = makeStandards();
  const t = makeTarget("none");
  put(t, "services/api/pyproject.toml", "[project]\n");
  put(t, "web/package.json", "{}\n");
  put(t, "web/node_modules/dep/Cargo.toml", "[package]\n");
  const w = sync(std, t, "--write");
  assert.equal(w.code, 3);
  const c = sync(std, t, "--check");
  assert.equal(c.code, 3, "nothing drifted, but nothing was checked for those languages");
  assert.equal(c.json.clean, false);
  const f = c.json.findings.find((x) => x.code === "languages-in-subdirectories");
  assert.deepEqual(f.languages, { node: ["web/package.json"], python: ["services/api/pyproject.toml"] });
  const text = run(["--standards", std, "--target", t, "--check"]);
  assert.match(text.stdout, /warning: languages-in-subdirectories/);
  assert.doesNotMatch(text.stdout, /drift: none/);
  assert.equal(run(["--standards", std, "--target", t, "--lang", "", "--check"]).code, 0, "--lang is the way to say the choice is deliberate");
});

test("a language that is only below the root of a repository with another one at the root is a warning, not a failure", () => {
  const { std, t } = synced();
  put(t, "tools/pyproject.toml", "[project]\n");
  const c = sync(std, t, "--check");
  assert.equal(c.code, 0);
  assert.deepEqual(c.json.findings.map((f) => f.code), ["languages-in-subdirectories"]);
  assert.deepEqual(Object.keys(c.json.findings[0].languages), ["python"]);
  put(t, "packages/a/package.json", "{}\n");
  assert.deepEqual(Object.keys(sync(std, t, "--check").json.findings[0].languages), ["python"], "a nested package of the root's own language is normal");
});

// ---- writing ---------------------------------------------------------------------------------------------------
test("the lock is written last: an interrupted write is finished by the next run, and no file is called a local edit", () => {
  const { std, t } = synced();
  put(std, "template/common/.editorconfig", "root = true\n# new\n");
  put(std, "template/lang/node/lefthook.yml", "pre-commit: {}\n");
  const p = plan({ standardsDir: std, targetDir: t, langs: null });
  // lefthook.yml cannot be replaced: something put a directory there after the plan was made
  rmSync(join(t, "lefthook.yml"));
  mkdirSync(join(t, "lefthook.yml", "x"), { recursive: true });
  const before = read(t, LOCK);
  assert.throws(() => apply(p), /EISDIR|ENOTEMPTY|EEXIST/);
  assert.equal(read(t, LOCK), before, "the lock still describes the last finished write");
  rmSync(join(t, "lefthook.yml"), { recursive: true });
  put(t, "lefthook.yml", "pre-commit:\n  jobs: []\n");
  const states = Object.fromEntries(sync(std, t, "--check").json.files.map((f) => [f.path, f.state]));
  assert.equal(states[".editorconfig"], "ok");
  assert.equal(states["lefthook.yml"], "outdated");
  assert.equal(apply(plan({ standardsDir: std, targetDir: t, langs: null })).at(-1), LOCK);
});

test("a write that fails leaves no temporary file behind, and a write that works replaces the file whole", () => {
  const { std, t } = synced();
  put(std, "template/common/.editorconfig", "root = true\n# new\n");
  const p = plan({ standardsDir: std, targetDir: t, langs: null });
  rmSync(join(t, ".editorconfig"));
  mkdirSync(join(t, ".editorconfig", "x"), { recursive: true });
  assert.throws(() => apply(p));
  assert.deepEqual(readdirSync(t).filter((n) => n.includes(".tmp-")), []);
  rmSync(join(t, ".editorconfig"), { recursive: true });
  put(t, ".editorconfig", "root = true\n[*]\nindent_size = 2\n");
  const fd = openSync(join(t, ".editorconfig"), "r");
  assert.equal(sync(std, t, "--write").code, 0);
  assert.equal(readFileSync(fd, "utf8"), "root = true\n[*]\nindent_size = 2\n", "a reader with the old file open never sees a half-written one");
  assert.equal(read(t, ".editorconfig"), "root = true\n# new\n");
  assert.ok(statSync(join(t, ".editorconfig")).isFile());
});

test("an append is decided again on the bytes at write time: a table added since the plan is not repeated", () => {
  const s = appendStd();
  const t = cargoRepo();
  const p = plan({ standardsDir: s, targetDir: t, langs: null });
  const now = `${CARGO}\n[workspace.lints.rust]\nunsafe_code = "warn"\n`;
  writeFileSync(join(t, "Cargo.toml"), now);
  assert.deepEqual(blockedOf(p), []);
  const changed = apply(p);
  assert.ok(!changed.includes("Cargo.toml"));
  assert.deepEqual(blockedOf(p, changed), ["Cargo.toml"], "and the refusal is reported, not passed over");
  assert.equal(read(t, "Cargo.toml"), now);
  // and text added since the plan is kept, not overwritten with what the plan saw
  const t2 = cargoRepo();
  const p2 = plan({ standardsDir: s, targetDir: t2, langs: null });
  writeFileSync(join(t2, "Cargo.toml"), `${CARGO}# added since\n`);
  apply(p2);
  assert.match(read(t2, "Cargo.toml"), /# added since\n[\s\S]*\[workspace\.lints\.rust\]/);
});

test("an intact block in a file that is not TOML is blocked, whether the block is current or outdated", () => {
  const s = appendStd();
  const t = cargoRepo();
  assert.equal(cargoState(t, s, "--write").code, 0);
  put(t, "Cargo.toml", `${read(t, "Cargo.toml")}this is not toml\n`);
  const broken = read(t, "Cargo.toml");
  for (const std of [s, appendStd({}, '[workspace.lints.rust]\nunsafe_code = "deny"\n')]) {
    const w = cargoState(t, std, "--write");
    assert.equal(w.state.state, "blocked");
    assert.match(w.state.detail, /could not be read as TOML/);
    assert.equal(read(t, "Cargo.toml"), broken);
  }
});

// ---- the standards tree and the lock ------------------------------------------------------------------------------
test("a source that is a symlink, or that sits behind a linked directory outside the tree, is refused", () => {
  const outside = tmp("std-out-");
  put(outside, ".editorconfig", "stolen\n");
  const link = makeStandards();
  rmSync(join(link, "template/common/.editorconfig"));
  symlinkSync(join(outside, ".editorconfig"), join(link, "template/common/.editorconfig"));
  const inside = makeStandards();
  put(inside, "template/common/real", "x\n");
  rmSync(join(inside, "template/common/.editorconfig"));
  symlinkSync(join(inside, "template/common/real"), join(inside, "template/common/.editorconfig"));
  const dir = makeStandards();
  symlinkSync(outside, join(dir, "template/linked"));
  rewriteManifest(dir, (m) => {
    m.files[0].source = "linked/.editorconfig";
  });
  for (const [std, why] of [[link, /symlink/], [inside, /symlink/], [dir, /escapes/]]) {
    const t = makeTarget("node");
    const before = snapshot(t);
    const r = run(["--standards", std, "--target", t, "--write"]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, why);
    assert.deepEqual(snapshot(t), before);
  }
});

test("a lock that lists itself is refused", () => {
  const { std, t } = synced();
  const lock = json(t, LOCK);
  lock.files[LOCK] = sha256("x");
  put(t, LOCK, JSON.stringify(lock));
  const r = run(["--standards", std, "--target", t, "--check"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /lists itself/);
});

test("the report names what drifted, a file the standard dropped included", () => {
  const { std, t } = synced();
  assert.deepEqual(sync(std, t, "--check").json.drifted, []);
  rewriteManifest(std, (m) => {
    m.files = m.files.filter((f) => f.path !== "lefthook.yml");
  });
  assert.deepEqual(sync(std, t, "--check").json.drifted, [LOCK, "lefthook.yml"]);
});

// ---- what is printed -------------------------------------------------------------------------------------------------
const HOSTILE = "\u001b[2K\u009b31m\u202e\u2028x";
test("control characters from the target are shown as escapes, in text, in JSON and in errors", () => {
  const raw = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
  const t = makeTarget("python");
  put(t, "setup.cfg", `[mypy]\n[mypy-${HOSTILE}]\n`);
  const std = realStandards();
  rewriteManifest(std, (m) => {
    m.files.find((f) => f.path === "pyproject.toml").conflict_sections = { "setup.cfg": ["mypy*"] };
  });
  const text = run(["--standards", std, "--target", t]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /mypy-\\u001b\[2K/);
  assert.doesNotMatch(text.stdout, raw);
  const j = run(["--standards", std, "--target", t, "--json"]);
  assert.doesNotMatch(j.stdout, raw);
  assert.ok(j.json.files.some((f) => f.detail?.includes(HOSTILE)), "the JSON still carries the exact text");
  put(t, LOCK, JSON.stringify({ lock_version: 1, files: {}, profiles: { [HOSTILE]: `x\n::error::${HOSTILE}` } }));
  const e = run(["--standards", std, "--target", t]);
  assert.equal(e.code, 2);
  assert.doesNotMatch(e.stderr, raw);
  assert.doesNotMatch(e.stderr, /^::error/m, "a workflow command cannot start a line");
});

// ---- the assembler -----------------------------------------------------------------------------------------------------
test("a layout entry cannot write outside the output directory or read outside the template", () => {
  for (const [entry, escaped] of [
    [{ to: "../escaped.txt", from: "common/CONTRIBUTING.md", languages: "all" }, "../escaped.txt"],
    [{ to: "stolen.txt", from: "../sync/manifest.json", languages: "all" }, "stolen.txt"],
  ]) {
    const std = realStandards();
    put(std, "template/layout.json", JSON.stringify({ version: 1, files: [entry] }));
    const out = join(tmp("std-asm-"), "repo");
    const r = node([join(std, "template", "assemble.mjs"), "--lang", "rust", "--out", out]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /bad layout entry/);
    assert.ok(!existsSync(join(out, escaped)));
  }
});

// ---- the App's configuration ----------------------------------------------------------------------------------------------
test("the token action is pinned to a full commit SHA, with the release it is", () => {
  const { token_action: a } = json(REAL_STANDARDS, "sync/app-permissions.json");
  assert.match(a.ref, /^[0-9a-f]{40}$/);
  assert.match(a.version, /^v\d+\.\d+\.\d+$/);
});

// ---- these tests ----------------------------------------------------------------------------------------------------------
test("the tests' own fixtures are removed: after each test, and when the process ends, fails or is interrupted", async () => {
  const helpers = JSON.stringify(join(SYNC, "..", "test", "helpers.mjs"));
  const { NODE_TEST_CONTEXT: _marker, ...inherited } = process.env;
  const script = (body) => `import { tmp, put, removeFixturesAfterEachTest } from ${helpers};\nimport { test } from "node:test";\n${body}`;
  const left = (dir) => readdirSync(dir).filter((n) => n.startsWith("std-"));
  for (const [body, status] of [
    ["put(tmp(), 'a/b', 'x');", 0],
    ["put(tmp(), 'a/b', 'x'); throw new Error('boom');", 1],
    ["put(tmp(), 'a/b', 'x'); process.kill(process.pid, 'SIGTERM'); setInterval(() => {}, 1000);", 143],
    ["put(tmp(), 'a/b', 'x'); process.kill(process.pid, 'SIGINT'); setInterval(() => {}, 1000);", 130],
  ]) {
    const TMPDIR = tmp();
    const r = node(["--input-type=module", "-e", script(body)], { env: { ...inherited, TMPDIR }, timeout: 60_000 });
    assert.equal(r.status, status, r.stderr);
    assert.deepEqual(left(TMPDIR), [], body);
  }
  const r = node(["--input-type=module", "-e", script(`
    import { existsSync } from "node:fs";
    removeFixturesAfterEachTest();
    const shared = tmp();
    let own;
    test("fails", () => { own = tmp(); throw new Error("boom"); });
    test("next", () => console.log("shared", existsSync(shared), "own", existsSync(own)));`)], { env: { ...inherited, TMPDIR: tmp() }, timeout: 60_000 });
  assert.match(r.stdout, /shared true own false/, r.stdout + r.stderr);
});
