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
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
const TYPED_LINT = "eslint.typed.config.mjs";
// The files this script writes itself, the workflow aside: none may lead out of the checkout through a link.
const WRITTEN = [
  "package.json", "biome.json", "knip.json", "stryker.config.json", "lefthook.yml", HOOKS, TYPED_LINT,
  ".github/quality.json", BASELINES.eslint, BASELINES.counts,
];
// A repository's own copy of one of these changes nothing the shared check enforces. lefthook.yml is extended.
const MAY_KEEP = [".editorconfig", "lefthook.yml"];
// The test script this script writes passes the floor to Node; another may ignore it.
const ENFORCES_FLOOR = /--test-coverage-lines=["']?\$\{?QUALITY_COVERAGE_LINES\b/;
// This script's own step in ci-gate, known again by its name. The gate's other steps are not judged.
const GATE_STEP = "A needed job failed or was cancelled (shared quality kit)";
const gateStep = (dash: string) => [
  `${dash}- name: ${GATE_STEP}`,
  `${dash}  if: contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')`,
  // Named, so that no default shell of the workflow's decides whether it fails.
  `${dash}  shell: bash`,
  `${dash}  run: exit 1`,
];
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

const isNodeTest = (pkg: Package) => /\bnode\b[^&|]*\s--test(?![\w-])/.test(pkg.scripts?.["test"] ?? "");

/** The package.json with what the kit needs added. A script or version the repository already has is kept. */
export function mergePackage(pkg: Package, fragment: Fragment): { nodeTest: boolean; pkg: Package & Fragment } {
  const nodeTest = isNodeTest(pkg);
  // Its own scripts stay first and in order, so the diff shows only what is new.
  const missing = Object.entries(fragment.scripts).filter(([name]) => !Object.hasOwn(pkg.scripts ?? {}, name));
  const scripts = { ...pkg.scripts, ...Object.fromEntries(missing) };
  // The repository's own flags to `wrangler types` decide the generated types, so lint uses them too.
  const types = /wrangler types[^&|]*/.exec(pkg.scripts?.["typecheck"] ?? "")?.[0].trim();
  if (types && !pkg.scripts?.["types"]) scripts["types"] = types;
  if (nodeTest && pkg.scripts?.["test"] && !pkg.scripts["test:coverage"]) {
    scripts["test:coverage"] = pkg.scripts["test"].replace(
      /(\bnode\b[^&|]*?\s--test(?![\w-]))/,
      "$1 --experimental-test-coverage --test-coverage-include='src/**' --test-coverage-lines=${QUALITY_COVERAGE_LINES:-0}",
    );
  }
  const have: Entries = { ...pkg.dependencies, ...pkg.devDependencies };
  // A package the repository lists is changed where it is listed: npm would let a second entry override the first.
  const added = (wanted: Entries, existing: Entries = {}, elsewhere: Entries = {}): Entries => {
    const out = { ...existing };
    for (const [name, version] of Object.entries(wanted)) {
      if (nodeTest && VITEST_ONLY.includes(name)) continue;
      if (Object.hasOwn(elsewhere, name)) continue;
      // An alias (typescript 6 under the old name, the native compiler beside it) replaces what is there.
      if (!(name in have) || (version.startsWith("npm:") && have[name] !== version)) out[name] = version;
    }
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  };
  const aliasesFor = (wanted: Entries, listed: Entries = {}): Entries =>
    Object.fromEntries(Object.entries(wanted).filter(([name, version]) => version.startsWith("npm:") && Object.hasOwn(listed, name)));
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
      dependencies: added(
        { ...fragment.dependencies, ...aliasesFor(fragment.devDependencies, pkg.dependencies) },
        pkg.dependencies,
        pkg.devDependencies,
      ),
      devDependencies: added(fragment.devDependencies, pkg.devDependencies, pkg.dependencies),
    },
  };
}

// The base a job judges against. A run that is not a pull request names the default branch: naming its own branch
// would compare a dispatched branch with itself, and pass whatever it changed.
const BASE_LINES = `          # A pull request is judged against its base. Other runs name the default branch, so a run on any
          # other branch is never compared with itself. A push to the default branch still compares it with itself.
          base-ref: \${{ github.base_ref || github.event.repository.default_branch }}
`;
// What this script wrote before, so that running it again still knows its own job and brings it up to date.
const EARLIER_BASE_LINES = `          # On a push there is no pull request to name the base, so the branch itself is compared.
          base-ref: \${{ github.base_ref || github.ref_name }}
`;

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
      - run: npm ci
      - uses: TanksterAI/.github/.github/actions/quality@${ref}
        with:
          lane: enforce
