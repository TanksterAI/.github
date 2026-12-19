#!/usr/bin/env node
// Tankster AI standards sync: computes drift between a target repository and the
// org standards, and (only with --write) brings the thin local config files back
// in line. Zero dependencies. Public repository: nothing here is secret.
//
//   node sync.mjs --target <repo checkout> [--standards <dir>] [--lang node,python,rust]
//                 [--check | --write] [--keep-local] [--json]
//
//   (default)  dry run: print the plan, write nothing, exit 0
//   --check    print the plan, write nothing, exit 1 if anything has drifted
//   --write    write the files and .github/standards.lock
//
// Exit codes: 0 ok, 1 drift (--check only), 2 usage or safety error.
//
// Hard rules, enforced in code and by tests:
//   * It only ever touches the paths in ALLOWED_PATHS. The manifest may pick from
//     that list; it cannot extend it. Nothing under .github/workflows, ever.
//   * It never follows a symlink, never deletes a file, never leaves the target.
//   * .claude/settings.json may contain only the two fixed hooks (see validateSettings).
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync, unlinkSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const LOCK_PATH = ".github/standards.lock";

// The complete set of files this tool may create or change in a target repository.
export const ALLOWED_PATHS = Object.freeze([
  ".editorconfig",
  "lefthook.yml",
  "biome.json",
  "biome.shared.json",
  "ruff.toml",
  "ruff.shared.toml",
  "rustfmt.toml",
  "clippy.toml",
  ".github/quality.json",
  "standards/check/check.mjs",
  "standards/check/quality.schema.json",
  "standards/pr-policy/limits.json",
  LOCK_PATH,
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/settings.json",
]);

const SETTINGS_PATH = ".claude/settings.json";
const GUARD = "[ -f standards/check/check.mjs ] && node standards/check/check.mjs";
// The only hooks the standards may install: event -> the one command allowed for it.
export const SETTINGS_HOOKS = Object.freeze({
  SessionStart: `${GUARD} --preflight || true`,
  Stop: `${GUARD} --size-alarm || true`,
});

export class UsageError extends Error {}

// Where a manifest source is read from: "template" (the default) is standards/template/, "standards"
// is the standards tree itself, limited to the directories of the files it carries into target repos.
const SOURCE_ROOTS = Object.freeze({ template: null, standards: ["check", "pr-policy"] });

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sameKeys = (o, keys) => {
  const k = Object.keys(o).sort();
  return k.length === keys.length && k.every((x, i) => x === [...keys].sort()[i]);
};

/** Throws unless `p` is one of ALLOWED_PATHS and cannot reach outside the repo or into workflows. */
export function assertAllowedPath(p) {
  if (typeof p !== "string" || p === "") throw new UsageError("invalid path: empty");
  if (p.includes("\0") || p.includes("\\")) throw new UsageError(`invalid path ${JSON.stringify(p)}`);
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) throw new UsageError(`path ${JSON.stringify(p)} is not allowed: absolute`);
  const segs = p.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) {
    throw new UsageError(`path ${JSON.stringify(p)} is not allowed: empty, "." or ".." segment`);
  }
  if (/^\.github\/workflows(\/|$)/i.test(p) || /^\.git(\/|$)/i.test(p)) {
    throw new UsageError(`path ${JSON.stringify(p)} is not allowed: workflows and .git are never written`);
  }
  if (!ALLOWED_PATHS.includes(p)) {
    throw new UsageError(`path ${JSON.stringify(p)} is not in the sync allow-list`);
  }
  return p;
}

/** Throws unless the text is agent settings holding only the fixed hooks. */
export function validateSettings(text, label = SETTINGS_PATH) {
  const fail = (why) => {
    throw new UsageError(`${label}: settings refused, ${why}`);
  };
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return fail("not valid JSON");
  }
  if (!isObj(doc) || !sameKeys(doc, ["hooks"])) fail('the only key group allowed is "hooks"');
  if (!isObj(doc.hooks) || Object.keys(doc.hooks).length === 0) fail('"hooks" must list at least one event');
  for (const [event, groups] of Object.entries(doc.hooks)) {
    const command = SETTINGS_HOOKS[event];
    if (command === undefined) fail(`hook event ${JSON.stringify(event)} is not allowed`);
    if (!Array.isArray(groups) || groups.length !== 1) fail(`${event} must hold exactly one hook group`);
    const [group] = groups;
    if (!isObj(group) || !sameKeys(group, ["hooks"]) || !Array.isArray(group.hooks) || group.hooks.length !== 1) {
      fail(`${event} group must be exactly {"hooks":[one hook]}`);
    }
    const [hook] = group.hooks;
    if (!isObj(hook) || !sameKeys(hook, ["type", "command"]) || hook.type !== "command" || hook.command !== command) {
      fail(`${event} hook must be the one fixed command`);
    }
  }
}

