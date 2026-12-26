// The write-guard bundle: the guard and every agent's config reach a repository together or not at all, a
// repository's own hook config is never written over, and what is synced really judges a write.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AGENTS } from "../../hooks/agents.ts";
import { exists, makeTarget, put, read, REAL_STANDARDS, removeFixturesAfterEachTest, sync, tmp } from "./helpers.mjs";

removeFixturesAfterEachTest();

type Entry = { path: string; source: string; bundle?: string; languages?: string[] | "all" };
const ENTRIES: Entry[] = JSON.parse(readFileSync(join(REAL_STANDARDS, "sync/manifest.json"), "utf8")).files;
const BUNDLE = ENTRIES.filter((e) => e.bundle === "write-guard");
const KIT = readFileSync(join(REAL_STANDARDS, "hooks/kit.txt"), "utf8").trim().split("\n");
const CONFIGS = Object.entries(AGENTS).filter(([name]) => name !== "claude");
/** The path a generated config has in a repository. */
const inRepo = (file: string) => file.replace(/^generated\//, "");

type File = { path: string; state: string; detail?: string };
const states = (r: ReturnType<typeof sync>) => new Map((r.json.files as File[]).map((f) => [f.path, f]));

function empty(): string {
  const dir = tmp("std-guard-");
  put(dir, "README.md", "hello\n");
  return dir;
}

test("the bundle is the kit and every agent's config, each from the file generate.ts and CI check", () => {
  const wanted = [
    ...[...KIT, "hooks/kit.txt"].map((f) => [`standards/${f}`, f]),
    ...CONFIGS.map(([, a]) => [inRepo(a.file), `hooks/${a.file}`]),
  ];
  assert.deepEqual(BUNDLE.map((e) => [e.path, e.source]).sort(), wanted.sort());
});

test("the shared Biome config leaves the synced guard alone", () => {
  const biome = JSON.parse(readFileSync(join(REAL_STANDARDS, "typescript/biome.shared.json"), "utf8"));
  assert.ok(biome.files.includes.includes("!**/standards/hooks"));
});

for (const kind of ["node", "python", "rust", "other"]) {
  test(`${kind}: a sync brings the whole bundle, and each agent's command then judges a write there`, (t) => {
    const target = kind === "other" ? empty() : makeTarget(kind);
    spawnSync("git", ["-C", target, "init", "-q"]);
    spawnSync("git", ["-C", target, "remote", "add", "origin", "https://github.com/TanksterAI/example.git"]);
    const r = sync(REAL_STANDARDS, target, "--write");
    assert.equal(r.code, 0, r.stderr);
    for (const e of BUNDLE) assert.ok(exists(target, e.path), e.path);
    const again = sync(REAL_STANDARDS, target, "--check");
    assert.equal(again.code, 0, again.stdout);
    assert.deepEqual(again.json.warnings ?? [], [], "the kit is not taken for a language of the repository");
    // CI installs it; a run that must use the real tools fails without it instead of skipping.
    if (spawnSync("ast-grep", ["--version"]).error && !process.env.REQUIRE_HEADS) return t.skip("ast-grep is not installed");
    const config = JSON.parse(read(target, ".codex/hooks.json"));
    const command: string = config.hooks.PreToolUse[0].hooks[0].command;
    const samples = { "a.ts": "try {\n  run();\n} catch {}\n", "a.py": "# ast-grep-ignore\n", "a.go": "// TICKET-123\n", "a.rs": "// ast-grep-ignore\n" };
    for (const [name, content] of Object.entries(samples)) {
      const patch = ["*** Begin Patch", `*** Add File: ${name}`, ...content.trimEnd().split("\n").map((l) => `+${l}`), "*** End Patch"].join("\n");
      const judged = spawnSync("sh", ["-c", command], { cwd: target, input: JSON.stringify({ cwd: target, tool_input: { command: patch } }), encoding: "utf8" });
      assert.equal(judged.status, 2, `${name}: ${judged.stderr}`);
      assert.match(judged.stderr, /would add findings/, name);
    }
  });
}

test("a synced repository with no origin of ours warns and allows, whichever agent asks", () => {
  const target = makeTarget("node");
  spawnSync("git", ["-C", target, "init", "-q"]);
  assert.equal(sync(REAL_STANDARDS, target, "--write").code, 0);
  for (const [name, agent] of CONFIGS) {
    const command = /"command": (".*write-guard.*")/.exec(JSON.stringify(agent.config(), null, 1))?.[1];
    assert.ok(command, name);
    const r = spawnSync("sh", ["-c", JSON.parse(command) as string], { cwd: target, input: "{}", encoding: "utf8" });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(r.stdout, agent.allow.stdout, name);
    assert.match(r.stderr, /this write is not judged/, name);
  }
});

for (const [name, agent] of CONFIGS) {
  test(`${name}: a repository's own config is never written over, and nothing of the bundle goes in beside it`, () => {
    const target = empty();
    const path = inRepo(agent.file);
    put(target, path, '{"own":true}\n');
    const r = sync(REAL_STANDARDS, target, "--write");
    assert.equal(r.code, 3, r.stderr);
    assert.equal(read(target, path), '{"own":true}\n');
    for (const e of BUNDLE.filter((x) => x.path !== path)) assert.ok(!exists(target, e.path), e.path);
    assert.match(states(r).get("standards/hooks/write-guard.ts")?.detail ?? "", /together or not at all/);
    assert.ok(exists(target, ".editorconfig"), "what is not in the bundle is still synced");
  });
}

test("files a language needs anyway are written while the bundle is held back", () => {
  const target = makeTarget("node");
  put(target, ".gemini/settings.json", "{}\n");
  assert.equal(sync(REAL_STANDARDS, target, "--write").code, 3);
  assert.ok(exists(target, "standards/lint/house.mjs"));
  assert.ok(exists(target, "standards/lint/lint.config.json"));
  assert.ok(!exists(target, "standards/python/versions.toml"));
  assert.ok(!exists(target, "standards/hooks/kit.txt"));
});

for (const folder of [".codex", ".cursor", ".gemini", ".agents", "standards"]) {
  test(`a file where the ${folder} folder goes holds the whole bundle back`, () => {
    const target = empty();
    put(target, folder, "a file\n");
    const r = sync(REAL_STANDARDS, target, "--write");
    assert.equal(r.code, 3, r.stderr);
    for (const e of BUNDLE.filter((x) => !x.path.startsWith(`${folder}/`))) assert.ok(!exists(target, e.path), e.path);
    assert.equal(read(target, folder), "a file\n");
  });
}

test("a file where .github goes stops the run before anything is written", () => {
  const target = empty();
  put(target, ".github", "a file\n");
  const r = sync(REAL_STANDARDS, target, "--write");
  assert.equal(r.code, 2, r.stdout);
  assert.match(r.stderr, /\.github is not a directory/);
  assert.ok(!exists(target, ".editorconfig"));
});

test("a repository's own file inside the kit holds every config back", () => {
  const target = empty();
  put(target, "standards/hooks/write-guard.ts", "// mine\n");
  assert.equal(sync(REAL_STANDARDS, target, "--write").code, 3);
  for (const [, agent] of CONFIGS) assert.ok(!exists(target, inRepo(agent.file)));
});

test("a synced config the repository then edits is kept, and stays kept", () => {
  const target = makeTarget("node");
  assert.equal(sync(REAL_STANDARDS, target, "--write").code, 0);
  const own = '{"hooks":{"own":[]}}\n';
  put(target, ".codex/hooks.json", own);
  rmSync(join(target, ".cursor/hooks.json"));
  const lock = read(target, ".github/standards.lock");
  for (let i = 0; i < 2; i++) {
    const r = sync(REAL_STANDARDS, target, "--write");
    assert.equal(r.code, 3, r.stderr);
    assert.equal(states(r).get(".codex/hooks.json")?.state, "blocked");
    assert.equal(states(r).get(".cursor/hooks.json")?.state, "blocked");
  }
  assert.equal(read(target, ".codex/hooks.json"), own);
  assert.ok(!exists(target, ".cursor/hooks.json"));
  assert.equal(read(target, ".github/standards.lock"), lock);
});
