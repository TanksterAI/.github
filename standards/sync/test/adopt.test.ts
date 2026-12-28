// The adoption script's own decisions: what it merges, what it leaves alone, and the debt guard it installs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { DEBT_GUARD, addQualityJob, adopt, mergePackage } from "../adopt.ts";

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
  # What the tests run on.

  ci:
    runs-on: x
  # The required check.
  ci-gate:
    if: always()
    needs: [ci]
    runs-on: x
    steps:
      - if: contains(needs.*.result, 'failure')
        run: exit 1
`;

test("the quality job goes above ci-gate's comment, once, and into its needs", () => {
  const once = addQualityJob(workflow, "a".repeat(40));
  assert.equal(once.match(/^ {2}ci:$/gm)?.length, 1);
  assert.equal(once.match(/What the tests run on/g)?.length, 1);
  assert.match(once, /^ {4}needs: \[ci, quality\]$/m);
  assert.match(once, /\n  # The required check\.\n  ci-gate:/);
  assert.ok(once.startsWith(workflow.slice(0, workflow.indexOf("  # The required"))));
  assert.equal(addQualityJob(once, "b".repeat(40)), once.replace("a".repeat(40), "b".repeat(40)));
  // An earlier version of the debt step is brought up to date.
  assert.equal(addQualityJob(once.replace('git("rev-parse"', "old("), "a".repeat(40)), once);
  // A dropped need is put back.
  assert.equal(addQualityJob(once.replace("[ci, quality]", "[ci]"), "a".repeat(40)), once);
});

test("ci-gate's needs are never taken from a later job", () => {
  const blockList = workflow.replace("    needs: [ci]\n", "    needs:\n      - ci\n") + "  after:\n    needs: [ci]\n    runs-on: x\n";
  assert.throws(() => addQualityJob(blockList, "a"), /needs/);
});

test("a workflow it cannot edit safely is refused", () => {
  assert.throws(() => addQualityJob("jobs:\n  ci:\n", "a"), /no ci-gate job/);
  assert.throws(() => addQualityJob(workflow.replace("    if: always()\n", ""), "a"), /does not fail/);
  const ours = addQualityJob(workflow, "a".repeat(40));
  for (const changed of [
    ours.replace("lane: enforce", "lane: advisory"),
    ours.replace("    name: quality\n", "    name: quality\n    continue-on-error: true\n"),
    workflow.replace("    runs-on: x\n  # The", "    runs-on: x\n    steps:\n      - uses: TanksterAI/.github/.github/actions/quality@v1\n  # The"),
  ]) {
    assert.throws(() => addQualityJob(changed, "b".repeat(40)), /did not write/);
  }
});

/** A repository to adopt, with stand-ins for npm and the two tools adopt() calls directly. */
function repository(t: TestContext, files: Record<string, unknown> = {}, npm = "exit 0") {
  const root = mkdtempSync(join(tmpdir(), "adoptee-"));
  const dir = join(root, "repo");
  const bin = join(root, "bin");
  const path = process.env["PATH"];
  t.after(() => {
    process.env["PATH"] = path;
    rmSync(root, { recursive: true, force: true });
  });
  const write = (name: string, value: unknown) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
  };
  const program = (file: string, body: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };
  program(join(bin, "npm"), npm);
  const report = JSON.stringify({ diagnostics: [{ severity: "error", category: "lint/style/noVar" }, { severity: "error", category: "lint/style/useConst" }] });
  program(join(dir, "node_modules/.bin/biome"), `echo '${report}'`);
  program(join(dir, "node_modules/.bin/knip"), "exit 0");
  const all = {
    ".gitignore": "node_modules\n",
    "package.json": { name: "x", private: true, scripts: { test: "node --test" } },
    ".github/workflows/ci.yml": workflow,
    "src/a.ts": "export const a = 1;\n",
    ...files,
  };
  for (const [name, value] of Object.entries(all)) write(name, value);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  process.env["PATH"] = `${bin}${delimiter}${path}`;
  const options = { target: dir, verbatim: ["src/a.ts"], commit: false, install: false, check: false, log: () => {} };
  return {
    dir,
    options,
    commit: () => (git("add", "-A"), git("commit", "-qm", "stopped")),
    run: () => adopt({ ...options, ref: "a".repeat(40) }),
    text: (name: string) => readFileSync(join(dir, name), "utf8"),
    json: (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8")),
    status: () => git("status", "--porcelain"),
  };
}

test("adopt() keeps the repository's Biome overrides, rules, rule options and coverage floor", (t) => {
  const own = { includes: ["gen/**"], linter: { enabled: false } };
  const repo = repository(t, {
    "biome.json": {
      extends: ["./biome.shared.json"],
      overrides: [own],
      linter: { rules: { style: { noEnum: "error", useConst: { level: "error", options: { x: 1 } } } } },
    },
    ".github/quality.json": { version: 1, floors: { coverage_lines: 71 } },
  });
  repo.run();
  const biome = repo.json("biome.json");
  assert.deepEqual(biome.overrides, [own, { includes: ["src/a.ts"], formatter: { enabled: false }, assist: { enabled: false } }]);
  assert.deepEqual(biome.linter.rules.style, { noEnum: "error", useConst: { level: "warn", options: { x: 1 } }, noVar: "warn" });
  assert.deepEqual(repo.json(".github/quality.json").floors, { coverage_lines: 71 });
  assert.match(repo.text(".github/workflows/ci.yml"), /needs: \[ci, quality\]/);
  assert.match(repo.text(".github/workflows/ci.yml"), /lane: enforce/);
});

test("adopt() drops only the kit's own seed floor when nothing measures one", (t) => {
  const repo = repository(t);
  repo.run();
  assert.equal(repo.json(".github/quality.json").floors, undefined);
});

test("adopt() refuses a workflow it cannot gate before it changes anything", (t) => {
  const advisory = workflow.replace("  # The required", "  quality:\n    steps:\n      - uses: TanksterAI/.github/.github/actions/quality@v1\n        with:\n          lane: advisory\n  # The required");
  const repo = repository(t, { ".github/workflows/ci.yml": advisory });
  assert.throws(() => repo.run(), /did not write/);
  assert.equal(repo.status(), "");
});

/** An npm whose test:coverage prints the table Node prints as a tree, and fails while ../fail exists. */
function coverage(rows: string[]) {
  const table = ["file | line % |", ...rows, "all files | 91.50 |"].map((row) => `# ${row}`).join("\n");
  return `case "$*" in
  *test:coverage*) [ ! -e ../fail ] || exit 1
    echo '${table}' ;;
  *lint:ratchet:update*) echo '{}' > lint-ratchet.json ;;
esac`;
}

