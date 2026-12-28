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
import { dirname, join, resolve } from "node:path";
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
export type Options = {
  target: string;
  verbatim: string[];
  commit: boolean;
  install: boolean;
  /** The commit CI runs the check from; by default the one on main this checkout of the standards grew from. */
  ref?: string;
  /** False leaves out the closing run of the shared check, which needs the installed tools. */
  check?: boolean;
  log?: (text: string) => void;
};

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
// does it: no recorded count may rise, and a recorded file stays. Suppressions are summed per rule, so a renamed
// file is not new debt. Once the base records either file, one it lacks counts as empty.
export const DEBT_GUARD = `const { execFileSync } = require("node:child_process");
const { readFileSync, existsSync } = require("node:fs");
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
git("rev-parse", "--verify", process.env.BASE + "^{commit}");
const before = (file) =>
  git("ls-tree", "--name-only", process.env.BASE, "--", file).trim() ? git("show", process.env.BASE + ":" + file) : null;
const whole = (count) => {
  if (!Number.isInteger(count) || count < 0) throw new Error("not a count: " + JSON.stringify(count));
  return count;
};
const flat = (counts) => Object.fromEntries(Object.entries(counts).map(([rule, count]) => [rule, whole(count)]));
const perRule = (byFile) => {
  const total = {};
  for (const rules of Object.values(byFile)) {
    for (const [rule, { count }] of Object.entries(rules)) total[rule] = (total[rule] ?? 0) + whole(count);
  }
  return total;
};
const files = [["lint-ratchet.json", flat], ["eslint-suppressions.json", perRule]].map(([file, totals]) => ({ file, totals, base: before(file) }));
const risen = [];
if (files.some(({ base }) => base !== null)) {
  for (const { file, totals, base } of files) {
    if (!existsSync(file)) {
      if (base !== null) risen.push(file + " was deleted");
      continue;
    }
    const was = totals(JSON.parse(base ?? "{}"));
    for (const [rule, now] of Object.entries(totals(JSON.parse(readFileSync(file, "utf8"))))) {
      if (now > (was[rule] ?? 0)) risen.push(file + ": " + rule + " " + (was[rule] ?? 0) + " -> " + now);
    }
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

/** Where a job's own lines start and end: it ends at the next line indented two spaces or less. */
function jobSpan(yaml: string, name: string): { start: number; end: number; text: string } | null {
  const head = new RegExp(`^ {2}${name}:[ \\t]*(?:#.*)?$`, "m").exec(yaml);
  if (!head) return null;
  const from = head.index + head[0].length;
  const next = /\n {0,2}\S/.exec(yaml.slice(from));
  const end = next ? from + next.index + 1 : yaml.length;
  return { start: head.index, end, text: yaml.slice(head.index, end) };
}

// What may differ between a job this script wrote earlier and the one it writes now.
const shape = (job: string) => job.replace(/actions\/quality@\S+/, "actions/quality@REF").replace(/<<'GUARD'\n[\s\S]*?\n +GUARD\n/, "<<GUARD\n").trimEnd();

/**
 * The workflow with a `quality` job that ci-gate needs. Run again, the job this script wrote is brought up to
 * date; any other use of the shared action is refused, because nothing says it enforces or gates.
 */
