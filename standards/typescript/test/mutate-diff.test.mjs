import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { copy, makeAdoptedNodeProject, run } from "./helpers.mjs";

const git = (dir, ...args) =>
  run("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
    cwd: dir,
  });

/** An adopted project with main committed and a feature branch checked out. */
function branchedProject() {
  const dir = makeAdoptedNodeProject({ "mutate-diff.mjs": copy("mutate-diff.mjs") });
  git(dir, "add", ".");
  assert.equal(git(dir, "commit", "-q", "-m", "chore: baseline").status, 0);
  git(dir, "checkout", "-q", "-b", "feature");
  return dir;
}

const print = (dir, ...args) =>
  run("node", ["mutate-diff.mjs", "--base", "main", "--print", ...args], { cwd: dir });

test("lists only changed files that the stryker config mutates", () => {
  const dir = branchedProject();
  appendFileSync(join(dir, "src", "clamp.ts"), "// touched\n");
  appendFileSync(join(dir, "test", "clamp.test.ts"), "// touched\n");
  appendFileSync(join(dir, "package.json"), "\n");
  const result = print(dir);
  assert.equal(result.status, 0, result.out);
  assert.equal(result.out.trim(), "src/clamp.ts");
});

test("includes committed, uncommitted and new files", () => {
  const dir = branchedProject();
  appendFileSync(join(dir, "src", "clamp.ts"), "// committed\n");
  git(dir, "commit", "-qam", "feat: change");
  writeFileSync(join(dir, "src", "added.ts"), "export const added = 1;\n");
  appendFileSync(join(dir, "src", "index.ts"), "// dirty\n");
  const result = print(dir);
  assert.deepEqual(result.out.trim().split(","), ["src/added.ts", "src/clamp.ts", "src/index.ts"]);
});

test("prints nothing and succeeds when no mutable file changed", () => {
  const dir = branchedProject();
  appendFileSync(join(dir, "README.md"), "docs\n");
  const result = print(dir);
  assert.equal(result.status, 0, result.out);
  assert.equal(result.out.trim(), "");
});

test("--lines narrows each file to the changed line ranges", () => {
  const dir = branchedProject();
  const file = join(dir, "src", "clamp.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace("Math.min(Math.max", "Math.min(Math.max"));
  appendFileSync(file, "export const extra = 1;\n");
  const result = print(dir, "--lines");
  assert.match(result.out.trim(), /^src\/clamp\.ts:\d+-\d+$/, result.out);
});

test("without --print it runs a diff-scoped, incremental Stryker run", () => {
  const dir = branchedProject();
  const file = join(dir, "src", "clamp.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace("Math.min(", "Math.min(  "));
  const result = run("node", ["mutate-diff.mjs", "--base", "main"], {
    cwd: dir,
    timeout: 5 * 60_000,
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Mutation score/i);
  assert.match(result.out, /clamp\.ts/);
  assert.doesNotMatch(result.out, /index\.ts/);
});

test("without a change it skips Stryker and says so", () => {
  const dir = branchedProject();
  const result = run("node", ["mutate-diff.mjs", "--base", "main"], { cwd: dir });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /no .*to mutate/i);
});

test("an unknown base ref is an error, not a silent full run", () => {
  const dir = branchedProject();
  const result = run("node", ["mutate-diff.mjs", "--base", "does-not-exist", "--print"], {
    cwd: dir,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.out, /does-not-exist/);
});