function readJson(path, what) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new UsageError(`${what}: cannot read or parse (${e.code ?? e.message})`);
  }
}

/** Reads and fully validates the manifest and every source it names. Nothing is written. */
export function loadStandards(standardsDir) {
  const root = resolve(standardsDir);
  const manifest = readJson(join(root, "sync", "manifest.json"), "manifest.json");
  if (!isObj(manifest) || manifest.version !== 1) throw new UsageError("manifest.json: version must be 1");
  if (typeof manifest.standards_version !== "string" || manifest.standards_version === "") {
    throw new UsageError("manifest.json: standards_version must be a non-empty string");
  }
  if (!isObj(manifest.detect)) throw new UsageError("manifest.json: detect must be an object");
  if (!Array.isArray(manifest.files)) throw new UsageError("manifest.json: files must be an array");
  const roots = { template: realpathSync(join(root, "template")) };
  const entries = manifest.files.map((f, i) => {
    if (!isObj(f)) throw new UsageError(`manifest.json: files[${i}] is not an object`);
    assertAllowedPath(f.path);
    if (!["managed", "seed"].includes(f.mode)) throw new UsageError(`manifest.json: ${f.path}: mode must be managed or seed`);
    const langs = f.languages === "all" ? "all" : f.languages;
    if (langs !== "all" && !(Array.isArray(langs) && langs.length > 0 && langs.every((l) => l in manifest.detect))) {
      throw new UsageError(`manifest.json: ${f.path}: languages must be "all" or a list of detected languages`);
    }
    if (typeof f.source !== "string" || f.source === "" || f.source.includes("\0") || f.source.includes("\\")) {
      throw new UsageError(`manifest.json: ${f.path}: invalid source`);
    }
    const rootName = f.root ?? "template";
    if (!Object.hasOwn(SOURCE_ROOTS, rootName)) throw new UsageError(`manifest.json: ${f.path}: unknown root ${JSON.stringify(rootName)}`);
    const dirs = SOURCE_ROOTS[rootName];
    if (dirs && !dirs.some((d) => f.source.startsWith(`${d}/`))) {
      throw new UsageError(`manifest.json: ${f.path}: a standards-root source must sit under ${dirs.map((d) => `${d}/`).join(" or ")}`);
    }
    roots[rootName] ??= realpathSync(root);
    const base = roots[rootName];
    const abs = resolve(base, f.source);
    if (!abs.startsWith(base + sep) || f.source.split("/").includes("..")) throw new UsageError(`manifest.json: ${f.path}: source escapes the ${rootName} tree`);
    let real;
    try {
      if (lstatSync(abs).isSymbolicLink()) throw new Error("symlink");
      real = realpathSync(abs);
      if (!lstatSync(real).isFile()) throw new Error("not a file");
    } catch (e) {
      if (e.code === "ENOENT" && rootName !== "template") {
        throw new UsageError(
          `manifest.json: ${f.path}: source ${f.source} is missing from the standards checkout. It is shipped by another change; ` +
          `every manifest entry with a root of "standards" lists what must be merged first. Nothing was written.`);
      }
      throw new UsageError(`manifest.json: ${f.path}: source ${f.source} is missing, not a regular file, or a symlink`);
    }
    if (!real.startsWith(base + sep)) throw new UsageError(`manifest.json: ${f.path}: source escapes the ${rootName} tree`);
    const content = readFileSync(real);
    if (f.path === SETTINGS_PATH) validateSettings(content.toString("utf8"), `source ${f.source}`);
    return { path: f.path, source: f.source, root: rootName, mode: f.mode, languages: langs, content, hash: sha256(content) };
  });
  return { manifest, entries };
}

