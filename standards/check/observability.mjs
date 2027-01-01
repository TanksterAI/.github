#!/usr/bin/env node
// Does every service in a repository report errors through the released observability package?
//
//   node observability.mjs [--cwd DIR] [--base REF] [--releases FILE] [--public] [--enforce] [--json]
//
// A service is a directory that ships something that runs: a Worker (a wrangler config with `main`),
// a container (a Dockerfile, or a compose file that builds), an Android app, or a path the
// repository declares. It passes when it depends on a vendored release of the package whose bytes
// match the released list, and its own code imports it.
//
// Running services block. Not blocked: assets-only static sites (not services at all), Android apps
// (until a Kotlin package exists), public repositories (--public; they get their own route), and what
// .github/observability.json states as a static site or a tool:
//   { "version": 1, "services": ["jobs/nightly"],
//     "exempt": [{ "path": ".", "type": "tool", "reason": "..." }] }
//
// Advisory by default (exit 0). --enforce: exit 1 when something would block. Exit 2: bad input.
// Zero dependencies, no network. Not wired into check.mjs yet.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CONFIG = ".github/observability.json";
const NPM_NAME = "@tanksterai/observability";
const PY_NAME = /tankster[-_]observability/;
const KIT_HEADER = "// Tankster observability kit for";
const SKIP = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  "target",
  "venv",
  "__pycache__",
  "test",
  "tests",
  "testing",
  "e2e",
  "fixtures",
  "examples",
  "template",
  "templates",
]);
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|astro|svelte|vue)$/;
const TEST_FILE = /(\.(test|spec|e2e|pw)\.[a-z]+|^test_.*\.py|_test\.py)$/;
const MIN_REASON = 20;
const EXEMPT_TYPES = ["static-site", "tool"];
const MAX_BYTES = 2 * 1024 * 1024;

const read = (p) => (existsSync(p) && statSync(p).size <= MAX_BYTES ? readFileSync(p, "utf8") : "");
const under = (dir, name) => (dir === "." ? name : `${dir}/${name}`);

/** Every directory with its files, hidden directories, dependencies and tests left out. */
function walk(root, dir = ".", out = new Map()) {
  const files = [];
  out.set(dir, files);
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (e.isFile()) files.push(e.name);
    else if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name))
      walk(root, under(dir, e.name), out);
  }
  return out;
}

