// The adoption script's own decisions: what it merges, what it leaves alone, and the debt guard it installs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEBT_GUARD, addQualityJob, mergePackage } from "../adopt.ts";

const fragment = {
  scripts: { lint: "biome lint .", test: "vitest run", "test:coverage": "vitest run --coverage", types: "wrangler types", typecheck: "tsc" },
  dependencies: { "ts-pattern": "1.0.0" },
  devDependencies: { vitest: "1.0.0", typescript: "npm:@typescript/typescript6@6.0.0", wrangler: "4.0.0", knip: "1.0.0" },
};

test("a node:test repository keeps its scripts and versions, and gets no Vitest", () => {
  const before = {
    scripts: { test: "vite build && node --test test/*.test.ts", typecheck: "wrangler types --strict-vars=false && tsc -p ." },
    devDependencies: { typescript: "7.0.0", wrangler: "3.0.0" },
  };
  const { pkg, nodeTest } = mergePackage(before, fragment);
  assert.equal(nodeTest, true);
  assert.equal(pkg.scripts["test"], before.scripts.test);
  assert.equal(pkg.scripts["types"], "wrangler types --strict-vars=false");
  assert.match(pkg.scripts["test:coverage"] ?? "", /^vite build && node --test --experimental-test-coverage .*QUALITY_COVERAGE_LINES/);
  assert.deepEqual(pkg.devDependencies, { knip: "1.0.0", typescript: "npm:@typescript/typescript6@6.0.0", wrangler: "3.0.0" });
});

test("merging twice changes nothing more", () => {
  const once = mergePackage({ scripts: {} }, fragment).pkg;
  assert.deepEqual(mergePackage(once, fragment).pkg, once);
});

test("the vulnerable versions are overridden without replacing the repository's own overrides", () => {
  const own = { ws: "8.23.1", "deepmerge-ts": "9.0.0" };
  assert.deepEqual(mergePackage({ overrides: own }, fragment).pkg["overrides"], {
    ...own,
    "@stryker-mutator/core": { minimatch: "^11.0.8" },
    qs: "^6.16.1",
  });
  const direct = mergePackage({ dependencies: { qs: "6.16.1" } }, fragment).pkg["overrides"] as Record<string, unknown>;
  assert.equal(direct["qs"], undefined);
});

const workflow = `jobs:
  ci:
    runs-on: x
  # The required check.
  ci-gate:
    needs: [ci]
    runs-on: x
`;

test("the quality job goes into ci-gate's needs, and a second run only moves the pin", () => {
  const once = addQualityJob(workflow, "a".repeat(40));
  assert.match(once, /^ {4}needs: \[ci, quality\]$/m);
  assert.match(once, /\n  # The required check\.\n  ci-gate:/);
  assert.equal(addQualityJob(once, "b".repeat(40)), once.replace("a".repeat(40), "b".repeat(40)));
});

test("a workflow it cannot edit safely is refused", () => {
  assert.throws(() => addQualityJob("jobs:\n  ci:\n", "a"), /no ci-gate job/);
  assert.throws(() => addQualityJob("jobs:\n  ci-gate:\n    needs:\n      - ci\n", "a"), /needs/);
});

test("the debt guard passes a shrinking or renamed baseline and fails a raised one", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
  const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  const run = () => spawnSync(process.execPath, ["-e", DEBT_GUARD], { cwd: dir, env: { ...process.env, BASE: "HEAD" }, encoding: "utf8" });
  git("init", "-q");
  write("lint-ratchet.json", { banner: 2 });
  write("eslint-suppressions.json", { "a.ts": { "no-let": { count: 2 } } });
  git("add", "-A");
  git("commit", "-qm", "base");
  write("lint-ratchet.json", { banner: 1 });
  write("eslint-suppressions.json", { "b.ts": { "no-let": { count: 2 } } });
  assert.equal(run().status, 0);
  write("lint-ratchet.json", { banner: 3 });
  write("eslint-suppressions.json", { "b.ts": { "no-let": { count: 2 }, "no-var": { count: 1 } } });
  const raised = run();
  assert.equal(raised.status, 1);
  assert.match(raised.stdout, /banner 2 -> 3\n.*no-var 0 -> 1/s);
});
