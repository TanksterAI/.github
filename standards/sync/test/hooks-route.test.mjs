// The synced lefthook.yml is only a gate where lefthook is installed. Every language has a pinned way to get it,
// and a hook that cannot find it fails the commit instead of passing it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("the hooks write lockfiles at commit time, check them before a push, and the script is shipped", () => {
  const hooks = std("check/lefthook.yml");
  const [commit, push] = hooks.slice(hooks.indexOf("\npre-commit:")).split("\npre-push:");
  assert.match(commit, /node standards\/check\/lockfile\.mjs update/);
  assert.match(push, /node standards\/check\/lockfile\.mjs check/);
  const { files } = JSON.parse(std("sync/manifest.json"));
  assert.ok(files.some((f) => f.path === "standards/check/lockfile.mjs" && f.languages === "all"));
});