test("adopt() pins no floor while a file that shares a measured one's name is unmeasured", (t) => {
  const files = { "src/b/same.ts": "export const b = 1;\n", "src/other.ts": "export const o = 1;\n" };
  const rows = ["src | |", " a.ts | 100.00 |", " a | |", "  a-other.ts | 100.00 |", "  same.ts | 100.00 |"];
  const repo = repository(t, { ...files, "src/a/same.ts": "export const s = 1;\n", "src/a/a-other.ts": "export const x = 1;\n" }, coverage(rows));
  repo.run();
  assert.equal(repo.json(".github/quality.json").floors, undefined);
});

test("adopt() run again after its coverage run failed still sets the measured floor", (t) => {
  const repo = repository(t, {}, coverage(["src | |", " a.ts | 91.50 |"]));
  const fail = join(repo.dir, "..", "fail");
  writeFileSync(fail, "");
  assert.throws(() => repo.run(), /exited 1/);
  rmSync(fail);
  repo.commit();
  repo.run();
  assert.deepEqual(repo.json(".github/quality.json").floors, { coverage_lines: 91 });
});

test("adopt() refuses a target whose Git status it cannot read, before it writes", (t) => {
  const repo = repository(t);
  rmSync(join(repo.dir, ".git"), { recursive: true });
  assert.throws(() => repo.run(), /git status failed/);
  assert.equal(existsSync(join(repo.dir, ".github/quality.json")), false);
});

test("adopt() finds ci-gate under a header with a comment", (t) => {
  const repo = repository(t, { ".github/workflows/ci.yml": workflow.replace("  ci-gate:", "  ci-gate: # required") });
  repo.run();
  assert.match(repo.text(".github/workflows/ci.yml"), /needs: \[ci, quality\]/);
});

test("adopt() leaves the target untouched when the standards cannot give a commit to pin", async (t) => {
  const copy = mkdtempSync(join(tmpdir(), "standards-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(resolve(import.meta.dirname, "../.."), copy, { recursive: true });
  const unpinned: typeof import("../adopt.ts") = await import(pathToFileURL(join(copy, "sync", "adopt.ts")).href);
  const repo = repository(t);
  assert.throws(() => unpinned.adopt(repo.options), /no commit of main to pin/);
  assert.equal(repo.status(), "");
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

test("the debt guard holds a missing or deleted baseline, and fails on what it cannot read", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
  const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  const run = (base = "HEAD") => spawnSync(process.execPath, ["-e", DEBT_GUARD], { cwd: dir, env: { ...process.env, BASE: base }, encoding: "utf8" });
  git("init", "-q");
  git("commit", "-qm", "empty", "--allow-empty");
  write("lint-ratchet.json", { banner: 2 });
  assert.equal(run().status, 0);
  git("add", "-A");
  git("commit", "-qm", "base");
  write("eslint-suppressions.json", { "a.ts": { "no-let": { count: 1 } } });
  assert.match(run().stdout, /no-let 0 -> 1/);
  rmSync(join(dir, "eslint-suppressions.json"));
  rmSync(join(dir, "lint-ratchet.json"));
  assert.match(run().stdout, /lint-ratchet\.json was deleted/);
  write("lint-ratchet.json", { banner: "many" });
  assert.equal(run().status, 1);
  assert.notEqual(run("no-such-commit").status, 0);
});