/** Why a directory is a service, or null. */
function kindOf(root, dir, files) {
  for (const f of files) {
    const text = () => read(join(root, dir, f));
    // An assets-only Worker has no `main`: it runs no code of ours.
    if (/^wrangler\.(jsonc|json)$/.test(f) && /"main"\s*:/.test(text())) return "worker";
    if (f === "wrangler.toml" && /^\s*main\s*=/m.test(text())) return "worker";
    if (/^(.+\.)?Dockerfile(\..+)?$/.test(f) && !/\.(md|dockerignore)$/.test(f)) return "container";
    if (/^(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(f) && /^\s+build\s*:/m.test(text()))
      return "container";
    if (/^build\.gradle(\.kts)?$/.test(f) && /com\.android\.application|android\.application/.test(text()))
      return "android";
  }
  return null;
}

/** The directory itself and each one above it, up to the root. */
function ancestors(dir) {
  const out = [dir];
  while (dir !== ".") {
    dir = dirname(dir);
    out.push(dir);
  }
  return out;
}

/** The vendored release a manifest at or above `dir` depends on: { at, file }, { bad }, or null. */
function dependency(root, dir) {
  for (const at of ancestors(dir)) {
    const pkg = read(join(root, at, "package.json"));
    if (pkg) {
      let json;
      try {
        json = JSON.parse(pkg);
      } catch {
        return { bad: `${under(at, "package.json")} is not valid JSON` };
      }
      const spec = json.dependencies?.[NPM_NAME];
      if (spec !== undefined) {
        const m = /^file:(.+\.tgz)$/.exec(spec);
        return m ? { at, file: m[1] } : { bad: `${NPM_NAME} must be a vendored release (file:vendor/…tgz), not "${spec}"` };
      }
    }
    const py = read(join(root, at, "pyproject.toml")) + read(join(root, at, "requirements.txt"));
    if (PY_NAME.test(py)) {
      const m = /["'\s=]((?:\.\/)?[\w./-]*tankster_observability-[\w.]+-py3-none-any\.whl)/.exec(`\n${py}`);
      return m ? { at, file: m[1] } : { bad: "tankster-observability must be a vendored release wheel" };
    }
  }
  return null;
}

/** Does the service's own code (not its tests, not a service nested inside it) import the package? */
function imports(root, dir, tree, services, pattern) {
  const nested = [...services.keys()].filter((s) => s !== dir && (dir === "." || s.startsWith(`${dir}/`)));
  for (const [d, files] of tree) {
    if (dir !== "." && d !== dir && !d.startsWith(`${dir}/`)) continue;
    if (nested.some((s) => d === s || d.startsWith(`${s}/`))) continue;
    for (const f of files)
      if (SOURCE.test(f) && !TEST_FILE.test(f) && pattern.test(read(join(root, d, f)))) return true;
  }
  return false;
}

function parseConfig(text) {
  if (!text) return { services: [], exempt: [] };
  let c;
  try {
    c = JSON.parse(text);
  } catch {
    throw new Error(`${CONFIG} is not valid JSON`);
  }
  const extra = Object.keys(c ?? {}).filter((k) => !["$schema", "version", "services", "exempt"].includes(k));
  if (c?.version !== 1 || extra.length) throw new Error(`${CONFIG}: needs "version": 1 and only "services" and "exempt"`);
  const services = c.services ?? [];
  const exempt = c.exempt ?? [];
  const path = (p) => typeof p === "string" && p !== "" && !p.startsWith("/") && !p.split("/").includes("..");
  if (!Array.isArray(services) || !services.every(path)) throw new Error(`${CONFIG}: "services" must be a list of paths`);
  const stated = (e) => path(e?.path) && EXEMPT_TYPES.includes(e.type) && typeof e.reason === "string" && e.reason.trim().length >= MIN_REASON;
  if (!Array.isArray(exempt) || !exempt.every(stated))
    throw new Error(`${CONFIG}: each exemption needs "path", a "type" (${EXEMPT_TYPES.join(" or ")}) and a "reason" of at least ${MIN_REASON} characters`);
  return { services, exempt };
}

/** The exemptions on the base commit: a pull request cannot exempt itself. */
function baseExemptions(root, ref) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/~^-]*$/.test(ref)) throw new Error("unusable --base ref");
  const git = (...a) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8" });
  if (git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`).status !== 0) throw new Error(`--base ${ref} is not a commit here`);
  const listed = git("ls-tree", ref, "--", CONFIG);
  if (listed.status !== 0) throw new Error("git could not read the base commit");
  if (!listed.stdout) return new Set();
  return new Set(parseConfig(git("show", `${ref}:./${CONFIG}`).stdout).exempt.map((e) => e.path));
}

export function checkObservability(root, { releases = {}, base, isPublic = false } = {}) {
  const config = parseConfig(read(join(root, CONFIG)));
  const agreed = base ? baseExemptions(root, base) : null;
  const tree = walk(root);
  const services = new Map();
  for (const [dir, files] of tree) {
    const kind = kindOf(root, dir, files);
    if (kind) services.set(dir, kind);
  }
  for (const dir of config.services) if (!services.has(dir)) services.set(dir, "declared");
  // The repository the package is built from uses its source directly.
  const isSource = read(join(root, "packages/observability/package.json")).includes(`"name": "${NPM_NAME}"`);

  const results = [];
  const add = (path, status, detail) => results.push({ path, status, detail });
  for (const [dir, kind] of [...services].sort()) {
    const exemption = config.exempt.find((e) => e.path === dir);
    if (exemption && (!agreed || agreed.has(dir))) {
      add(dir, "exempt", exemption.reason);
      continue;
    }
    if (kind === "android") {
      add(dir, "exempt", "Android app: no Kotlin package yet");
      continue;
    }
    const pending = exemption ? " (its exemption is not on the base branch yet)" : "";
    const fail = (why) => add(dir, "block", `${kind}: ${why}${pending}`);
    if (isSource && imports(root, dir, tree, services, /shared\/observability\.ts|@tanksterai\/observability/)) {
      add(dir, "ok", "uses the package's source");
      continue;
    }
    const dep = dependency(root, dir);
    if (!dep) fail("does not depend on the observability package");
    else if (dep.bad) fail(dep.bad);
    else {
      const file = resolve(root, dep.at, dep.file);
      const name = dep.file.split("/").pop();
      if (!existsSync(file)) fail(`${dep.file} is not committed`);
      else if (!Object.hasOwn(releases, name)) fail(`${name} is not a listed release`);
      else if (createHash("sha256").update(readFileSync(file)).digest("hex") !== releases[name]) fail(`${name} differs from the released file`);
      else if (!imports(root, dir, tree, services, name.endsWith(".whl") ? /\btankster_observability\b/ : /['"]@tanksterai\/observability['"]/))
        fail("depends on the package but never imports it");
      else add(dir, "ok", name);
    }
  }
  if (!isSource)
    for (const [dir, files] of tree)
      for (const f of files)
        if (SOURCE.test(f) && read(join(root, dir, f)).startsWith(KIT_HEADER))
          add(under(dir, f), "block", "a copy of the kit: import the package instead");
  for (const e of config.exempt)
    if (!services.has(e.path)) add(e.path, "note", "exemption for a path that is not a service");
  // A public repository cannot vendor the package; it is reported, never blocked, until its own route exists.
  if (isPublic) for (const r of results) if (r.status === "block") r.status = "public";
  return { results, blocking: results.filter((r) => r.status === "block").length };
}

function main(argv) {
  const opt = { cwd: ".", releases: join(dirname(fileURLToPath(import.meta.url)), "observability-releases.json") };
  let enforce = false;
  let json = false;
  let isPublic = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--enforce") enforce = true;
    else if (a === "--json") json = true;
    else if (a === "--public") isPublic = true;
    else if (["--cwd", "--base", "--releases"].includes(a) && argv[i + 1]) opt[a.slice(2)] = argv[++i];
    else throw new Error(`unknown or incomplete argument: ${a}`);
  }
  // The list is the standards' own, never the checked repository's, unless a caller names one.
  const list = JSON.parse(readFileSync(opt.releases, "utf8"));
  const out = checkObservability(resolve(opt.cwd), { releases: list.releases, base: opt.base, isPublic });
  if (json) console.log(JSON.stringify(out));
  else {
    for (const r of out.results) console.log(`${r.status.toUpperCase().padEnd(6)} ${r.path}  ${r.detail}`);
    console.log(out.blocking ? `observability: ${out.blocking} would block${enforce ? "" : " (advisory)"}` : "observability: ok");
  }
  return enforce && out.blocking ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`observability: ${e.message}`);
    process.exitCode = 2;
  }
}