export function detectLanguages(targetRoot, manifest) {
  return Object.keys(manifest.detect).filter((lang) =>
    (Array.isArray(manifest.detect[lang]) ? manifest.detect[lang] : []).some((f) => existsSync(join(targetRoot, f))));
}

/** Throws if `rel` or any directory above it inside the target is a symlink. */
function assertNoSymlinks(targetRoot, rel) {
  let cur = targetRoot;
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return;
      throw e;
    }
    if (st.isSymbolicLink()) throw new UsageError(`${rel}: ${cur.slice(targetRoot.length + 1)} is a symlink; refusing to touch it`);
  }
}

function parseLock(targetRoot) {
  const p = join(targetRoot, LOCK_PATH);
  if (!existsSync(p)) return { exists: false, text: null, files: {} };
  const text = readFileSync(p, "utf8");
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`${LOCK_PATH} is not valid JSON; fix or delete it by hand`);
  }
  if (!isObj(doc) || doc.lock_version !== 1 || !isObj(doc.files)) throw new UsageError(`${LOCK_PATH}: unsupported format`);
  for (const [path, hash] of Object.entries(doc.files)) {
    if (path === LOCK_PATH) throw new UsageError(`${LOCK_PATH}: lists itself`);
    assertAllowedPath(path);
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new UsageError(`${LOCK_PATH}: bad hash for ${path}`);
  }
  return { exists: true, text, files: doc.files };
}

// An existing settings file is only ever replaced when it already is the approved hooks-only
// content (same JSON, whatever the formatting). Anything else, including a hooks-only file with
// different hooks, belongs to the repository and is reported as blocked, never overwritten.
const settingsBlocked = (cur, approved) => {
  try {
    const a = JSON.parse(cur.toString("utf8"));
    const b = JSON.parse(approved.toString("utf8"));
    return JSON.stringify(canonical(a)) !== JSON.stringify(canonical(b));
  } catch {
    return true;
  }
};

const canonical = (v) =>
  Array.isArray(v) ? v.map(canonical)
  : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]))
  : v;

