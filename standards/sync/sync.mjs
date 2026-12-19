#!/usr/bin/env node
// Tankster AI standards sync: computes drift between a target repository and the
// org standards, and (only with --write) brings the thin local config files back
// in line. Zero dependencies. Public repository: nothing here is secret.
//
//   node sync.mjs --target <repo checkout> [--standards <dir>] [--lang node,python,rust]
//                 [--profile <name>] [--check | --write] [--keep-local] [--json]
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
//   * append-if-absent only ever adds to the end of a file, once, after a marker comment; it never
//     edits or removes existing text and reports "blocked" when the file already holds a
//     conflicting table.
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
  "tsconfig.json",
  "tsconfig.shared.json",
  "tsconfig.bundler.shared.json",
  "vitest.config.ts",
  "stryker.config.json",
  "knip.json",
  "standards/typescript/mutate-diff.mjs",
  "pyproject.toml",
  "scripts/mutmut-diff.py",
  "tests/test_properties.py",
  "Cargo.toml",
  "deny.toml",
  "rustfmt.toml",
  "clippy.toml",
  ".config/nextest.toml",
  ".cargo/mutants.toml",
  "standards/rust/versions.toml",
  "standards/rust/commands.toml",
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
const SOURCE_ROOTS = Object.freeze({ template: null, standards: ["check", "pr-policy", "typescript", "rust", "python"] });

const MODES = Object.freeze(["managed", "seed", "append-if-absent"]);
const NAME = /^[a-z][a-z0-9-]*$/;
const MARKER = /^tankster-standards: [a-z0-9][a-z0-9 -]{1,38}[a-z0-9]$/;
const TABLE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const safeRel = (p) => typeof p === "string" && p !== "" && !/[\0\\]/.test(p) && !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.split("/").some((x) => x === "" || x === "." || x === "..");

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

/** The profile names a language defines (its default first), or [] when it has none. */
export const profileNames = (manifest, lang) => {
  const def = manifest.profiles?.[lang];
  return def ? [def.default, ...def.detect.map((d) => d.name)] : [];
};

