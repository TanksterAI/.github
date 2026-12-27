#!/usr/bin/env node
// Adopts the shared quality kit in one Node repository: syncs the files, merges package.json, records the debt
// baseline once and makes the shared check part of ci-gate. Run it again at any time: it refreshes the kit and
// only ever lowers a recorded debt.
//
//   node adopt.ts --target <clean checkout> [--verbatim <path>]... [--commit] [--no-install]
//
//   --verbatim  a file copied from elsewhere that must stay byte for byte: never reformatted
//   --commit    commit in two parts (the kit, then the reformatting) so a reviewer can read them apart
//
// It never writes agent configuration (.claude/settings.json, AGENTS.md, CLAUDE.md); run sync.mjs for those.
// Exit: 0 adopted and the shared check passes, 1 the check or a step failed, 2 usage error.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const AGENT_FILES = Object.freeze([".claude/settings.json", "AGENTS.md", "CLAUDE.md"]);
// npm 11.17 or newer is needed for min-release-age-exclude, which the organisation's .npmrc uses.
const NPM = "npm@12.2.3";
const VITEST_ONLY = ["@cloudflare/vitest-plugin", "@fast-check/vitest", "@stryker-mutator/vitest-runner", "@vitest/coverage-v8", "vitest"];
const BASELINES = { eslint: "eslint-suppressions.json", counts: "lint-ratchet.json" };
const HOOKS = "standards/check/lefthook.yml";
// The kit's tools pull in versions with known vulnerabilities, and no newer release of the tools moves off
// them: the repository's security scan would fail on adoption. Drop an entry once its parent does.
const OVERRIDES: Record<string, string | Entries> = {
  "@stryker-mutator/core": { minimatch: "^11.0.8" },
  "deepmerge-ts": "^8.0.3",
  qs: "^6.16.1",
};

type Entries = Record<string, string>;
export type Package = { scripts?: Entries; dependencies?: Entries; devDependencies?: Entries; [key: string]: unknown };
type Fragment = { scripts: Entries; dependencies: Entries; devDependencies: Entries };
type Diagnostic = { severity: string; category?: string };
type Options = { target: string; verbatim: string[]; commit: boolean; install: boolean };

/** The package.json with what the kit needs added. A script or version the repository already has is kept. */
export function mergePackage(pkg: Package, fragment: Fragment): { nodeTest: boolean; pkg: Package & Fragment } {
  const nodeTest = /\bnode\b[^&|]*\s--test\b/.test(pkg.scripts?.["test"] ?? "");
  // Its own scripts stay first and in order, so the diff shows only what is new.
  const missing = Object.entries(fragment.scripts).filter(([name]) => !Object.hasOwn(pkg.scripts ?? {}, name));
  const scripts = { ...pkg.scripts, ...Object.fromEntries(missing) };
  // The repository's own flags to `wrangler types` decide the generated types, so lint uses them too.
  const types = /wrangler types[^&|]*/.exec(pkg.scripts?.["typecheck"] ?? "")?.[0].trim();
  if (types && !pkg.scripts?.["types"]) scripts["types"] = types;
  if (nodeTest && pkg.scripts?.["test"] && !pkg.scripts["test:coverage"]) {
    scripts["test:coverage"] = pkg.scripts["test"].replace(
      /(\bnode\b[^&|]*?\s--test\b)/,
      "$1 --experimental-test-coverage --test-coverage-include='src/**' --test-coverage-lines=${QUALITY_COVERAGE_LINES:-0}",
    );
  }
  const have: Entries = { ...pkg.dependencies, ...pkg.devDependencies };
  const added = (wanted: Entries, existing: Entries = {}): Entries => {
    const out = { ...existing };
    for (const [name, version] of Object.entries(wanted)) {
      if (nodeTest && VITEST_ONLY.includes(name)) continue;
      // An alias (typescript 6 under the old name, the native compiler beside it) replaces what is there.
      if (!(name in have) || (version.startsWith("npm:") && have[name] !== version)) out[name] = version;
    }
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  };
  // The repository's own override wins, and npm refuses one that contradicts a direct dependency.
  const overrides: Record<string, unknown> = { ...(pkg["overrides"] as object | undefined) };
  for (const [name, wanted] of Object.entries(OVERRIDES)) {
    if (typeof wanted !== "string") overrides[name] = typeof overrides[name] === "string" ? overrides[name] : { ...wanted, ...(overrides[name] as object | undefined) };
    else if (!Object.hasOwn(overrides, name) && !(name in have)) overrides[name] = wanted;
  }
  return {
    nodeTest,
    pkg: {
      ...pkg,
      scripts,
      overrides,
      dependencies: added(fragment.dependencies, pkg.dependencies),
      devDependencies: added(fragment.devDependencies, pkg.devDependencies),
    },
  };
}

