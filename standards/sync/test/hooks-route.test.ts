// The synced lefthook.yml is only a gate where lefthook is installed. Every language has a pinned way to get it,
// and a hook that cannot find it fails the commit instead of passing it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REAL_STANDARDS } from "./helpers.mjs";

const std = (rel: string) => readFileSync(join(REAL_STANDARDS, rel), "utf8");
const pinned = JSON.parse(std("typescript/versions.json")).tools.lefthook;
/** The first capture of `re` in `text`; a file that no longer has it fails the test. */
const capture = (re: RegExp, text: string) => re.exec(text)?.[1] ?? assert.fail(`nothing matches ${re}`);
const quoted = (rel: string, key: string) => new RegExp(`^${key} = "([^"]+)"`, "m").exec(std(rel))?.[1];

test("a hook that cannot find lefthook fails instead of passing", () => {
  assert.match(std("check/lefthook.yml"), /^assert_lefthook_installed: true$/m);
});

test("typescript: every package fragment brings lefthook", () => {
  const { profiles } = JSON.parse(std("typescript/package-scripts.json")) as {
    profiles: Record<string, { devDependencies: string[] }>;
  };
  for (const [name, profile] of Object.entries(profiles))
    assert.ok(profile.devDependencies.includes("lefthook"), name);
});

test("python: the dev group brings lefthook at the same version", () => {
  assert.equal(quoted("python/versions.toml", "lefthook"), pinned);
  const group = capture(/^\[dev-group\]\ntools = (\[[^\]]*\])/m, std("python/versions.toml"));
  assert.ok(JSON.parse(group).includes("lefthook"), group);
});

test("python: a repository made from the template gets every tool of the gate, lefthook among them", () => {
  const dev = JSON.parse(capture(/^dev = (\[[^\]]*\])$/m, std("template/lang/python/pyproject.toml"))) as string[];
  const group = JSON.parse(capture(/^\[dev-group\]\ntools = (\[[^\]]*\])/m, std("python/versions.toml")));
  for (const tool of group) assert.ok(dev.some((d: string) => d.split("==")[0] === tool), tool);
  assert.ok(dev.includes(`ast-grep-cli==${quoted("python/versions.toml", "ast-grep-cli")}`), dev.join(", "));
});

test("rust: the versions file pins the same lefthook and the README says how to install it", () => {
  assert.equal(quoted("rust/versions.toml", "lefthook"), pinned);
  assert.match(std("rust/README.md"), /npm install --global[^\n]*lefthook/);
  assert.match(std("rust/README.md"), /lefthook install/);
});