function validateProfiles(manifest) {
  if (manifest.profiles === undefined) return;
  if (!isObj(manifest.profiles)) throw new UsageError("manifest.json: profiles must be an object");
  for (const [lang, def] of Object.entries(manifest.profiles)) {
    const at = `manifest.json: profiles.${lang}`;
    if (!(lang in manifest.detect)) throw new UsageError(`${at}: not a detected language`);
    if (!isObj(def) || !NAME.test(def.default ?? "") || !Array.isArray(def.detect)) {
      throw new UsageError(`${at}: needs a default profile name and a detect list`);
    }
    const seen = new Set([def.default]);
    for (const d of def.detect) {
      const ok = isObj(d) && NAME.test(d.name ?? "") && !seen.has(d.name)
        && (d.dependency === undefined || (typeof d.dependency === "string" && d.dependency !== ""))
        && (d.files === undefined || (Array.isArray(d.files) && d.files.every(safeRel)))
        && (d.dependency !== undefined || d.files !== undefined);
      if (!ok) throw new UsageError(`${at}: each detect entry needs a new profile name and a dependency or files`);
      seen.add(d.name);
    }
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
  validateProfiles(manifest);
  const roots = { template: realpathSync(join(root, "template")) };

  const readSource = (f, rootName, source) => {
    if (typeof source !== "string" || source === "" || source.includes("\0") || source.includes("\\")) {
      throw new UsageError(`manifest.json: ${f.path}: invalid source`);
    }
    if (!Object.hasOwn(SOURCE_ROOTS, rootName)) throw new UsageError(`manifest.json: ${f.path}: unknown root ${JSON.stringify(rootName)}`);
    const dirs = SOURCE_ROOTS[rootName];
    if (dirs && !dirs.some((d) => source.startsWith(`${d}/`))) {
      throw new UsageError(`manifest.json: ${f.path}: a standards-root source must sit under ${dirs.map((d) => `${d}/`).join(" or ")}`);
    }
    roots[rootName] ??= realpathSync(root);
    const base = roots[rootName];
    const abs = resolve(base, source);
    if (!abs.startsWith(base + sep) || source.split("/").includes("..")) throw new UsageError(`manifest.json: ${f.path}: source escapes the ${rootName} tree`);
    let real;
    try {
      if (lstatSync(abs).isSymbolicLink()) throw new Error("symlink");
      real = realpathSync(abs);
      if (!lstatSync(real).isFile()) throw new Error("not a file");
    } catch (e) {
      if (e.code === "ENOENT" && rootName !== "template") {
        throw new UsageError(
          `manifest.json: ${f.path}: source ${source} is missing from the standards checkout. It is shipped by another change; ` +
          `every manifest entry with a root of "standards" lists what must be merged first. Nothing was written.`);
      }
      throw new UsageError(`manifest.json: ${f.path}: source ${source} is missing, not a regular file, or a symlink`);
    }
    if (!real.startsWith(base + sep)) throw new UsageError(`manifest.json: ${f.path}: source ${source} escapes the ${rootName} tree`);
    const content = readFileSync(real);
    if (f.path === SETTINGS_PATH) validateSettings(content.toString("utf8"), `source ${source}`);
    return { source, content, hash: sha256(content) };
  };

  const entries = manifest.files.map((f, i) => {
    if (!isObj(f)) throw new UsageError(`manifest.json: files[${i}] is not an object`);
    assertAllowedPath(f.path);
    if (!MODES.includes(f.mode)) throw new UsageError(`manifest.json: ${f.path}: mode must be one of ${MODES.join(", ")}`);
    const langs = f.languages === "all" ? "all" : f.languages;
    if (langs !== "all" && !(Array.isArray(langs) && langs.length > 0 && langs.every((l) => l in manifest.detect))) {
      throw new UsageError(`manifest.json: ${f.path}: languages must be "all" or a list of detected languages`);
    }

    // Repo-type profiles: either a restriction (profiles) or one source per profile (profile_sources).
    const profiled = f.profiles !== undefined || f.profile_sources !== undefined;
    let known = [];
    if (profiled) {
      if (!Array.isArray(langs) || langs.length !== 1 || !manifest.profiles?.[langs[0]]) {
        throw new UsageError(`manifest.json: ${f.path}: profile fields need exactly one language that defines profiles`);
      }
      known = profileNames(manifest, langs[0]);
    }
    if (f.profiles !== undefined && !(Array.isArray(f.profiles) && f.profiles.length > 0 && f.profiles.every((p) => known.includes(p)))) {
      throw new UsageError(`manifest.json: ${f.path}: profiles must list known profile names (${known.join(", ")})`);
    }
    if (f.profile_sources !== undefined) {
      if (f.source !== undefined) throw new UsageError(`manifest.json: ${f.path}: give source or profile_sources, not both`);
      const keys = isObj(f.profile_sources) ? Object.keys(f.profile_sources) : [];
      if (keys.length !== known.length || !keys.every((k) => known.includes(k))) {
        throw new UsageError(`manifest.json: ${f.path}: profile_sources: unknown profile or a profile without a source (${known.join(", ")})`);
      }
    }

    // The append mode: a marker, whether the file may be created, and what already in the file conflicts.
    if (f.mode === "append-if-absent") {
      if (typeof f.marker !== "string" || !MARKER.test(f.marker)) throw new UsageError(`manifest.json: ${f.path}: marker must be one line starting "tankster-standards: "`);
      if (f.create !== undefined && typeof f.create !== "boolean") throw new UsageError(`manifest.json: ${f.path}: create must be true or false`);
      if (f.conflict_tables !== undefined && !(Array.isArray(f.conflict_tables) && f.conflict_tables.every((t) => typeof t === "string" && TABLE.test(t)))) {
        throw new UsageError(`manifest.json: ${f.path}: conflict_tables must list dotted TOML table names`);
      }
      if (f.conflict_files !== undefined && !(Array.isArray(f.conflict_files) && f.conflict_files.every(safeRel))) {
        throw new UsageError(`manifest.json: ${f.path}: conflict_files must list relative paths inside the repository`);
      }
    } else if (["marker", "create", "conflict_tables", "conflict_files"].some((k) => f[k] !== undefined)) {
      throw new UsageError(`manifest.json: ${f.path}: marker, create and conflict fields belong to append-if-absent entries only`);
    }

    const rootName = f.root ?? "template";
    const variants = new Map();
    if (f.profile_sources) for (const [name, source] of Object.entries(f.profile_sources)) variants.set(name, readSource(f, rootName, source));
    else variants.set("*", readSource(f, rootName, f.source));
    return {
      path: f.path, root: rootName, mode: f.mode, languages: langs,
      profiles: f.profiles ?? null, variants,
      marker: f.marker, create: f.create === true,
      conflictTables: f.conflict_tables ?? [], conflictFiles: f.conflict_files ?? [],
    };
  });
  return { manifest, entries };
}

export function detectLanguages(targetRoot, manifest) {
  return Object.keys(manifest.detect).filter((lang) =>
    (Array.isArray(manifest.detect[lang]) ? manifest.detect[lang] : []).some((f) => existsSync(join(targetRoot, f))));
}

const dependenciesOf = (targetRoot) => {
  try {
    const pkg = JSON.parse(readFileSync(join(targetRoot, "package.json"), "utf8"));
    return isObj(pkg) ? ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].map((k) => (isObj(pkg[k]) ? pkg[k] : {})) : [];
  } catch {
    return [];
  }
};