// check.mjs holds the count baseline to the base commit only for Python, Rust and Go, so for TypeScript this
// does it: no recorded count may rise. Suppressions are summed per rule, so a renamed file is not new debt.
export const DEBT_GUARD = `const { execFileSync } = require("node:child_process");
const { readFileSync, existsSync } = require("node:fs");
const before = (file) => {
  try {
    return JSON.parse(execFileSync("git", ["show", process.env.BASE + ":" + file], { encoding: "utf8", stdio: "pipe" }));
  } catch {
    return null;
  }
};
const perRule = (byFile) => {
  const total = {};
  for (const rules of Object.values(byFile)) {
    for (const [rule, { count }] of Object.entries(rules)) total[rule] = (total[rule] ?? 0) + count;
  }
  return total;
};
const risen = [];
for (const [file, totals] of [["lint-ratchet.json", (j) => j], ["eslint-suppressions.json", perRule]]) {
  const base = before(file);
  if (base === null || !existsSync(file)) continue;
  const was = totals(base);
  for (const [rule, now] of Object.entries(totals(JSON.parse(readFileSync(file, "utf8"))))) {
    if (now > (was[rule] ?? 0)) risen.push(file + ": " + rule + " " + (was[rule] ?? 0) + " -> " + now);
  }
}
if (risen.length) {
  console.log("Recorded debt may only shrink:\\n" + risen.join("\\n"));
  process.exit(1);
}`;

const indent = (text: string, spaces: number) => text.replaceAll(/^(?=.)/gm, " ".repeat(spaces));

const qualityJob = (ref: string) => `  # The organisation's shared check, run from a pinned commit so a pull request cannot edit the script
  # that judges it. Debt recorded in ${BASELINES.counts} and ${BASELINES.eslint} may only shrink.
  quality:
    name: quality
    runs-on: \${{ vars.CI_RUNNER || 'ubuntu-latest' }}
    timeout-minutes: 20
    env:
      WRANGLER_SEND_METRICS: "false"
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          # The whole history: the check compares its floors with the base branch.
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7.0.0
        with:
          node-version-file: .nvmrc
      - name: Recorded debt only shrinks
        if: github.event_name == 'pull_request'
        env:
          BASE: \${{ github.event.pull_request.base.sha }}
        run: |
          node <<'GUARD'
${indent(DEBT_GUARD, 10)}
          GUARD
      - run: npm ci
      - uses: TanksterAI/.github/.github/actions/quality@${ref}
        with:
          lane: enforce
          # On a push there is no pull request to name the base, so the branch itself is compared.
          base-ref: \${{ github.base_ref || github.ref_name }}

`;