export function addQualityJob(yaml: string, ref: string): string {
  const gate = jobSpan(yaml, "ci-gate");
  if (!gate) throw new Error("no ci-gate job");
  if (!/^ {4}if:.*\balways\(\)/m.test(gate.text) || !/needs\.\*\.result|toJSON\(needs\)/.test(gate.text)) {
    throw new Error("ci-gate does not fail for every job it needs: it has to run always() and read needs.*.result");
  }
  const needs = /^( {4}needs: )(?:\[([^\]\n]*)\]|([\w-]+))[ \t]*$/m.exec(gate.text);
  if (!needs) throw new Error("ci-gate has no one-line needs: list to add to");
  const listed = (needs[2] ?? needs[3] ?? "").split(",").map((job) => job.trim()).filter(Boolean);
  const gateText = listed.includes("quality") ? gate.text : gate.text.replace(needs[0], () => `${needs[1]}[${[...listed, "quality"].join(", ")}]`);
  const gated = yaml.slice(0, gate.start) + gateText + yaml.slice(gate.end);

  const fresh = qualityJob(ref);
  const wanted = jobSpan(fresh, "quality")?.text ?? "";
  const job = jobSpan(gated, "quality");
  const calls = gated.match(/^(?![ \t]*#).*TanksterAI\/\.github\/\.github\/actions\/quality@/gm)?.length ?? 0;
  if (job && calls === 1 && shape(job.text) === shape(wanted)) return gated.slice(0, job.start) + wanted + gated.slice(job.end);
  if (calls) {
    throw new Error("the workflow already calls the shared quality action in a way this script did not write: remove that job or step, then run again");
  }
  if (job) throw new Error('the workflow already has another job called "quality"');
  // The comment lines above ci-gate belong to it, so the new job goes before them.
  const before = gated.slice(0, gate.start).replace(/(?<=^|\n)(?: {2}#[^\n]*\n)+$/, "");
  return before + fresh + gated.slice(before.length);
}

type Biome = { overrides?: { includes?: string[]; [key: string]: unknown }[]; linter?: { rules?: Record<string, unknown>; [key: string]: unknown }; [key: string]: unknown };

/** biome.json with these paths left unformatted by an override of their own; the repository's overrides stay. */
export function keepVerbatim(biome: Biome, verbatim: string[]): Biome {
  const off = { formatter: { enabled: false }, assist: { enabled: false } };
  const isOurs = ({ includes: _includes, ...rest }: Record<string, unknown>) => JSON.stringify(rest) === JSON.stringify(off);
  const overrides = biome.overrides ?? [];
  const kept = new Set([...overrides.filter(isOurs).flatMap((o) => o.includes ?? []), ...verbatim]);
  // Last, so that it wins over any other override of the same paths.
  return { ...biome, overrides: [...overrides.filter((o) => !isOurs(o)), { includes: [...kept], ...off }] };
}

/** biome.json with these rules made warnings. Other rules of the same group, and a rule's options, stay. */
export function warnRules(biome: Biome, categories: string[]): Biome {
  const rules: Record<string, unknown> = { ...biome.linter?.rules };
  for (const category of categories) {
    const [, group = "", rule = ""] = category.split("/");
    const own = rules[group] ?? {};
    if (typeof own !== "object") throw new Error(`biome.json sets the whole "${group}" group to one level: list its rules instead, then run again`);
    const set = (own as Record<string, unknown>)[rule];
    rules[group] = { ...own, [rule]: set && typeof set === "object" ? { ...set, level: "warn" } : "warn" };
  }
  return { ...biome, linter: { ...biome.linter, rules } };
}

// biome-ignore lint/suspicious/noExplicitAny: JSON of several different tools, read and written back
const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf8"));
// A file whose content would not change is left as the formatter wrote it.
const writeJson = (path: string, value: unknown) => {
  if (existsSync(path) && JSON.stringify(readJson(path)) === JSON.stringify(value)) return;
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

/** The files a Node coverage table lists, as paths. It prints them whole, or as a tree indented a space a level. */
function measuredFiles(report: string): Set<string> {
  const names: string[] = [];
  const files = new Set<string>();
  for (const [, depth = "", name = "", lines = ""] of report.matchAll(/^(?:#|ℹ) ( *)([^|\n]*?) *\|([^|\n]*)\|/gm)) {
    names.splice(depth.length, Infinity, name);
    // A folder's own row has no figures.
    if (lines.trim()) files.add(names.join("/"));
  }
  return files;
}

/** The commit on main the standards checkout grew from: CI must run the check that is copied into the repository. */
function pinnedCommit(standards: string): string {
  const inStandards = (...args: string[]) => spawnSync("git", args, { cwd: standards, encoding: "utf8" });
  const ref = inStandards("merge-base", "HEAD", "origin/main").stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(ref)) throw new Error("the standards checkout has no commit of main to pin");
  if (inStandards("diff", "--quiet", ref, "--", "check", "lint", "pr-policy", "typescript").status !== 0) {
    throw new Error("the standards here differ from main: merge them first, or CI would run another check");
  }
  return ref;
}

export function adopt(options: Options): void {
  const { target, verbatim, commit, install, log = (text: string) => void process.stdout.write(text) } = options;
  const standards = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const at = (path: string) => join(target, path);
  const run = (command: string, args: string[], { allow = [0], quiet = false } = {}): string => {
    log(`\n$ ${command} ${args.join(" ")}\n`);
    const result = spawnSync(command, args, {
      cwd: target, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    if (!quiet) log(output);
    if (result.status === null || !allow.includes(result.status)) {
      if (quiet) log(output);
      throw new Error(`${command} ${args[0]} exited ${result.status}`);
    }
    return output;
  };
  const git = (...args: string[]) => run("git", args, { quiet: true });
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: target, encoding: "utf8" });
  if (status.status !== 0) throw new Error("git status failed: the target must be a Git checkout");
  if (status.stdout.trim()) throw new Error("the checkout is not clean");
  const commitAll = (message: string) => {
    if (!commit) return;
    git("add", "-A");
    if (spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: target }).status !== 0) git("commit", "-q", "-m", message);
  };
  const first = !existsSync(at(BASELINES.counts));
  // A floor the repository set itself stays; only the one the kit's own quality.json brings is replaced.
  const hadQuality = existsSync(at(".github/quality.json"));
  const ownFloors = hadQuality ? readJson(at(".github/quality.json")).floors : undefined;

  // Refuse a workflow that cannot be edited before anything is changed.
  const folder = at(".github/workflows");
  const workflow = existsSync(folder) ? readdirSync(folder).find((n) => jobSpan(readFileSync(join(folder, n), "utf8"), "ci-gate")) : undefined;
  if (!workflow) throw new Error("no workflow has a ci-gate job: add one first");
  // The pin too: a standards checkout that cannot give one is found before anything is written.
  const ref = options.ref ?? pinnedCommit(standards);
  addQualityJob(readFileSync(join(folder, workflow), "utf8"), ref);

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
  // The kit's seed floor goes at once, so that a run after a failed one cannot take it for the repository's own.
  if (!hadQuality) {
    const { floors: _seed, ...quality } = readJson(at(".github/quality.json"));
    writeJson(at(".github/quality.json"), quality);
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
    writeJson(at("biome.json"), keepVerbatim(readJson(at("biome.json")), verbatim));
    const knip = readJson(at("knip.json"));
    for (const path of verbatim) {
      knip.ignoreIssues = { ...knip.ignoreIssues, [path]: [...new Set([...(knip.ignoreIssues?.[path] ?? []), "exports", "types"])] };
    }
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
    if (failing.length) writeJson(at("biome.json"), warnRules(readJson(at("biome.json")), failing));
  }

  // knip has no baseline. An export nothing imports loses its \`export\`; anything else it finds is fixed by hand.
  if (first) run(at("node_modules/.bin/knip"), ["--fix", "--fix-type", "exports,types"], { allow: [0, 1] });

  // 8. The coverage floor is what the tests reach today, rounded down. Before the baseline, whose file says
  //    first adoption is done: a run that fails here is then still a first one when run again.
  if (first && ownFloors === undefined) {
    const quality = readJson(at(".github/quality.json"));
    delete quality.floors;
    if (merged.nodeTest) {
      const out = run("npm", ["run", "--silent", "test:coverage"], { quiet: true });
      const lines = /all files\s*\|\s*([\d.]+)/.exec(out)?.[1];
      // Node measures only what the test process itself loads. A floor on a handful of files would say
      // nothing about the rest (code run in workerd or a child process), so none is set then.
      const measured = measuredFiles(out);
      const unseen = readdirSync(at("src"), { recursive: true })
        .map(String).filter((f) => /\.[cm]?tsx?$/.test(f) && !/\.d\.ts$/.test(f))
        .filter((f) => !measured.has(`src/${f}`));
      if (lines !== undefined && unseen.length === 0) quality.floors = { coverage_lines: Math.floor(Number(lines)) };
      else log(`no coverage floor: ${unseen.length} source files are not measured (total ${lines ?? "unread"}%)\n`);
    } else {
      log("set floors.coverage_lines in .github/quality.json to what test:coverage reports\n");
    }
    writeJson(at(".github/quality.json"), quality);
  }

  // 9. The debt baseline: written once, afterwards only lowered.
  run("npm", ["run", "--silent", existsSync(at(BASELINES.eslint)) || !first ? "lint:prune" : "lint:baseline"]);
  run("npm", ["run", "--silent", "lint:ratchet:update", ...(first ? ["--", "--init"] : [])]);

  // 10. The shared check inside ci-gate.
  writeFileSync(join(folder, workflow), addQualityJob(readFileSync(join(folder, workflow), "utf8"), ref));
  // The files written since the first formatting pass (and by this run again) follow the formatter too.
  run("npm", ["run", "--silent", "format"], { allow: [0, 1] });
  commitAll("ci: record the debt baseline and add the shared check to ci-gate");

  // 11. The same check CI runs.
  if (options.check === false) return;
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