/**
 * The profile of each language: the --profile choice, else the first detect rule that matches the repo,
 * else the one the lock remembers, else the language's default.
 */
function resolveProfiles(manifest, order, targetRoot, remembered, override) {
  const out = {};
  for (const lang of order) {
    const def = manifest.profiles?.[lang];
    if (!def) continue;
    const names = profileNames(manifest, lang);
    if (override !== null && names.includes(override)) {
      out[lang] = override;
      continue;
    }
    const hit = def.detect.find((d) =>
      (d.dependency !== undefined && dependenciesOf(targetRoot).some((deps) => Object.hasOwn(deps, d.dependency)))
      || (d.files ?? []).some((f) => existsSync(join(targetRoot, f))));
    out[lang] = hit?.name ?? (names.includes(remembered[lang]) ? remembered[lang] : def.default);
  }
  return out;
}

// ---- append-if-absent ------------------------------------------------------------------------------
const splitKey = (text) => {
  const parts = [];
  let cur = "";
  let quote = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ".") {
      parts.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  parts.push(cur.trim());
  return parts;
};
const KEY = String.raw`(?:"[^"]*"|'[^']*'|[A-Za-z0-9_-]+)`;
const KEY_LINE = new RegExp(String.raw`^(${KEY}(?:\s*\.\s*${KEY})*)\s*=\s*(.*)$`);

/** Every dotted table and key path a TOML text defines (a line scanner: no values are parsed). */
export function tomlPaths(text) {
  const seen = new Set();
  let table = [];
  let multi = null;
  for (const raw of text.split(/\r?\n/)) {
    if (multi) {
      if (raw.includes(multi)) multi = null;
      continue;
    }
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[\[?(.+?)\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) {
      table = splitKey(header[1]);
      seen.add(table.join("."));
      continue;
    }
    const key = KEY_LINE.exec(line);
    if (!key) continue;
    seen.add([...table, ...splitKey(key[1])].join("."));
    const value = key[2].trim();
    for (const delim of ['"""', "'''"]) if (value.startsWith(delim) && !value.slice(3).includes(delim)) multi = delim;
  }
  return seen;
}

const markerPattern = (marker) => new RegExp(`^# ${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");

/** The state of an append-if-absent file: ok, append-pending or blocked (with the reason). */
function appendState(e, cur, targetRoot) {
  if (cur === null && !e.create) return { state: "blocked", detail: `${e.path} does not exist; create it first, then run the sync again` };
  const text = cur === null ? "" : cur.toString("utf8");
  if (markerPattern(e.marker).test(text)) return { state: "ok" };
  const paths = tomlPaths(text);
  const tables = e.conflictTables.filter((t) => [...paths].some((p) => p === t || p.startsWith(`${t}.`)));
  const files = e.conflictFiles.filter((f) => existsSync(join(targetRoot, f)));
  if (tables.length || files.length) {
    const why = [tables.length ? `already defines ${tables.join(", ")}` : null, files.length ? `has ${files.join(", ")}, which would shadow it` : null].filter(Boolean);
    return { state: "blocked", detail: `${why.join(" and ")}; merge the standard's block by hand (it is never edited over)` };
  }
  return { state: "append-pending" };
}

