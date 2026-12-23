// The synced lefthook.yml is only a gate where lefthook is installed. Every language has a pinned way to get it,
// and a hook that cannot find it fails the commit instead of passing it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REAL_STANDARDS } from "./helpers.mjs";

const std = (rel) => readFileSync(join(REAL_STANDARDS, rel), "utf8");
const pinned = JSON.parse(std("typescript/versions.json")).tools.lefthook;
const quoted = (rel, key) => new RegExp(`^${key} = "([^"]+)"`, "m").exec(std(rel))?.[1];

test("a hook that cannot find lefthook fails instead of passing", () => {
  assert.match(std("check/lefthook.yml"), /^assert_lefthook_installed: true$/m);
});

test("typescript: every package fragment brings lefthook", () => {
  const { profiles } = JSON.parse(std("typescript/package-scripts.json"));
  for (const [name, profile] of Object.entries(profiles))
    assert.ok(profile.devDependencies.includes("lefthook"), name);
});

test("python: the dev group brings lefthook at the same version", () => {
  assert.equal(quoted("python/versions.toml", "lefthook"), pinned);
  const group = /^\[dev-group\]\ntools = (\[[^\]]*\])/m.exec(std("python/versions.toml"))[1];
  assert.ok(JSON.parse(group).includes("lefthook"), group);
});

test("rust: the versions file pins the same lefthook and the README says how to install it", () => {
  assert.equal(quoted("rust/versions.toml", "lefthook"), pinned);
  assert.match(std("rust/README.md"), /npm install --global[^\n]*lefthook/);
  assert.match(std("rust/README.md"), /lefthook install/);
});

test("the commit hook relocks each kind of lockfile, without install scripts", () => {
  const commit = std("check/lefthook.yml").split("\npre-push:")[0];
  assert.match(commit, /npm@\d+\.\d+\.\d+ install --package-lock-only --ignore-scripts[^\n]*git add package-lock\.json/);
  assert.match(commit, /uv lock && git add uv\.lock/);
  assert.match(commit, /cargo update --workspace && git add Cargo\.lock/);
});

// Runs the hook's own shell text in a real repository with local path dependencies.
test("the npm relock job stages the lockfile, and refuses manifests that are not staged", () => {
  const script = /name: relock package-lock\.json\n.*\n\s*run: \|\n((?: {8}.*\n)+)/.exec(std("check/lefthook.yml"))[1];
  const root = mkdtempSync(join(tmpdir(), "relock-"));
  const put = (file, value) => {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), `${JSON.stringify(value, null, 2)}\n`);
  };
  const sh = (command) => spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8" });
  const manifest = (dependencies) => ({ name: "app", version: "1.0.0", dependencies });
  try {
    for (const name of ["one", "two"]) put(`deps/${name}/package.json`, { name, version: "1.0.0" });
    put("package.json", manifest({ one: "file:deps/one" }));
    assert.equal(sh("npm install --package-lock-only --ignore-scripts").status, 0);
    sh("git init -q && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm start");
    put("package.json", manifest({ one: "file:deps/one", two: "file:deps/two" }));
    sh("git add package.json");
    put("other/package.json", manifest({}));
    const refused = sh(script);
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /not staged/);
    rmSync(join(root, "other"), { recursive: true });
    const done = sh(script);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(sh("git diff --cached --name-only").stdout, "package-lock.json\npackage.json\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the documented npm gate fails a repository that has no committed lockfile", () => {
  const gate = /^.*install --package-lock-only.*git diff --exit-code.*$/m.exec(std("check/README.md"))[0];
  const root = mkdtempSync(join(tmpdir(), "gate-"));
  const sh = (command) => spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8" });
  try {
    writeFileSync(join(root, "package.json"), '{ "name": "app", "version": "1.0.0" }\n');
    sh("git init -q && git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm start");
    assert.notEqual(sh(gate.replace(/npx --yes npm@\S+/, "npm")).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
