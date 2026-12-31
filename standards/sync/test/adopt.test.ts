// The adoption script's own decisions: what it merges, what it leaves alone, and the job it installs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { addQualityJob, adopt, mergePackage } from "../adopt.ts";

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
      - if: contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')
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
  // A dropped need is put back.
  assert.equal(addQualityJob(once.replace("[ci, quality]", "[ci]"), "a".repeat(40)), once);
});

test("a run that is not a pull request is judged against the default branch, and an earlier job is brought up to date", () => {
  const now = addQualityJob(workflow, "a".repeat(40));
  assert.match(now, /base-ref: \$\{\{ github\.base_ref \|\| github\.event\.repository\.default_branch \}\}$/m);
  assert.doesNotMatch(now, /ref_name/);
  const earlier = now.replace(
    /( +# A pull request is judged[^\n]*\n +# other branch[^\n]*\n +base-ref: )[^\n]*\n/,
    "          # On a push there is no pull request to name the base, so the branch itself is compared.\n" +
      "          base-ref: ${{ github.base_ref || github.ref_name }}\n",
  );
  assert.notEqual(earlier, now);
  assert.equal(addQualityJob(earlier, "a".repeat(40)), now);
  // A base the repository chose for itself is not this script's job to overwrite.
  const own = now.replace("github.event.repository.default_branch", "'release'");
  assert.throws(() => addQualityJob(own, "a".repeat(40)), /did not write/);
});

test("ci-gate's needs are never taken from a later job", () => {
  const blockList = workflow.replace("    needs: [ci]\n", "    needs:\n      - ci\n") + "  after:\n    needs: [ci]\n    runs-on: x\n";
  assert.throws(() => addQualityJob(blockList, "a"), /needs/);
});

test("a workflow it cannot edit safely is refused", () => {
  assert.throws(() => addQualityJob("jobs:\n  ci:\n", "a"), /no ci-gate job/);
  assert.throws(() => addQualityJob(workflow.replace("    if: always()\n", ""), "a"), /nothing more/);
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
    ".nvmrc": "26\n",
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

// One unmeasured file in each, so that only the way names are compared decides the result.
for (const [shares, unmeasured, measured] of [
  ["a measured file's name", "src/b/same.ts", ["src/a/same.ts"]],
  ["the end of a measured file's name", "src/a/other.ts", ["src/a/a-other.ts"]],
] as const) {
  test(`adopt() pins no floor while the one unmeasured file shares ${shares}`, (t) => {
    const files = Object.fromEntries([unmeasured, ...measured].map((path) => [path, "export const x = 1;\n"]));
    const rows = ["src | |", " a.ts | 100.00 |", " a | |", ...measured.map((path) => `  ${path.split("/").at(-1)} | 100.00 |`)];
    const repo = repository(t, files, coverage(rows));
    repo.run();
    assert.equal(repo.json(".github/quality.json").floors, undefined);
  });
}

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

test("only the whole --test option marks a node:test script, and the other test options stay", () => {
  const filtered = { scripts: { test: "node --test-name-pattern=selected --test a.test.mjs" } };
  assert.match(mergePackage(filtered, fragment).pkg.scripts["test:coverage"] ?? "", /^node --test-name-pattern=selected --test --experimental-test-coverage .* a\.test\.mjs$/);
  assert.equal(mergePackage({ scripts: { test: "node --test-reporter=spec a.mjs" } }, fragment).nodeTest, false);
});

test("an alias for a package in dependencies replaces it there, with no second entry", () => {
  const { pkg } = mergePackage({ dependencies: { typescript: "7.0.0" } }, fragment);
  assert.equal(pkg.dependencies["typescript"], "npm:@typescript/typescript6@6.0.0");
  assert.equal(pkg.devDependencies["typescript"], undefined);
});

test("adopt() gives a node:test repository no Vitest configuration, and Stryker's command runner", (t) => {
  const repo = repository(t);
  repo.run();
  assert.equal(existsSync(join(repo.dir, "vitest.config.ts")), false);
  assert.equal(repo.json("stryker.config.json").commandRunner.command, "npm test");
});

test("adopt() keeps the repository's Stryker and typed lint configurations", (t) => {
  const stryker = { testRunner: "command", commandRunner: { command: "make test" }, mutate: ["lib/**/*.ts"], thresholds: { break: 95 } };
  const typed = "export default [{ ignores: ['own/**'] }];\n";
  const repo = repository(t, { "stryker.config.json": stryker, "eslint.typed.config.mjs": typed, "tsconfig.a.json": "{}", "tsconfig.b.json": "{}" });
  repo.run();
  assert.deepEqual(repo.json("stryker.config.json"), stryker);
  assert.equal(repo.text("eslint.typed.config.mjs"), typed);
});

test("adopt() lists every project in the typed lint configuration it seeded", (t) => {
  const repo = repository(t, { "tsconfig.a.json": "{}" });
  repo.run();
  assert.match(repo.text("eslint.typed.config.mjs"), /'tsconfig\.a\.json','tsconfig\.json'/);
});

test("adopt() leaves agent settings out of the formatter", (t) => {
  const repo = repository(t, { ".claude/settings.json": '{"a":1}' });
  repo.run();
  assert.deepEqual(repo.json("biome.json").overrides.at(-1).includes, ["src/a.ts", ".claude/settings.json"]);
  assert.equal(repo.text(".claude/settings.json"), '{"a":1}');
});

/** adopt() must refuse with this message and leave the checkout as it was. */
function refuses(t: TestContext, files: Record<string, unknown>, message: RegExp) {
  const repo = repository(t, files);
  assert.throws(() => repo.run(), message);
  assert.equal(repo.status(), "");
  return repo;
}

test("adopt() refuses a repository without .nvmrc before it writes", (t) => {
  const repo = repository(t);
  rmSync(join(repo.dir, ".nvmrc"));
  repo.commit();
  assert.throws(() => repo.run(), /no \.nvmrc/);
  assert.equal(repo.status(), "");
});

test("adopt() refuses a lefthook.yml with its own extends before it writes", (t) => {
  refuses(t, { "lefthook.yml": "extends:\n  - own.yml\n" }, /already has extends/);
});

test("adopt() refuses another format of a configuration it has to edit, before it writes", (t) => {
  refuses(t, { "biome.jsonc": "{}" }, /biome\.jsonc/);
  refuses(t, { "knip.ts": "export default {};\n" }, /knip\.ts/);
});

test("adopt() refuses, before it writes, a repository's own file where a control has to go", (t) => {
  refuses(t, { "standards/check/check.mjs": "process.exit(0);\n" }, /standards\/check\/check\.mjs/);
  refuses(t, { "lefthook.yaml": "pre-commit: {}\n" }, /lefthook\.yml/);
});

test("adopt() keeps a repository's own .editorconfig and hooks", (t) => {
  const repo = repository(t, { ".editorconfig": "root = true\n", "lefthook.yml": "pre-commit: {}\n" });
  repo.run();
  assert.equal(repo.text(".editorconfig"), "root = true\n");
  assert.match(repo.text("lefthook.yml"), /standards\/check\/lefthook\.yml/);
});

test("adopt() never writes through a symlink", (t) => {
  for (const linked of [".github/workflows/ci.yml", "package.json", ".github"]) {
    const repo = repository(t);
    const outside = join(repo.dir, "..", "outside");
    renameSync(join(repo.dir, linked), outside);
    symlinkSync(outside, join(repo.dir, linked));
    repo.commit();
    const file = linked === ".github" ? join(outside, "workflows/ci.yml") : outside;
    const before = readFileSync(file, "utf8");
    assert.throws(() => repo.run(), /symlink/);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(repo.status(), "");
  }
});

test("adopt() sets no floor, and does not abort, without a src folder", (t) => {
  const repo = repository(t, {}, coverage(["lib | |", " a.ts | 100.00 |"]));
  rmSync(join(repo.dir, "src"), { recursive: true });
  repo.commit();
  repo.run();
  assert.equal(repo.json(".github/quality.json").floors, undefined);
});

test("adopt() sets no floor for a test:coverage of the repository's own that ignores it", (t) => {
  const own = { name: "x", private: true, scripts: { test: "node --test", "test:coverage": "c8 npm test" } };
  const repo = repository(t, { "package.json": own }, coverage(["src | |", " a.ts | 100.00 |"]));
  repo.run();
  assert.equal(repo.json(".github/quality.json").floors, undefined);
});

const condition = "contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')";
const ownStep = (dash = "      ") =>
  `${dash}- name: A needed job failed or was cancelled (shared quality kit)\n${dash}  if: ${condition}\n${dash}  shell: bash\n${dash}  run: exit 1\n`;
const gateOf = (yaml: string) => yaml.slice(yaml.indexOf("  ci-gate:"));

test("ci-gate gets the kit's own failing step, whatever its own steps do", () => {
  const step = `- if: ${condition}\n        run: exit 1`;
  for (const own of [
    "- run: echo '${{ toJSON(needs) }}'",
    `- env:\n          if: ${condition}\n        run: exit 1`,
    "- if: needs.ci.result != 'success'\n        run: exit 1",
    `- if: ${condition}\n        run: |\n          exit 0\n          exit 1`,
  ]) {
    const gate = gateOf(addQualityJob(workflow.replace(step, own), "a".repeat(40)));
    assert.ok(gate.includes(own), own);
    assert.ok(gate.endsWith(`\n${ownStep()}`), gate);
  }
});

test("the kit's step goes last in the steps, wherever they stand and however far they are indented", () => {
  const shallow = workflow.replace(/    steps:\n[^]*$/, "    steps:\n    - run: |\n        true\n        # why\n    timeout-minutes: 2\n  # After.\n  other:\n    runs-on: x\n");
  const out = addQualityJob(shallow, "a".repeat(40));
  assert.ok(out.includes(`        # why\n${ownStep("    ")}    timeout-minutes: 2\n  # After.\n`), out);
});

test("the kit's step is brought up to date where it stands, and only once", () => {
  const once = addQualityJob(workflow, "a".repeat(40));
  assert.equal(addQualityJob(once, "a".repeat(40)), once);
  const edited = `${once.replace("  shell: bash\n        run: exit 1\n", "  run: exit 0\n")}      # Mine.\n      - run: echo after\n`;
  assert.equal(addQualityJob(edited, "a".repeat(40)), `${once}      # Mine.\n      - run: echo after\n`);
});

test("a ci-gate that may be skipped, or whose failure may not count, is refused", () => {
  const gate = (value: string) => workflow.replace("if: always()", `if: ${value}`);
  for (const value of [
    "always() && github.event_name == 'push'",
    "${{ always() && github.event_name == 'push' }}",
    "always() || false",
    "always()\n      && false",
    "always()\n\n      && false",
  ]) {
    assert.throws(() => addQualityJob(gate(value), "a".repeat(40)), /nothing more/, value);
  }
  for (const value of ["always()", "${{ always() }}", "always() # required"]) {
    assert.match(addQualityJob(gate(value), "a".repeat(40)), /needs: \[ci, quality\]/, value);
  }
  const key = (line: string) => workflow.replace("    needs: [ci]\n", `    needs: [ci]\n${line}\n`);
  assert.throws(() => addQualityJob(key("    continue-on-error: true"), "a".repeat(40)), /continue-on-error/);
  for (const line of ['    "continue-on-error": true', "    <<: *loose"]) {
    assert.throws(() => addQualityJob(key(line), "a".repeat(40)), /cannot read/, line);
  }
  assert.throws(() => addQualityJob(workflow.replace(/    steps:\n[^]*$/, "    steps: []\n"), "a".repeat(40)), /no block list of steps/);
});

test("a shallow comment does not cut content off the step or key it belongs to", () => {
  const trailing = "  # Optional reporting.\n\n        continue-on-error: true\n";
  const step = addQualityJob(`${workflow}${trailing}`, "a".repeat(40));
  assert.ok(step.endsWith(`run: exit 1\n${trailing}${ownStep()}`), step);
  assert.equal(addQualityJob(step, "a".repeat(40)), step);
  const before = (line: string) => workflow.replace("    needs: [ci]\n", `    needs: [ci]\n# Later.\n${line}\n`);
  assert.throws(() => addQualityJob(before("    continue-on-error: true"), "a".repeat(40)), /continue-on-error/);
  assert.throws(() => addQualityJob(workflow.replace("if: always()\n", "if: always()\n  # c\n      && false\n"), "a".repeat(40)), /nothing more/);
  const late = workflow.replace("    steps:\n", "    steps:\n  # First.\n");
  assert.ok(addQualityJob(late, "a".repeat(40)).endsWith(ownStep()));
});

test("comments that introduce the next job stay out of the job above them", () => {
  const next = "\n  # Next.\n# Still next.\n\n  other:\n    runs-on: x\n";
  const once = addQualityJob(`${workflow}${next}`, "a".repeat(40));
  assert.ok(once.endsWith(`${ownStep()}${next}`), once);
  assert.equal(addQualityJob(once, "a".repeat(40)), once);
});

test("a deeper comment among a job's intro comments stays with them, and the workflow can be adopted again", () => {
  const intro = "  # The required check.\n      # Its detail.\n  # More.\n  ci-gate:";
  const once = addQualityJob(workflow.replace("  # The required check.\n  ci-gate:", () => intro), "a".repeat(40));
  assert.ok(once.includes(`\n${intro}`), once);
  assert.equal(addQualityJob(once, "a".repeat(40)), once);
  const detailLast = once.replace("  # More.\n", "      # More.\n");
  assert.equal(addQualityJob(detailLast, "a".repeat(40)), detailLast);
});

test("the quality job goes above all of ci-gate's comments, at whatever depth and across blank lines", () => {
  for (const intro of ["# The required check.\n  ci-gate:", " # The required check.\n  ci-gate:", "  # The required check.\n\n  ci-gate:"]) {
    const once = addQualityJob(workflow.replace("  # The required check.\n  ci-gate:", () => intro), "a".repeat(40));
    assert.ok(once.includes(`\n${intro}`), once);
    assert.equal(addQualityJob(once, "a".repeat(40)), once);
  }
});

test("the last lines of a script stay in it, blank lines and all", () => {
  const script = "- run: |\n          cat <<'END'\n\n          # a heading\n\n          # another\n";
  const out = addQualityJob(workflow.replace(/- if: contains[^]*$/, script), "a".repeat(40));
  assert.ok(out.endsWith(`${script}${ownStep()}`), out);
});

test("a step whose dash stands alone is not taken for part of the kit's step", () => {
  const after = "      -\n        run: echo after\n";
  const once = `${addQualityJob(workflow, "a".repeat(40))}${after}`;
  assert.equal(addQualityJob(once, "a".repeat(40)), once);
});

test("a workflow with CRLF line endings keeps them, and can be adopted again", () => {
  const crlf = (text: string) => text.replaceAll("\n", "\r\n");
  const once = addQualityJob(crlf(workflow), "a".repeat(40));
  assert.equal(once, crlf(addQualityJob(workflow, "a".repeat(40))));
  assert.equal(addQualityJob(once, "a".repeat(40)), once);
});

for (const extension of ["js", "mjs", "cjs", "jsx"]) {
  test(`adopt() pins no floor while a .${extension} source is unmeasured`, (t) => {
    const repo = repository(t, { [`src/unmeasured.${extension}`]: "" }, coverage(["src | |", " a.ts | 100.00 |"]));
    repo.run();
    assert.equal(repo.json(".github/quality.json").floors, undefined);
  });
}

test("adopt() does not count a declaration file as an unmeasured source", (t) => {
  const repo = repository(t, { "src/types.d.mts": "export {};\n" }, coverage(["src | |", " a.ts | 91.50 |"]));
  repo.run();
  assert.deepEqual(repo.json(".github/quality.json").floors, { coverage_lines: 91 });
});