${BASE_LINES}
`;

// The comments that introduce what comes next, at the end of a stretch of the workflow: from the first one
// indented two spaces or less with no content after it, whatever the depth of the lines that follow.
const INTRO = /(?<=^|\n) {0,2}#[^\n]*(?:\n[ \t]*(?:#[^\n]*)?)*$/;

/**
 * Where a job's own lines start and end. It ends at the next content indented two spaces or less. A comment there
 * ends it only if no content of the job follows: YAML would still give that content to the job's last key.
 */
function jobSpan(yaml: string, name: string): { start: number; end: number; text: string } | null {
  const head = new RegExp(`^ {2}${name}:[ \\t]*(?:#.*)?$`, "m").exec(yaml);
  if (!head) return null;
  const from = head.index + head[0].length;
  const next = /\n {0,2}[^\s#]/.exec(yaml.slice(from));
  const until = next ? from + next.index + 1 : yaml.length;
  const trailing = INTRO.exec(yaml.slice(head.index, until));
  const end = trailing ? head.index + trailing.index : until;
  return { start: head.index, end, text: yaml.slice(head.index, end) };
}

// What may differ between a job this script wrote earlier and the one it writes now.
const shape = (job: string) =>
  job.replace(/actions\/quality@\S+/, "actions/quality@REF").replace(EARLIER_BASE_LINES, BASE_LINES).trimEnd();

const isFiller = (line: string) => !line.trim() || line.trim().startsWith("#");

/**
 * The keys of a job written in block style, each with its value and the lines it covers. Anything else at the
 * job's level (a quoted or merged key, a flow collection carried over) is refused: it could say what is not seen.
 */
function jobKeys(lines: string[]): Map<string, { value: string; at: number; end: number }> {
  const keys = new Map<string, { value: string; at: number; end: number }>();
  let last: { name: string; value: string; at: number; end: number } | undefined;
  for (const [at, line] of lines.entries()) {
    if (at === 0 || isFiller(line)) continue;
    const found = /^ {4}([\w-]+):(?:[ \t]+(.*))?$/.exec(line.trimEnd());
    if (found) {
      const name = found[1] ?? "";
      if (keys.has(name)) throw new Error(`ci-gate has "${name}" twice`);
      last = { name, value: (found[2] ?? "").replace(/(^|[ \t])#.*$/, "").trim(), at, end: at + 1 };
      keys.set(name, last);
    } else if (last && (line.search(/\S/) > 4 || (last.name === "steps" && line.startsWith("    - ")))) last.end = at + 1;
    else throw new Error(`ci-gate has a line this script cannot read: ${line.trim()}`);
  }
  return keys;
}

/**
 * ci-gate with this script's own step, added last or brought up to date, which fails the gate whenever a needed
 * job failed or was cancelled. That holds only for a job that always runs and whose failure counts.
 */
function withGateStep(gate: string): string {
  const lines = gate.split("\n");
  const keys = jobKeys(lines);
  const condition = keys.get("if");
  if (!condition || condition.end !== condition.at + 1 || !/^(?:always\(\)|\$\{\{\s*always\(\)\s*\}\})$/.test(condition.value)) {
    throw new Error("ci-gate has to run `if: always()` and nothing more: a skipped required check passes");
  }
  if (keys.has("continue-on-error")) throw new Error("ci-gate has continue-on-error: its failure would not count");
  const steps = keys.get("steps");
  const dash = steps && !steps.value ? /^( +)- /.exec(lines.slice(steps.at + 1, steps.end).find((l) => !isFiller(l)) ?? "")?.[1] : undefined;
  if (!steps || dash === undefined) throw new Error("ci-gate has no block list of steps to add to");
  // Comments indented further than the steps belong to the step before them, blank lines between included, as
  // the last lines of a script do.
  let end = steps.end;
  for (let at = end; at < lines.length && isFiller(lines[at] ?? ""); at++) {
    const indent = lines[at]?.search(/\S/) ?? -1;
    if (indent > dash.length) end = at + 1;
    else if (indent >= 0) break;
  }
  // A dash may stand alone, with its step's keys on the lines below.
  const item = new RegExp(`^${dash}-(?:\\s|$)`);
  const starts = lines.flatMap((line, at) => (at > steps.at && at < end && item.test(line) ? [at] : []));
  const own = starts.find((at) => lines[at]?.trimEnd() === gateStep(dash)[0]);
  if (own === undefined) lines.splice(end, 0, ...gateStep(dash));
  else {
    let next = starts.find((at) => at > own) ?? end;
    while (isFiller(lines[next - 1] ?? "") && (lines[next - 1]?.search(/\S/) ?? -1) <= dash.length) next--;
    lines.splice(own, next - own, ...gateStep(dash));
  }
  return lines.join("\n");
}

/**
 * The workflow with a `quality` job that ci-gate needs and fails for. Run again, the job and the step this script
 * wrote are brought up to date; any other use of the shared action is refused, because nothing says it enforces or gates.
 */
export function addQualityJob(yaml: string, ref: string): string {
  // Edited with one kind of line ending, so that what is written matches what is there on the next run.
  if (yaml.includes("\r\n")) return addQualityJob(yaml.replaceAll("\r\n", "\n"), ref).replaceAll("\n", "\r\n");
  const gate = jobSpan(yaml, "ci-gate");
  if (!gate) throw new Error("no ci-gate job");
  const needs = /^( {4}needs: )(?:\[([^\]\n]*)\]|([\w-]+))[ \t]*$/m.exec(gate.text);
  if (!needs) throw new Error("ci-gate has no one-line needs: list to add to");
  const listed = (needs[2] ?? needs[3] ?? "").split(",").map((job) => job.trim()).filter(Boolean);
  const needed = listed.includes("quality") ? gate.text : gate.text.replace(needs[0], () => `${needs[1]}[${[...listed, "quality"].join(", ")}]`);
  const gateText = withGateStep(needed);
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
  // The comments above ci-gate belong to it, so the new job goes before them.
  const before = gated.slice(0, gate.start).replace(INTRO, "");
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

/** Throws if the path, or a folder on the way to it, is a symlink: a write would land wherever it points. */
function refuseLink(root: string, path: string): void {
  let current = root;
  for (const part of path.split("/")) {
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`${path} is reached through a symlink: replace it with a file of the repository's own, then run again`);
    }
  }
}

type Entry = { path: string; source?: string; equivalents?: string[]; equivalent_keys?: Record<string, string[]> };

/** Refuses a repository that configures a tool in a file this script cannot edit, when it has to edit it. */
function refuseOtherConfig(at: (path: string) => string, entry: Entry): void {
  if (existsSync(at(entry.path))) return;
  const keys = Object.entries(entry.equivalent_keys ?? {}).flatMap(([file, names]) =>
    existsSync(at(file)) ? names.filter((name) => Object.hasOwn(readJson(at(file)), name)).map((name) => `"${name}" in ${file}`) : [],
  );
  const own = [...(entry.equivalents ?? []).filter((name) => existsSync(at(name))), ...keys];
  if (own.length) throw new Error(`this adoption edits ${entry.path}, and the repository has ${own.join(", ")} instead: move it to ${entry.path}, then run again`);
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
  // Before anything is read through them.
  for (const path of [...WRITTEN, ".github/workflows"]) refuseLink(target, path);
  const nodeTest = isNodeTest(readJson(at("package.json")));
  // A floor the repository set itself stays; only the one the kit's own quality.json brings is replaced.
  const hadQuality = existsSync(at(".github/quality.json"));
  const ownFloors = hadQuality ? readJson(at(".github/quality.json")).floors : undefined;

  // Refuse a workflow that cannot be edited before anything is changed.
  const folder = at(".github/workflows");
  const workflow = existsSync(folder) ? readdirSync(folder).find((n) => jobSpan(readFileSync(join(folder, n), "utf8"), "ci-gate")) : undefined;
  if (!workflow) throw new Error("no workflow has a ci-gate job: add one first");
  refuseLink(target, `.github/workflows/${workflow}`);
  if (!existsSync(at(".nvmrc"))) throw new Error("no .nvmrc: the quality job takes its Node version from it, so add one");
  // The pin too: a standards checkout that cannot give one is found before anything is written.
  const ref = options.ref ?? pinnedCommit(standards);
  addQualityJob(readFileSync(join(folder, workflow), "utf8"), ref);
  if (existsSync(at("lefthook.yml"))) {
    const own = readFileSync(at("lefthook.yml"), "utf8");
    if (!own.includes(HOOKS) && !own.includes("standards/check/check.mjs") && /^extends:/m.test(own)) {
      throw new Error(`lefthook.yml already has extends: add ${HOOKS} to it by hand`);
    }
  }
  // Biome would reformat these, so they are kept like any other file that must stay as it is.
  const keep = [...verbatim, ...AGENT_FILES.filter((path) => path.endsWith(".json") && existsSync(at(path)))];
  const entries: Entry[] = readJson(join(standards, "sync", "manifest.json")).files;
  const entry = (path: string) => entries.find((e) => e.path === path) ?? { path };
  if (first || keep.length) refuseOtherConfig(at, entry("biome.json"));
  if (verbatim.length) refuseOtherConfig(at, entry("knip.json"));

  // 1. The kit's files, without the agent configuration.
  const copy = mkdtempSync(join(tmpdir(), "adopt-"));
  try {
    cpSync(standards, copy, { recursive: true });
    const manifest = readJson(join(copy, "sync", "manifest.json"));
    const left = nodeTest ? [...AGENT_FILES, "vitest.config.ts"] : AGENT_FILES;
    manifest.files = manifest.files.filter((file: Entry) => !left.includes(file.path));
    if (nodeTest) {
      // A repository without a Stryker configuration gets the command runner's, which runs its own test script:
      // that may build first, which a bare `node --test` would not.
      const example = "typescript/stryker.config.command-runner.example.json";
      for (const file of manifest.files) if (file.path === "stryker.config.json") file.source = example;
      const seed = readJson(join(copy, example));
      seed.commandRunner.command = "npm test";
      writeJson(join(copy, example), seed);
    }
    writeJson(join(copy, "sync", "manifest.json"), manifest);
    const sync = [join(copy, "sync", "sync.mjs"), "--target", target, "--standards", copy];
    // A dry run first: a file of the repository's own in the checker's or a shared config's place is refused
    // before anything is written, or hooks and CI would judge by different rules.
    const plan = run(process.execPath, [...sync, "--json"], { quiet: true });
    const blocked: string[] = JSON.parse(plan.slice(plan.indexOf("{"), plan.lastIndexOf("}") + 1)).blocked;
    const unresolved = blocked.filter((path) => !MAY_KEEP.includes(path) || (path === "lefthook.yml" && !existsSync(at(path))));
    if (unresolved.length) {
      throw new Error(`the sync cannot put these in place: ${unresolved.join(", ")}. Run sync.mjs on the target to see why`);
    }
    // Exit 3 is "a file of the repository's own was left alone", which by now is only one it may keep.
    run(process.execPath, [...sync, "--write"], { allow: [0, 3] });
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
      writeFileSync(at("lefthook.yml"), `# The shared pre-commit and pre-push checks.\nextends:\n  - ${HOOKS}\n\n${own}`);
    }
  }

  // 3. package.json.
  const profile = readJson(at(".github/standards.lock")).profiles.node;
  const fragment = JSON.parse(run(process.execPath, [join(standards, "typescript", "package-fragment.mjs"), profile], { quiet: true }));
  const merged = mergePackage(readJson(at("package.json")), fragment);
  writeJson(at("package.json"), merged.pkg);
  if (merged.nodeTest && existsSync(at("stryker.config.json"))) {
    // A bare `node --test` would skip the build the repository's own test script may start with.
    const stryker = readJson(at("stryker.config.json"));
    if (stryker.commandRunner?.command === "node --test") {
      stryker.commandRunner.command = "npm test";
      writeJson(at("stryker.config.json"), stryker);
    }
  }

  // 4. Typed lint must see every tsconfig; the project service only finds tsconfig.json.
  const projects = readdirSync(target).filter((n) => /^tsconfig\.(?!.*(shared|base))[\w.-]*json$/.test(n)).sort();
  // Only the seed is replaced: a configuration of the repository's own keeps its rules.
  const seeded = () => readFileSync(at(TYPED_LINT), "utf8") === readFileSync(join(standards, "lint", "stubs", TYPED_LINT), "utf8");
  if (first && projects.length > 1) {
    if (existsSync(at(TYPED_LINT)) && !seeded()) log(`${TYPED_LINT} is the repository's own: give it these projects by hand: ${projects.join(", ")}\n`);
    else writeFileSync(at(TYPED_LINT), `import { createTyped } from './eslint.shared.mjs';\n\nexport default createTyped({ project: ${JSON.stringify(projects).replaceAll('"', "'")} });\n`);
  }

  // 5. Files that stay byte for byte.
  if (keep.length) writeJson(at("biome.json"), keepVerbatim(readJson(at("biome.json")), keep));
  if (verbatim.length) {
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
    if (merged.nodeTest && !ENFORCES_FLOOR.test(merged.pkg.scripts?.["test:coverage"] ?? "")) {
      log("no coverage floor: the repository's own test:coverage does not pass QUALITY_COVERAGE_LINES to Node\n");
    } else if (merged.nodeTest) {
      const out = run("npm", ["run", "--silent", "test:coverage"], { quiet: true });
      const lines = /all files\s*\|\s*([\d.]+)/.exec(out)?.[1];
      // Node measures only what the test process itself loads. A floor on a handful of files would say
      // nothing about the rest (code run in workerd or a child process), so none is set then.
      const measured = measuredFiles(out);
      const sources = existsSync(at("src"));
      const unseen = (sources ? readdirSync(at("src"), { recursive: true }) : [])
        .map(String).filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !/\.d\.[cm]?ts$/.test(f))
        .filter((f) => !measured.has(`src/${f}`));
      if (!sources) log("no coverage floor: there is no src folder, so what is measured cannot be told\n");
      else if (lines !== undefined && unseen.length === 0) quality.floors = { coverage_lines: Math.floor(Number(lines)) };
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