/** Computes the plan. Reads the target, writes nothing. */
export function plan({ standardsDir, targetDir, langs, keepLocal = false }) {
  let targetRoot;
  try {
    targetRoot = realpathSync(resolve(targetDir));
    if (!lstatSync(targetRoot).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new UsageError("--target is not an existing directory");
  }
  const { manifest, entries } = loadStandards(standardsDir);
  const order = langs ?? detectLanguages(targetRoot, manifest);
  for (const l of order) if (!(l in manifest.detect)) throw new UsageError(`unknown language ${JSON.stringify(l)}`);
  const lock = parseLock(targetRoot);

  // One entry per path: "all" first, then languages in order; first match wins.
  const chosen = new Map();
  const rank = (e) => (e.languages === "all" ? -1 : Math.min(...e.languages.map((l) => (order.includes(l) ? order.indexOf(l) : Infinity))));
  for (const e of [...entries].sort((a, b) => rank(a) - rank(b))) {
    if (rank(e) === Infinity || chosen.has(e.path)) continue;
    chosen.set(e.path, e);
  }

  const files = [];
  for (const e of chosen.values()) {
    assertNoSymlinks(targetRoot, e.path);
    const abs = join(targetRoot, e.path);
    const cur = existsSync(abs) ? readFileSync(abs) : null;
    const C = cur ? sha256(cur) : null;
    const L = lock.files[e.path] ?? null;
    let state;
    if (e.mode === "seed") state = C === null ? "seed-missing" : "seed-present";
    else if (C === null) state = "missing";
    else if (C === e.hash) state = "ok";
    else if (e.path === SETTINGS_PATH && settingsBlocked(cur, e.content)) state = "blocked";
    else if (L === C) state = "outdated";
    else if (L === e.hash) state = "locally-edited";
    else state = "diverged";
    files.push({ path: e.path, mode: e.mode, state, source: e.source, hash: e.hash, entry: e });
  }
  for (const path of Object.keys(lock.files)) {
    if (!chosen.has(path)) {
      assertNoSymlinks(targetRoot, path);
      files.push({ path, mode: "managed", state: "orphan", source: null, hash: null, entry: null });
    }
  }

  const skipped = (f) => f.state === "blocked" || (keepLocal && (f.state === "locally-edited" || f.state === "diverged"));
  const lockFiles = {};
  for (const f of files) {
    if (f.mode !== "managed" || f.state === "orphan") continue;
    if (f.state === "blocked") continue;
    if (skipped(f)) {
      if (lock.files[f.path]) lockFiles[f.path] = lock.files[f.path];
      continue;
    }
    lockFiles[f.path] = f.hash;
  }
  const sorted = Object.fromEntries(Object.entries(lockFiles).sort(([a], [b]) => (a < b ? -1 : 1)));
  const lockText =
    JSON.stringify({ lock_version: 1, standards_version: manifest.standards_version, languages: order, files: sorted }, null, 2) + "\n";
  assertNoSymlinks(targetRoot, LOCK_PATH);
  files.push({
    path: LOCK_PATH, mode: "lock", source: null, hash: sha256(lockText),
    state: !lock.exists ? "missing" : lock.text === lockText ? "ok" : "outdated", lockText, entry: null,
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const drift = files.some((f) => !["ok", "seed-present"].includes(f.state));
  return { targetRoot, standardsVersion: manifest.standards_version, languages: order, files, drift, skipped };
}

function atomicWrite(abs, data) {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, data, { mode: 0o644, flag: "wx" });
    renameSync(tmp, abs);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

export function apply(p) {
  const changed = [];
  for (const f of p.files) {
    let data = null;
    if (f.path === LOCK_PATH) {
      if (f.state !== "ok") data = f.lockText;
    } else if (f.mode === "seed") {
      if (f.state === "seed-missing") data = f.entry.content;
    } else if (["missing", "outdated", "locally-edited", "diverged"].includes(f.state) && !p.skipped(f)) {
      data = f.entry.content;
    }
    if (data === null) continue;
    assertAllowedPath(f.path);
    assertNoSymlinks(p.targetRoot, f.path);
    atomicWrite(join(p.targetRoot, f.path), data);
    changed.push(f.path);
  }
  return changed;
}

function parseArgs(argv) {
  const o = { mode: "dry-run", json: false, keepLocal: false, standards: null, target: null, lang: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--target") o.target = val();
    else if (a === "--standards") o.standards = val();
    else if (a === "--lang") o.lang = val().split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--write" || a === "--check") {
      if (o.mode !== "dry-run" && o.mode !== a.slice(2)) throw new UsageError("--write and --check are mutually exclusive");
      o.mode = a.slice(2);
    } else if (a === "--keep-local") o.keepLocal = true;
    else if (a === "--json") o.json = true;
    else throw new UsageError(`unknown argument ${a}`);
  }
  if (!o.target) throw new UsageError("--target <repo checkout> is required");
  return o;
}

export function main(argv, out = process.stdout) {
  const o = parseArgs(argv);
  const standardsDir = o.standards ?? join(dirname(fileURLToPath(import.meta.url)), "..");
  const p = plan({ standardsDir, targetDir: o.target, langs: o.lang, keepLocal: o.keepLocal });
  const changed = o.mode === "write" ? apply(p) : [];
  const report = {
    mode: o.mode,
    standards_version: p.standardsVersion,
    languages: p.languages,
    drift: p.drift,
    changed,
    files: p.files.map(({ path, mode, state, source }) => ({ path, mode, state, source })),
  };
  if (o.json) out.write(JSON.stringify(report, null, 2) + "\n");
  else {
    const w = Math.max(...report.files.map((f) => f.path.length));
    out.write(`standards ${p.standardsVersion}  languages: ${p.languages.join(", ") || "none"}  mode: ${o.mode}\n`);
    for (const f of report.files) out.write(`  ${f.path.padEnd(w)}  ${f.state}${changed.includes(f.path) ? "  (written)" : ""}\n`);
    out.write(p.drift ? "drift: yes\n" : "drift: none\n");
  }
  return o.mode === "check" && p.drift ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`sync: ${e.message}\n`);
      process.exitCode = 2;
    } else throw e;
  }
}