/** The workflow with a \`quality\` job that ci-gate needs; run again, only the pinned commit moves. */
export function addQualityJob(yaml: string, ref: string): string {
  const pinned = /(TanksterAI\/\.github\/\.github\/actions\/quality@)\S+/;
  if (pinned.test(yaml)) return yaml.replace(pinned, `$1${ref}`);
  if (/^ {2}quality:/m.test(yaml)) throw new Error('the workflow already has another job called "quality"');
  const gate = /^ {2}ci-gate:$/m.exec(yaml);
  if (!gate) throw new Error("no ci-gate job");
  // The comment lines above ci-gate belong to it, so the new job goes before them.
  const before = yaml.slice(0, gate.index).replace(/(?:^ {2}#.*\n)+$/m, "");
  const rest = yaml.slice(before.length);
  const at = rest.indexOf("  ci-gate:");
  const needs = /^( {4}needs: )(?:\[([^\]\n]*)\]|([\w-]+))$/m;
  if (!needs.test(rest.slice(at))) throw new Error("ci-gate has no one-line needs: list to add to");
  const gateJob = rest.slice(at).replace(needs, (_match, key: string, list: string | undefined, one: string | undefined) => `${key}[${list ?? one}, quality]`);
  return before + qualityJob(ref) + rest.slice(0, at) + gateJob;
}

// biome-ignore lint/suspicious/noExplicitAny: JSON of several different tools, read and written back
const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf8"));
// A file whose content would not change is left as the formatter wrote it.
const writeJson = (path: string, value: unknown) => {
  if (existsSync(path) && JSON.stringify(readJson(path)) === JSON.stringify(value)) return;
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

function adopt({ target, verbatim, commit, install }: Options): void {
  const standards = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const at = (path: string) => join(target, path);
  const run = (command: string, args: string[], { allow = [0], quiet = false } = {}): string => {
    process.stdout.write(`\n$ ${command} ${args.join(" ")}\n`);
    const result = spawnSync(command, args, {
      cwd: target, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    if (!quiet) process.stdout.write(output);
    if (result.status === null || !allow.includes(result.status)) {
      if (quiet) process.stdout.write(output);
      throw new Error(`${command} ${args[0]} exited ${result.status}`);
    }
    return output;
  };
  const git = (...args: string[]) => run("git", args, { quiet: true });
  if (spawnSync("git", ["status", "--porcelain"], { cwd: target, encoding: "utf8" }).stdout.trim()) throw new Error("the checkout is not clean");
  const commitAll = (message: string) => {
    if (!commit) return;
    git("add", "-A");
    if (spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: target }).status !== 0) git("commit", "-q", "-m", message);
  };
  const first = !existsSync(at(BASELINES.counts));

  // 1. The kit's files, without the agent configuration.
  const copy = mkdtempSync(join(tmpdir(), "adopt-"));
  try {
    cpSync(standards, copy, { recursive: true });
    const manifest = readJson(join(copy, "sync", "manifest.json"));
    manifest.files = manifest.files.filter((file: { path: string }) => !AGENT_FILES.includes(file.path));
    writeJson(join(copy, "sync", "manifest.json"), manifest);
    // Exit 3 is "a file of the repository's own was left alone", which lefthook.yml usually is.
    run(process.execPath, [join(copy, "sync", "sync.mjs"), "--target", target, "--standards", copy, "--write"], { allow: [0, 3] });
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }

  // 2. The kit's Git hooks beside the repository's own.
  if (existsSync(at("lefthook.yml"))) {
    cpSync(join(standards, "check", "lefthook.yml"), at(HOOKS));
    const own = readFileSync(at("lefthook.yml"), "utf8");
    if (!own.includes(HOOKS) && !own.includes("standards/check/check.mjs")) {
      if (/^extends:/m.test(own)) throw new Error(`lefthook.yml already has extends: add ${HOOKS} to it by hand`);
      writeFileSync(at("lefthook.yml"), `# The shared pre-commit and pre-push checks.\nextends:\n  - ${HOOKS}\n\n${own}`);
    }
  }

  // 3. package.json.
  const profile = readJson(at(".github/standards.lock")).profiles.node;
  const fragment = JSON.parse(run(process.execPath, [join(standards, "typescript", "package-fragment.mjs"), profile], { quiet: true }));
  const merged = mergePackage(readJson(at("package.json")), fragment);
  writeJson(at("package.json"), merged.pkg);
  if (merged.nodeTest) {
    // The repository's own test script may build first, which a bare `node --test` would not.
    if (first) cpSync(join(standards, "typescript", "stryker.config.command-runner.example.json"), at("stryker.config.json"));
    const stryker = existsSync(at("stryker.config.json")) ? readJson(at("stryker.config.json")) : {};
    if (stryker.commandRunner?.command === "node --test") {
      stryker.commandRunner.command = "npm test";
      writeJson(at("stryker.config.json"), stryker);
    }
  }

  // 4. Typed lint must see every tsconfig; the project service only finds tsconfig.json.
  const projects = readdirSync(target).filter((n) => /^tsconfig\.(?!.*(shared|base))[\w.-]*json$/.test(n)).sort();
  if (first && projects.length > 1) {
    writeFileSync(at("eslint.typed.config.mjs"), `import { createTyped } from './eslint.shared.mjs';\n\nexport default createTyped({ project: ${JSON.stringify(projects).replaceAll('"', "'")} });\n`);
  }

  // 5. Files that stay byte for byte.
  if (verbatim.length) {
    const biome = readJson(at("biome.json"));
    const kept = new Set([...(biome.overrides ?? []).flatMap((o: { includes: string[] }) => o.includes), ...verbatim]);
    biome.overrides = [{ includes: [...kept], formatter: { enabled: false }, assist: { enabled: false } }];
    writeJson(at("biome.json"), biome);
    const knip = readJson(at("knip.json"));
    knip.ignoreIssues = { ...knip.ignoreIssues, ...Object.fromEntries(verbatim.map((p) => [p, ["exports", "types"]])) };
    writeJson(at("knip.json"), knip);
  }

  if (install) run("npx", ["--yes", NPM, "install", "--ignore-scripts", "--no-audit", "--no-fund"]);
  commitAll("build: add the shared quality kit");

  // 6. Format once, on its own, so the reformatting is reviewed apart from everything else.
  run("npm", ["run", "--silent", "format"], { allow: [0, 1] });
  commitAll("style: format with the shared Biome settings");

  // 7. Rules that fail today become warnings, which the count baseline then holds. First adoption only:
  //    doing it later would let new debt in.
  if (first) {
    const report = run(at("node_modules/.bin/biome"), ["lint", "--reporter=json", "--max-diagnostics=none", "."], { allow: [0, 1], quiet: true });
    const { diagnostics } = JSON.parse(report.slice(report.indexOf("{"), report.lastIndexOf("}") + 1));
    const failing = [...new Set<string>(diagnostics.filter((d: Diagnostic) => d.severity === "error" && d.category?.startsWith("lint/")).map((d: Diagnostic) => d.category as string))].sort();
    if (failing.length) {
      const biome = readJson(at("biome.json"));
      const rules: Record<string, Entries> = {};
      for (const category of failing) {
        const [, group = "", rule = ""] = category.split("/");
        rules[group] = { ...rules[group], [rule]: "warn" };
      }
      biome.linter = { ...biome.linter, rules: { ...biome.linter?.rules, ...rules } };
      writeJson(at("biome.json"), biome);
    }
  }

  // knip has no baseline. An export nothing imports loses its \`export\`; anything else it finds is fixed by hand.
  if (first) run(at("node_modules/.bin/knip"), ["--fix", "--fix-type", "exports,types"], { allow: [0, 1] });

  // 8. The debt baseline: written once, afterwards only lowered.
  run("npm", ["run", "--silent", existsSync(at(BASELINES.eslint)) || !first ? "lint:prune" : "lint:baseline"]);
  run("npm", ["run", "--silent", "lint:ratchet:update", ...(first ? ["--", "--init"] : [])]);

  // 9. The coverage floor is what the tests reach today, rounded down.
  if (first) {
    const quality = readJson(at(".github/quality.json"));
    delete quality.floors;
    if (merged.nodeTest) {
      const out = run("npm", ["run", "--silent", "test:coverage"], { quiet: true });
      const lines = /all files\s*\|\s*([\d.]+)/.exec(out)?.[1];
      // Node measures only what the test process itself loads. A floor on a handful of files would say
      // nothing about the rest (code run in workerd or a child process), so none is set then.
      const unseen = readdirSync(at("src"), { recursive: true })
        .map(String).filter((f) => /\.[cm]?tsx?$/.test(f) && !/\.d\.ts$/.test(f))
        .filter((f) => !new RegExp(`\\b${basename(f).replaceAll(".", "\\.")}\\s*\\|`).test(out));
      if (lines !== undefined && unseen.length === 0) quality.floors = { coverage_lines: Math.floor(Number(lines)) };
      else process.stdout.write(`no coverage floor: ${unseen.length} source files are not measured (total ${lines ?? "unread"}%)\n`);
    } else {
      process.stdout.write("set floors.coverage_lines in .github/quality.json to what test:coverage reports\n");
    }
    writeJson(at(".github/quality.json"), quality);
  }

  // 10. The shared check inside ci-gate.
  // The commit on main this checkout grew from: CI must run the same check that was copied into the repository.
  const inStandards = (...args: string[]) => spawnSync("git", args, { cwd: standards, encoding: "utf8" });
  const ref = inStandards("merge-base", "HEAD", "origin/main").stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(ref)) throw new Error("the standards checkout has no commit of main to pin");
  if (inStandards("diff", "--quiet", ref, "--", "check", "lint", "pr-policy", "typescript").status !== 0) {
    throw new Error("the standards here differ from main: merge them first, or CI would run another check");
  }
  const folder = at(".github/workflows");
  const workflow = readdirSync(folder).find((n) => /^ {2}ci-gate:$/m.test(readFileSync(join(folder, n), "utf8")));
  if (!workflow) throw new Error("no workflow has a ci-gate job: add one first");
  writeFileSync(join(folder, workflow), addQualityJob(readFileSync(join(folder, workflow), "utf8"), ref));
  // The files written since the first formatting pass (and by this run again) follow the formatter too.
  run("npm", ["run", "--silent", "format"], { allow: [0, 1] });
  commitAll("ci: record the debt baseline and add the shared check to ci-gate");

  // 11. The same check CI runs.
  git("add", "-A");
  run(process.execPath, [join(standards, "check", "check.mjs"), "--enforce", "--base", "origin/main"]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let options;
  try {
    const { values } = parseArgs({
      options: {
        target: { type: "string" },
        verbatim: { type: "string", multiple: true, default: [] },
        commit: { type: "boolean", default: false },
        "no-install": { type: "boolean", default: false },
      },
    });
    if (!values.target) throw new Error("--target is required");
    options = { target: resolve(values.target), verbatim: values.verbatim, commit: values.commit, install: !values["no-install"] };
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(2);
  }
  try {
    adopt(options);
  } catch (error) {
    process.stderr.write(`adopt: ${(error as Error).message}\n`);
    process.exit(1);
  }
}