/** The file's bytes plus the block: the existing bytes are never touched. */
function appendBlock(e, content, cur) {
  const existing = cur ?? Buffer.alloc(0);
  const body = content.toString("utf8").replace(/\r\n/g, "\n").replace(/\n*$/, "\n");
  const gap = existing.length === 0 ? "" : existing.at(-1) === 0x0a ? "\n" : "\n\n";
  return Buffer.concat([existing, Buffer.from(`${gap}# ${e.marker}\n${body}# end ${e.marker}\n`)]);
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
  if (!existsSync(p)) return { exists: false, text: null, files: {}, profiles: {} };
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
  if (doc.profiles !== undefined && !(isObj(doc.profiles) && Object.values(doc.profiles).every((v) => typeof v === "string"))) {
    throw new UsageError(`${LOCK_PATH}: profiles must map a language to a profile name`);
  }
  return { exists: true, text, files: doc.files, profiles: doc.profiles ?? {} };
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
export function plan({ standardsDir, targetDir, langs, keepLocal = false, profile = null }) {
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
  for (const [lang, name] of Object.entries(lock.profiles)) {
    if (!profileNames(manifest, lang).includes(name)) throw new UsageError(`${LOCK_PATH}: unknown profile ${JSON.stringify(name)} for ${JSON.stringify(lang)}`);
  }
  if (profile !== null && !order.some((l) => profileNames(manifest, l).includes(profile))) {
    throw new UsageError(`--profile ${JSON.stringify(profile)}: no language of this repository has a profile of that name`);
  }
  const profiles = resolveProfiles(manifest, order, targetRoot, lock.profiles, profile);

  // One entry per path: "all" first, then languages in order; first match wins.
  const chosen = new Map();
  const rank = (e) => (e.languages === "all" ? -1 : Math.min(...e.languages.map((l) => (order.includes(l) ? order.indexOf(l) : Infinity))));
  // The source an entry has for this repo's profile, or null when the entry is for other profiles.
  const variantOf = (e) => {
    if (e.profiles && !e.profiles.includes(profiles[e.languages[0]])) return null;
    return e.variants.get("*") ?? e.variants.get(profiles[e.languages[0]]);
  };
  for (const e of [...entries].sort((a, b) => rank(a) - rank(b))) {
    if (rank(e) === Infinity || chosen.has(e.path)) continue;
    const v = variantOf(e);
    if (v) chosen.set(e.path, { entry: e, v });
  }

  const files = [];
  for (const { entry: e, v } of chosen.values()) {
    assertNoSymlinks(targetRoot, e.path);
    const abs = join(targetRoot, e.path);
    const cur = existsSync(abs) ? readFileSync(abs) : null;
    const C = cur ? sha256(cur) : null;
    const L = lock.files[e.path] ?? null;
    let state;
    let detail;
    if (e.mode === "append-if-absent") ({ state, detail } = appendState(e, cur, targetRoot));
    else if (e.mode === "seed") state = C === null ? "seed-missing" : "seed-present";
    else if (C === null) state = "missing";
    else if (C === v.hash) state = "ok";
    else if (e.path === SETTINGS_PATH && settingsBlocked(cur, v.content)) state = "blocked";
    else if (L === C) state = "outdated";
    else if (L === v.hash) state = "locally-edited";
    else state = "diverged";
    files.push({ path: e.path, mode: e.mode, state, detail, source: v.source, hash: v.hash, entry: e, content: v.content });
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
    JSON.stringify({
      lock_version: 1, standards_version: manifest.standards_version, languages: order,
      ...(Object.keys(profiles).length ? { profiles } : {}), files: sorted,
    }, null, 2) + "\n";
  assertNoSymlinks(targetRoot, LOCK_PATH);
  files.push({
    path: LOCK_PATH, mode: "lock", source: null, hash: sha256(lockText),
    state: !lock.exists ? "missing" : lock.text === lockText ? "ok" : "outdated", lockText, entry: null,
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const drift = files.some((f) => !["ok", "seed-present"].includes(f.state));
  return { targetRoot, standardsVersion: manifest.standards_version, languages: order, profiles, files, drift, skipped };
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
      if (f.state === "seed-missing") data = f.content;
    } else if (f.mode === "append-if-absent") {
      // Decided again on the bytes now on disk: only an untouched, unblocked file is appended to.
      assertNoSymlinks(p.targetRoot, f.path);
      const abs = join(p.targetRoot, f.path);
      const cur = existsSync(abs) ? readFileSync(abs) : null;
      if (f.state === "append-pending" && appendState(f.entry, cur, p.targetRoot).state === "append-pending") data = appendBlock(f.entry, f.content, cur);
    } else if (["missing", "outdated", "locally-edited", "diverged"].includes(f.state) && !p.skipped(f)) {
      data = f.content;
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
  const o = { mode: "dry-run", json: false, keepLocal: false, standards: null, target: null, lang: null, profile: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === "--target") o.target = val();
    else if (a === "--standards") o.standards = val();
    else if (a === "--profile") o.profile = val();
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
  const p = plan({ standardsDir, targetDir: o.target, langs: o.lang, keepLocal: o.keepLocal, profile: o.profile });
  const changed = o.mode === "write" ? apply(p) : [];
  const report = {
    mode: o.mode,
    standards_version: p.standardsVersion,
    languages: p.languages,
    profiles: p.profiles,
    drift: p.drift,
    changed,
    files: p.files.map(({ path, mode, state, source, detail }) => ({ path, mode, state, source, ...(detail ? { detail } : {}) })),
  };
  if (o.json) out.write(JSON.stringify(report, null, 2) + "\n");
  else {
    const w = Math.max(...report.files.map((f) => f.path.length));
    const profs = Object.entries(p.profiles).map(([l, n]) => `${l}=${n}`).join(", ");
    out.write(`standards ${p.standardsVersion}  languages: ${p.languages.join(", ") || "none"}${profs ? `  profiles: ${profs}` : ""}  mode: ${o.mode}\n`);
    for (const f of report.files) out.write(`  ${f.path.padEnd(w)}  ${f.state}${changed.includes(f.path) ? "  (written)" : ""}${f.detail ? `  (${f.detail})` : ""}\n`);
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
