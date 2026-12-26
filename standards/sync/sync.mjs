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
// Exit codes: 0 ok, 1 drift (--check only), 2 usage or safety error, or any unexpected failure (a report
// that could not be written included), 3 finished but a person is needed: --write left a blocked file, or the
// only languages found are in subdirectories, which this tool does not check.
//
// Hard rules, enforced in code and by tests:
//   * It only ever touches the paths in ALLOWED_PATHS. The manifest may pick from
//     that list; it cannot extend it. Nothing under .github/workflows, ever.
//   * It never follows a symlink, never deletes a file, never leaves the target.
//   * It never replaces a file the lock does not track: a repository's own file is reported as "blocked".
//   * .claude/settings.json may contain only the three fixed hooks (see validateSettings).
//   * The files of a bundle are written together or not at all, and a bundle never writes over a local edit
//     (see holdBundles). A "merge": "json" file that is the repository's gets the standard's entry added
//     beside its own, and nothing of its own is removed (see merge.mjs).
//   * append-if-absent adds a marked block to the end of a file, once, and later replaces only the text
//     between its own start and end markers when the standard moves on; it never edits or removes anything
//     outside them, and reports "blocked" when the file already holds a conflicting table, when the
//     composed file would repeat a table or key, or when the block was edited or emptied.
import { createHash } from "node:crypto";
import {
  linkSync,
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync, unlinkSync,
} from "node:fs";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { entryHash, entryOf, mergeConfig } from "./merge.mjs";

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
  "standards/lint/lint.config.json",
  "standards/lint/house.mjs",
  "standards/lint/counts.mjs",
  "standards/lint/ratchet.py",
  "standards/lint/no-baseline.json",
  "standards/lint/ast-grep/typescript/sgconfig.yml",
  "standards/lint/ast-grep/typescript/rules/comment-banner.yml",
  "standards/lint/ast-grep/typescript/rules/comment-decoration.yml",
  "standards/lint/ast-grep/typescript/rules/comment-issue-reference.yml",
  "standards/lint/ast-grep/typescript/rules/comment-markers.yml",
  "standards/lint/ast-grep/typescript/rules/comment-ticket-id.yml",
  "standards/lint/ast-grep/typescript/rules/no-alias-reexport.yml",
  "standards/lint/ast-grep/typescript/rules/no-boolean-flag-params.yml",
  "standards/lint/ast-grep/typescript/rules/no-compat-shims.yml",
  "standards/lint/ast-grep/typescript/rules/no-default-export-with-others.yml",
  "standards/lint/ast-grep/typescript/rules/no-double-assertion.yml",
  "standards/lint/ast-grep/typescript/rules/no-empty-catch.yml",
  "standards/lint/ast-grep/typescript/rules/no-empty-promise-catch.yml",
  "standards/lint/ast-grep/typescript/rules/no-internal-path-in-calls.yml",
  "standards/lint/ast-grep/typescript/rules/no-jsdoc-types.yml",
  "standards/lint/ast-grep/typescript/rules/no-long-relative-in-calls.yml",
  "standards/lint/ast-grep/typescript/rules/no-real-clock-or-random-in-tests.yml",
  "standards/lint/ast-grep/typescript/rules/no-sleep-in-tests.yml",
  "standards/lint/ast-grep/typescript/rules/no-snapshot-only-tests.yml",
  "eslint.shared.mjs",
  "depcruise.shared.mjs",
  "eslint.config.mjs",
  "eslint.typed.config.mjs",
  ".dependency-cruiser.mjs",
  "pyproject.toml",
  "scripts/mutmut-diff.py",
  "Cargo.toml",
  "standards/python/commands.toml",
  "standards/python/versions.toml",
  "ruff-ratchet.toml",
  "scripts/ratchet.py",
  ".ast-grep/python/sgconfig.yml",
  ".ast-grep/python/rules/cast-any.yml",
  ".ast-grep/python/rules/comment-banner.yml",
  ".ast-grep/python/rules/comment-ticket-id.yml",
  ".ast-grep/python/rules/except-swallowed.yml",
  ".ast-grep/python/rules/hypothesis-settings-in-profiles.yml",
  ".ast-grep/python/rules/ignore-needs-reason.yml",
  ".ast-grep/python/rules/mypy-inline-config.yml",
  ".ast-grep/python/rules/nested-ternary.yml",
  ".ast-grep/python/rules/pytest-skip-banned.yml",
  ".ast-grep/python/rules/suppress-blind.yml",
  ".ast-grep/python/rules/test-sleep.yml",
  ".ast-grep/python/rules/test-unseeded-random.yml",
  ".ast-grep/python/rules/test-wall-clock.yml",
  ".ast-grep/python/rules/test-without-assert.yml",
  "scripts/unsafe-allowlist.py",
  ".ast-grep/rust/sgconfig.yml",
  ".ast-grep/rust/rules/bool-flag-wrapped.yml",
  ".ast-grep/rust/rules/comment-banner.yml",
  ".ast-grep/rust/rules/comment-commented-out-code.yml",
  ".ast-grep/rust/rules/comment-markers.yml",
  ".ast-grep/rust/rules/comment-ticket-id.yml",
  ".ast-grep/rust/rules/ignore-banned.yml",
  ".ast-grep/rust/rules/positional-params.yml",
  ".ast-grep/rust/rules/swallowed-err.yml",
  ".ast-grep/rust/rules/test-sleep.yml",
  ".ast-grep/rust/rules/test-unseeded-random.yml",
  ".ast-grep/rust/rules/test-wall-clock.yml",
  ".ast-grep/rust/rules/test-without-assert.yml",
  ".ast-grep/rust/rules/unsafe-code.yml",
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
  // The write-guard kit and the agent configs that run it.
  "standards/hooks/kit.txt",
  "standards/hooks/write-guard.ts",
  "standards/hooks/agents.ts",
  "standards/hooks/changes.ts",
  "standards/hooks/package.json",
  "standards/lint/eslint.shared.mjs",
  "standards/lint/ast-grep/python/sgconfig.yml",
  "standards/lint/ast-grep/python/rules/cast-any.yml",
  "standards/lint/ast-grep/python/rules/comment-banner.yml",
  "standards/lint/ast-grep/python/rules/comment-ticket-id.yml",
  "standards/lint/ast-grep/python/rules/except-swallowed.yml",
  "standards/lint/ast-grep/python/rules/hypothesis-settings-in-profiles.yml",
  "standards/lint/ast-grep/python/rules/ignore-needs-reason.yml",
  "standards/lint/ast-grep/python/rules/mypy-inline-config.yml",
  "standards/lint/ast-grep/python/rules/nested-ternary.yml",
  "standards/lint/ast-grep/python/rules/pytest-skip-banned.yml",
  "standards/lint/ast-grep/python/rules/suppress-blind.yml",
  "standards/lint/ast-grep/python/rules/test-sleep.yml",
  "standards/lint/ast-grep/python/rules/test-unseeded-random.yml",
  "standards/lint/ast-grep/python/rules/test-wall-clock.yml",
  "standards/lint/ast-grep/python/rules/test-without-assert.yml",
  "standards/lint/ast-grep/rust/sgconfig.yml",
  "standards/lint/ast-grep/rust/rules/bool-flag-wrapped.yml",
  "standards/lint/ast-grep/rust/rules/comment-banner.yml",
  "standards/lint/ast-grep/rust/rules/comment-commented-out-code.yml",
  "standards/lint/ast-grep/rust/rules/comment-markers.yml",
  "standards/lint/ast-grep/rust/rules/comment-ticket-id.yml",
  "standards/lint/ast-grep/rust/rules/ignore-banned.yml",
  "standards/lint/ast-grep/rust/rules/positional-params.yml",
  "standards/lint/ast-grep/rust/rules/swallowed-err.yml",
  "standards/lint/ast-grep/rust/rules/test-sleep.yml",
  "standards/lint/ast-grep/rust/rules/test-unseeded-random.yml",
  "standards/lint/ast-grep/rust/rules/test-wall-clock.yml",
  "standards/lint/ast-grep/rust/rules/test-without-assert.yml",
  "standards/lint/ast-grep/rust/rules/unsafe-code.yml",
  "standards/lint/ast-grep/go/sgconfig.yml",
  "standards/lint/ast-grep/go/rules/comment-banner.yml",
  "standards/lint/ast-grep/go/rules/comment-ticket-id.yml",
  "standards/lint/ast-grep/go/rules/test-sleep.yml",
  "standards/lint/ast-grep/go/rules/test-unseeded-random.yml",
  "standards/lint/ast-grep/go/rules/test-wall-clock.yml",
  "standards/lint/ast-grep/go/rules/test-without-assert.yml",
  "standards/go/commands.toml",
  "standards/rust/unsafe-allowlist.py",
  ".codex/hooks.json",
  ".cursor/hooks.json",
  ".github/hooks/write-guard.json",
  ".gemini/settings.json",
  ".agents/hooks.json",
  LOCK_PATH,
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/settings.json",
]);

const SETTINGS_PATH = ".claude/settings.json";
// The script the hooks run. The hooks are only as approved as this file is the standard's.
const CHECK_PATH = "standards/check/check.mjs";
const GUARD = "[ -f standards/check/check.mjs ] && node standards/check/check.mjs";
// The only hooks the standards may install: event -> the one command allowed for it.
// The blocking hooks run from the project root and must pass the script's exit code on: 2 is what blocks.
const blocking = (flag) =>
  `cd "\${CLAUDE_PROJECT_DIR:-.}" && if [ -f standards/check/check.mjs ]; then node standards/check/check.mjs ${flag}; fi`;
export const SETTINGS_HOOKS = Object.freeze({
  SessionStart: Object.freeze({ command: `${GUARD} --preflight || true` }),
  PostToolUse: Object.freeze({ matcher: "Edit|Write", command: blocking("--edit-hook") }),
  Stop: Object.freeze({ command: blocking("--stop-hook") }),
});

export class UsageError extends Error {}

// Where a manifest source is read from: "template" (the default) is standards/template/, "standards"
// is the standards tree itself, limited to the directories of the files it carries into target repos.
const SOURCE_ROOTS = Object.freeze({ template: null, standards: ["check", "pr-policy", "typescript", "lint", "rust", "python", "go", "hooks"] });

const MODES = Object.freeze(["managed", "seed", "append-if-absent"]);
const NAME = /^[a-z][a-z0-9-]*$/;
const MARKER = /^tankster-standards: [a-z0-9][a-z0-9 -]{1,38}[a-z0-9]$/;
const TABLE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const SECTION = /^[A-Za-z0-9_.:-]+\*?$/;
// The checks a repository's own members must pass after a block is appended (see optInFindings).
const OPT_INS = Object.freeze(["cargo-lints"]);
const safeRel = (p) => typeof p === "string" && p !== "" && !/[\0\\]/.test(p) && !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.split("/").some((x) => x === "" || x === "." || x === "..");

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
// Text that came from a target repository is printed with its control characters escaped (C0, DEL, C1, line
// separators and the bidirectional overrides), so it can neither drive a terminal nor start a line of its own.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const escaped = (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
const printable = (text) => String(text).replace(CONTROL, escaped);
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
    const approved = Object.hasOwn(SETTINGS_HOOKS, event) ? SETTINGS_HOOKS[event] : undefined;
    if (approved === undefined) fail(`hook event ${JSON.stringify(event)} is not allowed`);
    if (!Array.isArray(groups) || groups.length !== 1) fail(`${event} must hold exactly one hook group`);
    const [group] = groups;
    const keys = approved.matcher === undefined ? ["hooks"] : ["matcher", "hooks"];
    if (!isObj(group) || !sameKeys(group, keys) || group.matcher !== approved.matcher || !Array.isArray(group.hooks) || group.hooks.length !== 1) {
      fail(`${event} group must be exactly {${approved.matcher === undefined ? "" : `"matcher":${JSON.stringify(approved.matcher)},`}"hooks":[one hook]}`);
    }
    const [hook] = group.hooks;
    if (!isObj(hook) || !sameKeys(hook, ["type", "command"]) || hook.type !== "command" || hook.command !== approved.command) {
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

const holdsOneEntry = (content) => {
  try {
    return entryOf(JSON.parse(content.toString("utf8")))?.value !== undefined;
  } catch {
    return false;
  }
};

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
    // Which profile wins when several detect rules match is written down, never a side effect of list order.
    const names = def.detect.map((d) => d.name);
    const pr = def.profile_priority;
    if (!Array.isArray(pr) || pr.length !== names.length || new Set(pr).size !== pr.length || !names.every((n) => pr.includes(n))) {
      throw new UsageError(`${at}: profile_priority must list every detected profile exactly once (${names.join(", ")}), first one wins`);
    }
  }
}

/**
 * The absolute path of a file in the standards tree (not the template), for a source that sits under one of
 * the directories SOURCE_ROOTS names. Throws unless the name is safe and the path stays inside the tree.
 */
export function standardsSource(standardsDir, rootName, source, label) {
  if (typeof source !== "string" || source === "" || source.includes("\0") || source.includes("\\")) throw new UsageError(`${label}: invalid source`);
  if (!Object.hasOwn(SOURCE_ROOTS, rootName) || SOURCE_ROOTS[rootName] === null) throw new UsageError(`${label}: unknown root ${JSON.stringify(rootName)}`);
  const dirs = SOURCE_ROOTS[rootName];
  if (!dirs.some((d) => source.startsWith(`${d}/`))) {
    throw new UsageError(`${label}: a standards-root source must sit under ${dirs.map((d) => `${d}/`).join(" or ")}`);
  }
  const base = realpathSync(resolve(standardsDir));
  const abs = resolve(base, source);
  if (!abs.startsWith(base + sep) || source.split("/").includes("..")) throw new UsageError(`${label}: source escapes the ${rootName} tree`);
  return abs;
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
  // An empty list would find nothing to compare and call every repository clean.
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new UsageError("manifest.json: files must be a list with at least one entry");
  validateProfiles(manifest);
  const roots = { template: realpathSync(join(root, "template")) };

  const readSource = (f, rootName, source) => {
    if (typeof source !== "string" || source === "" || source.includes("\0") || source.includes("\\")) {
      throw new UsageError(`manifest.json: ${f.path}: invalid source`);
    }
    if (!Object.hasOwn(SOURCE_ROOTS, rootName)) throw new UsageError(`manifest.json: ${f.path}: unknown root ${JSON.stringify(rootName)}`);
    roots[rootName] ??= realpathSync(root);
    const base = roots[rootName];
    const abs = SOURCE_ROOTS[rootName] === null
      ? (() => {
        const a = resolve(base, source);
        if (!a.startsWith(base + sep) || source.split("/").includes("..")) throw new UsageError(`manifest.json: ${f.path}: source escapes the ${rootName} tree`);
        return a;
      })()
      : standardsSource(root, rootName, source, `manifest.json: ${f.path}`);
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
    if (!isObj(f)) throw new UsageError(`manifest.json: files[${i}] must be an object`);
    assertAllowedPath(f.path);
    if (!MODES.includes(f.mode)) throw new UsageError(`manifest.json: ${f.path}: mode must be one of ${MODES.join(", ")}`);
    if (f.bundle !== undefined && !(NAME.test(f.bundle) && f.mode === "managed")) {
      throw new UsageError(`manifest.json: ${f.path}: bundle must be a name, on a managed entry`);
    }
    if (f.merge !== undefined && !(f.merge === "json" && f.bundle !== undefined)) {
      throw new UsageError(`manifest.json: ${f.path}: merge must be "json", on a bundle entry`);
    }
    // A bundle goes to every repository; languages then say which of them need the file without it.
    const langs = f.languages ?? (f.bundle === undefined ? undefined : []);
    if (langs !== "all" && !(Array.isArray(langs) && (langs.length > 0 || f.bundle !== undefined) && langs.every((l) => l in manifest.detect))) {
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
      if (f.conflict_sections !== undefined && !(isObj(f.conflict_sections) && Object.entries(f.conflict_sections).every(([file, names]) =>
        safeRel(file) && Array.isArray(names) && names.length > 0 && names.every((n) => typeof n === "string" && SECTION.test(n))))) {
        throw new UsageError(`manifest.json: ${f.path}: conflict_sections must map a relative file to a list of INI section names (a trailing * matches a prefix)`);
      }
      if (f.seed_source !== undefined && (typeof f.seed_source !== "string" || f.seed_source === "")) {
        throw new UsageError(`manifest.json: ${f.path}: seed_source must name a file in the same root as source`);
      }
      if (f.opt_in !== undefined && !OPT_INS.includes(f.opt_in)) {
        throw new UsageError(`manifest.json: ${f.path}: opt_in must be one of ${OPT_INS.join(", ")}`);
      }
    } else if (["marker", "create", "conflict_tables", "conflict_files", "conflict_sections", "opt_in", "seed_source"].some((k) => f[k] !== undefined)) {
      throw new UsageError(`manifest.json: ${f.path}: marker, create, conflict, opt_in and seed_source fields belong to append-if-absent entries only`);
    }

    // What the repository may already have for the same tool: other config files, or a key in a JSON file.
    if (f.equivalents !== undefined || f.equivalent_keys !== undefined) {
      const names = (v) => Array.isArray(v) && v.length > 0;
      if (f.mode === "append-if-absent") throw new UsageError(`manifest.json: ${f.path}: equivalents belong to managed and seed entries (an append entry has its conflict fields)`);
      if (f.equivalents !== undefined && !(names(f.equivalents) && f.equivalents.every(safeRel))) {
        throw new UsageError(`manifest.json: ${f.path}: equivalents must list relative paths inside the repository`);
      }
      if (f.equivalent_keys !== undefined && !(isObj(f.equivalent_keys) && Object.entries(f.equivalent_keys).every(([file, keys]) =>
        safeRel(file) && names(keys) && keys.every((k) => typeof k === "string" && k !== "")))) {
        throw new UsageError(`manifest.json: ${f.path}: equivalent_keys must map a relative JSON file to a list of its top-level keys`);
      }
    }

    const rootName = f.root ?? "template";
    const variants = new Map();
    const seedPart = f.mode === "append-if-absent"
      ? checkParts(f, readSource(f, rootName, f.source), f.seed_source === undefined ? null : readSource(f, rootName, f.seed_source))
      : null;
    if (f.profile_sources) for (const [name, source] of Object.entries(f.profile_sources)) variants.set(name, readSource(f, rootName, source));
    else variants.set("*", readSource(f, rootName, f.source));
    if (f.merge !== undefined && ![...variants.values()].every((v) => holdsOneEntry(v.content))) {
      throw new UsageError(`manifest.json: ${f.path}: a merge source must be JSON with one list holding one entry`);
    }
    return {
      path: f.path, root: rootName, mode: f.mode, languages: langs, bundle: f.bundle ?? null, merge: f.merge !== undefined,
      profiles: f.profiles ?? null, variants,
      marker: f.marker, create: f.create === true,
      conflictTables: f.conflict_tables ?? [], conflictFiles: f.conflict_files ?? [], conflictSections: f.conflict_sections ?? {},
      optIn: f.opt_in ?? null,
      equivalents: f.equivalents ?? [], equivalentKeys: f.equivalent_keys ?? {},
      seed: seedPart,
    };
  });
  return { manifest, entries };
}

/**
 * The standard part of an append entry, and its repo-owned part when it has one, must each be TOML the scanner can read, and the
 * repo-owned part must start with a table header: a bare key first would join the block's last table. A
 * byte-order mark on the repo-owned part is dropped (it would sit in the middle of the file). Returns the
 * repo-owned source, ready to write.
 */
function checkParts(f, block, seed) {
  if (scanToml(block.content.toString("latin1")).uncertain) {
    throw new UsageError(`manifest.json: ${f.path}: source ${block.source} could not be read as TOML`);
  }
  if (seed === null) return null;
  const bom = bomLength(seed.content.toString("latin1"));
  const content = bom === 0 ? seed.content : seed.content.subarray(bom);
  const text = content.toString("latin1");
  if (scanToml(text).uncertain) throw new UsageError(`manifest.json: ${f.path}: seed_source ${seed.source} could not be read as TOML`);
  const first = text.split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#"));
  if (first !== undefined && !first.startsWith("[")) {
    throw new UsageError(`manifest.json: ${f.path}: seed_source ${seed.source} must start with a table header (a key before it would join the standard block's last table)`);
  }
  return { ...seed, content };
}

export function detectLanguages(targetRoot, manifest) {
  return Object.keys(manifest.detect).filter((lang) =>
    (Array.isArray(manifest.detect[lang]) ? manifest.detect[lang] : []).some((f) => existsSync(join(targetRoot, f))));
}

// Directories that hold other people's packages or build output: never a language of this repository.
const NOT_OURS = new Set([".git", "node_modules", "target", "vendor", "dist", "build", ".venv", "venv"]);

/** Files below the root (never at it) with one of `names`, as sorted relative paths. Links are not followed. */
function filesBelow(root, names, enter = () => true) {
  const out = [];
  const walk = (rel) => {
    for (const x of readdirSync(join(root, rel), { withFileTypes: true })) {
      const at = rel ? `${rel}/${x.name}` : x.name;
      if (x.isDirectory() && !NOT_OURS.has(x.name) && enter(at)) walk(at);
      else if (rel && x.isFile() && names.includes(x.name)) out.push(at);
    }
  };
  walk("");
  return out.sort();
}

/** Languages found below the root but not at it: { language: [files] }. The sync only manages the root. */
function languagesBelow(targetRoot, manifest, atRoot) {
  const rest = Object.entries(manifest.detect).filter(([lang, files]) => !atRoot.includes(lang) && Array.isArray(files));
  // The kit's package.json only says its files are modules: it is no language of the repository.
  const found = filesBelow(targetRoot, rest.flatMap(([, files]) => files), (dir) => dir !== "standards/hooks");
  return Object.fromEntries(rest.map(([lang, files]) => [lang, found.filter((f) => files.includes(basename(f)))]).filter(([, hits]) => hits.length));
}

/** The repository's own configs for the tool an entry configures, in words; empty when it has none. */
function equivalentsOf(e, targetRoot) {
  const files = e.equivalents.filter((f) => lstatOrNull(join(targetRoot, f)) !== null);
  const keys = Object.entries(e.equivalentKeys).flatMap(([file, names]) => {
    try {
      const doc = JSON.parse(readFileSync(join(targetRoot, file), "utf8"));
      return names.filter((k) => isObj(doc) && Object.hasOwn(doc, k)).map((k) => `"${k}" in ${file}`);
    } catch {
      return [];
    }
  });
  return [...files, ...keys];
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
 * The profile of each language: the --profile choice, else the first profile in the manifest's profile_priority
 * whose detect rule matches the repo, else the one the lock remembers, else the language's default.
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
    const matches = (d) =>
      (d.dependency !== undefined && dependenciesOf(targetRoot).some((deps) => Object.hasOwn(deps, d.dependency)))
      || (d.files ?? []).some((f) => existsSync(join(targetRoot, f)));
    const hit = def.profile_priority.map((name) => def.detect.find((d) => d.name === name)).find(matches);
    out[lang] = hit?.name ?? (names.includes(remembered[lang]) ? remembered[lang] : def.default);
  }
  return out;
}

// ---- append-if-absent ------------------------------------------------------------------------------
// A conservative TOML reader. It parses structure only (tables, keys, value shapes), never the values, and
// stops with `uncertain` the moment something does not look like TOML, so a file it cannot read is never
// appended to. It sees dotted and quoted keys (with escapes), inline tables, arrays, and all four string forms.
const NUL = "\u0000";
const SCAN_STOP = Symbol("scan-stop");
const ESCAPES = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\u001b", '"': '"', "\\": "\\" };

/**
 * What a TOML text defines: `paths` (dotted names of every table and key, as before), `headers`, `keys`,
 * `values` (a key's value shape, by NUL-joined path), `implicit` (tables made by dotted keys), `spans`
 * (the insides of multi-line strings: text there is never structure), and `uncertain`.
 */
// A byte-order mark, as a character ("\uFEFF") or as the three bytes read one per character (latin1).
const bomLength = (text) => (text.startsWith("\uFEFF") ? 1 : text.startsWith("\u00EF\u00BB\u00BF") ? 3 : 0);

export function scanToml(text) {
  const bom = bomLength(text);
  const s = text.slice(bom);
  const n = s.length;
  const out = { paths: new Set(), headers: [], keys: [], values: new Map(), implicit: new Set(), spans: [], uncertain: false, offset: bom };
  const arrayHeaders = new Set();
  let i = 0;
  const stop = () => {
    throw SCAN_STOP;
  };
  const blank = () => {
    while (i < n && (s[i] === " " || s[i] === "\t" || s[i] === "\r")) i++;
  };
  const gap = () => {
    for (;;) {
      blank();
      if (s[i] === "\n") i++;
      else if (s[i] === "#") while (i < n && s[i] !== "\n") i++;
      else return;
    }
  };
  const endOfLine = () => {
    blank();
    if (s[i] === "#") while (i < n && s[i] !== "\n") i++;
    if (i < n && s[i] !== "\n") stop();
  };
  const unicode = (len) => {
    const hex = s.slice(i, i + len);
    if (hex.length !== len || !/^[0-9a-fA-F]+$/.test(hex)) stop();
    i += len;
    try {
      return String.fromCodePoint(parseInt(hex, 16));
    } catch {
      return stop();
    }
  };
  const escape = () => {
    const c = s[i++];
    if (c === "u") return unicode(4);
    if (c === "U") return unicode(8);
    if (c === "x") return unicode(2);
    if (Object.hasOwn(ESCAPES, c)) return ESCAPES[c];
    return stop();
  };
  /** A string starting at i (quote included): its decoded text. A multi-line string records its span. */
  const string = () => {
    const q = s[i];
    const multi = s.startsWith(q.repeat(3), i);
    let res = "";
    if (!multi) {
      i++;
      for (;;) {
        if (i >= n || s[i] === "\n") stop();
        const c = s[i++];
        if (c === q) return res;
        res += q === '"' && c === "\\" ? escape() : c;
      }
    }
    i += 3;
    if (s[i] === "\r" && s[i + 1] === "\n") i += 2;
    else if (s[i] === "\n") i++;
    const from = i;
    for (;;) {
      if (i >= n) stop();
      if (s.startsWith(q.repeat(3), i)) {
        let run = 3;
        while (s[i + run] === q) run++;
        if (run > 5) stop();
        out.spans.push([from + out.offset, i + out.offset + (run - 3)]);
        res += q.repeat(run - 3);
        i += run;
        return res;
      }
      if (q === '"' && s[i] === "\\") {
        i++;
        if (/[ \t\r\n]/.test(s[i] ?? "")) {
          while (i < n && /[ \t\r\n]/.test(s[i])) i++;
        } else res += escape();
      } else res += s[i++];
    }
  };
  const part = () => {
    if (s[i] === '"' || s[i] === "'") {
      if (s.startsWith(s[i].repeat(3), i)) stop();
      return string();
    }
    const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i, i + 256));
    if (!m) stop();
    i += m[0].length;
    return m[0];
  };
  const dotted = () => {
    const parts = [part()];
    for (;;) {
      blank();
      if (s[i] !== ".") return parts;
      i++;
      blank();
      parts.push(part());
    }
  };
  const record = (parts, desc, extra = {}) => {
    const key = parts.join(NUL);
    out.paths.add(parts.join("."));
    out.values.set(key, desc);
    out.keys.push({ key, parts, viaArray: parts.some((_, k) => arrayHeaders.has(parts.slice(0, k + 1).join(NUL))), ...extra });
  };
  let depth = 0;
  const value = (path) => {
    if (++depth > 64) stop();
    try {
      return valueAt(path);
    } finally {
      depth--;
    }
  };
  const valueAt = (path) => {
    blank();
    const c = s[i];
    if (c === '"' || c === "'") return { kind: "string", text: string() };
    if (c === "[") {
      i++;
      const items = [];
      for (;;) {
        gap();
        if (s[i] === "]") {
          i++;
          return { kind: "array", items };
        }
        const v = value(null);
        items.push(v.kind === "string" ? v.text : null);
        gap();
        if (s[i] === ",") i++;
        else if (s[i] !== "]") stop();
      }
    }
    if (c === "{") {
      i++;
      for (;;) {
        gap();
        if (s[i] === "}") {
          i++;
          return { kind: "table" };
        }
        const parts = dotted();
        blank();
        if (s[i] !== "=") stop();
        i++;
        const full = path ? [...path, ...parts] : null;
        const v = value(full);
        if (full) record(full, v, { inline: true });
        gap();
        if (s[i] === ",") i++;
        else if (s[i] !== "}") stop();
      }
    }
    const start = i;
    while (i < n && !",]}#\n".includes(s[i])) i++;
    const raw = s.slice(start, i).trim();
    if (raw === "") stop();
    return { kind: "bare", raw };
  };
  try {
    let table = [];
    for (;;) {
      gap();
      if (i >= n) break;
      if (s[i] === "[") {
        const arr = s[i + 1] === "[";
        i += arr ? 2 : 1;
        blank();
        const parts = dotted();
        blank();
        if (s[i] !== "]") stop();
        i++;
        if (arr) {
          if (s[i] !== "]") stop();
          i++;
        }
        endOfLine();
        table = parts;
        out.headers.push({ key: parts.join(NUL), parts, array: arr });
        out.paths.add(parts.join("."));
        if (arr) arrayHeaders.add(parts.join(NUL));
        continue;
      }
      const parts = dotted();
      blank();
      if (s[i] !== "=") stop();
      i++;
      const full = [...table, ...parts];
      const v = value(full);
      for (let k = 1; k < parts.length; k++) out.implicit.add([...table, ...parts.slice(0, k)].join(NUL));
      record(full, v);
      endOfLine();
    }
  } catch (e) {
    if (e !== SCAN_STOP) throw e;
    out.uncertain = true;
  }
  return out;
}

/** Every dotted table and key path a TOML text defines (see scanToml). */
export const tomlPaths = (text) => scanToml(text).paths;

/** Whether positions (asked in ascending order) fall inside a multi-line string: one pass over the sorted spans. */
const spanWalker = (scan) => {
  let k = 0;
  return (pos) => {
    while (k < scan.spans.length && scan.spans[k][1] <= pos) k++;
    return k < scan.spans.length && scan.spans[k][0] <= pos;
  };
};
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lf = (t) => t.replace(/\r\n/g, "\n");
// The standard's own text as the block carries it: LF, one final newline.
const norm = (t) => lf(t).replace(/\n*$/, "\n");
const hashBody = (t) => sha256(Buffer.from(t, "latin1")).slice(0, 12);

/**
 * A block's version: the first 12 hex digits of the SHA-256 of its body as written (LF, one final newline).
 * The body in a file is hashed exactly as it stands, so any change to it, blank lines included, is an edit.
 * Text is handled one byte per character (latin1), so the hash is of the file's own bytes.
 */
export const blockVersion = (body) => hashBody(norm(body));

/**
 * The block an append-if-absent entry wrote into a file, found by its marker lines (never one inside a
 * multi-line string): { kind: "none" }, { kind: "bad", detail }, or { kind: "block", version, intact, from, to, eol }
 * where from..to is the whole block (start line through end line, no final newline) and `intact` says the body
 * still hashes to the version in the start marker.
 */
export function findBlock(text, marker, scan = scanToml(text)) {
  const start = new RegExp(`^# ${escapeRe(marker)}(?: v([0-9a-f]{12}))?[ \\t\\r]*$`);
  const end = new RegExp(`^# end ${escapeRe(marker)}[ \\t\\r]*$`);
  const starts = [];
  const ends = [];
  for (const line of markerLines(text, scan)) {
    const m = start.exec(line.raw);
    if (m) starts.push({ ...line, version: m[1] ?? null });
    else if (end.test(line.raw)) ends.push(line);
  }
  if (starts.length === 0) return { kind: "none" };
  const bad = (detail) => ({ kind: "bad", detail });
  if (starts.length > 1) return bad(`the block is duplicated: its start marker appears more than once (${starts.length} times); ${HOW_TO_RESTORE}`);
  if (ends.length !== 1 || ends[0].off < starts[0].off) return bad(`the block's end marker is missing, repeated or before its start, so it cannot be updated safely; ${HOW_TO_RESTORE}`);
  const [a] = starts;
  const [b] = ends;
  if (a.version === null) return bad(`the block's marker has no version, so it cannot be checked or updated; ${HOW_TO_RESTORE}`);
  const bodyStart = a.off + a.raw.length + 1;
  const body = text.slice(bodyStart, b.off);
  const to = b.off + b.raw.length - (b.raw.endsWith("\r") ? 1 : 0);
  const region = text.slice(a.off, to);
  return {
    kind: "block", version: a.version, intact: bodyStart <= b.off && hashBody(lf(body)) === a.version,
    from: a.off, to, eol: region.includes("\r\n") ? "\r\n" : "\n",
  };
}

const HOW_TO_RESTORE = "to restore it, put back the text the standard wrote between the markers, or delete the whole block (both marker lines and everything between them) and run the sync again to append it fresh; settings of your own belong outside the markers, where the sync never reads them";

/** The lines of a text that start outside any multi-line string, with their offsets (a byte-order mark is skipped). */
function* markerLines(text, scan) {
  const inSpan = spanWalker(scan);
  let off = 0;
  let first = true;
  for (const raw of text.split("\n")) {
    const skip = first ? bomLength(text) : 0;
    first = false;
    if (!inSpan(off + skip)) yield { off: off + skip, raw: raw.slice(skip) };
    off += raw.length + 1;
  }
}

/**
 * The repo-owned region next to a block (its own marker pair), or null; `broken` when its end marker is missing.
 * The sync never hashes the region's text, and changes it only to add a table that moved there from the block
 * (restoreMoved). It does read it: the whole-file TOML check covers it (a
 * region that is not valid TOML, or holds an unterminated string, blocks the append), and a marker line of the
 * block written inside it would count as the block.
 */
function repoRegion(text, marker, scan) {
  const start = new RegExp(`^# ${escapeRe(marker)} repo-owned[ \\t\\r]*$`);
  const end = new RegExp(`^# end ${escapeRe(marker)} repo-owned[ \\t\\r]*$`);
  const lines = [...markerLines(text, scan)];
  const a = lines.find((l) => start.test(l.raw));
  if (!a) return null;
  const b = lines.find((l) => l.off > a.off && end.test(l.raw));
  return { from: a.off, to: b ? b.off + b.raw.length - (b.raw.endsWith("\r") ? 1 : 0) : a.off + a.raw.length, broken: !b };
}

const eolOf = (text) => (text.includes("\r\n") ? "\r\n" : "\n");
const blockText = (marker, body, eol) => `# ${marker} v${blockVersion(body)}\n${norm(body)}# end ${marker}`.replace(/\n/g, eol);

const show = (key) => key.split(NUL).join(".");

/**
 * What would be wrong with `after` (the composed file) in the area the block defines: a table or key that
 * would be defined twice, a table that would extend a value, or a table that dotted keys already made.
 * Returns a list of plain-words problems, empty when the file is fine.
 */
export function repeatProblems(after, blockBody, seedBody = null) {
  const frag = scanToml(blockBody);
  if (frag.uncertain) return ["the standard's own block could not be read as TOML"];
  const own = seedBody === null ? null : scanToml(seedBody);
  if (own?.uncertain) return ["the standard's repo-owned part could not be read as TOML"];
  const now = scanToml(after);
  if (now.uncertain) return ["the composed file would not read as TOML"];
  const mine = new Set([...frag.headers, ...(own?.headers ?? [])].map((h) => h.key).concat([...frag.keys, ...(own?.keys ?? [])].map((k) => k.key)));
  const near = (key) => [...mine].some((m) => m === key || m.startsWith(key + NUL) || key.startsWith(m + NUL));
  const problems = [];
  const count = (items) => items.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map());
  const tables = count(now.headers.filter((h) => !h.array).map((h) => h.key));
  const arrays = new Set(now.headers.filter((h) => h.array).map((h) => h.key));
  for (const [key, c] of tables) if (c > 1 && near(key)) problems.push(`table [${show(key)}] would be defined more than once (duplicate)`);
  for (const key of tables.keys()) if (arrays.has(key) && near(key)) problems.push(`[${show(key)}] would be both a table and an array of tables`);
  const keyCount = count(now.keys.filter((k) => !k.viaArray).map((k) => k.key));
  for (const [key, c] of keyCount) if (c > 1 && near(key)) problems.push(`key ${show(key)} would be defined more than once (duplicate)`);
  const assigned = new Set(now.keys.map((k) => k.key));
  for (const key of tables.keys()) {
    if (!near(key)) continue;
    const parts = key.split(NUL);
    for (let k = 1; k <= parts.length; k++) {
      const prefix = parts.slice(0, k).join(NUL);
      if (assigned.has(prefix)) problems.push(`${show(prefix)} is already set as a value here, so [${show(key)}] cannot extend it`);
    }
    if (now.implicit.has(key)) problems.push(`table [${show(key)}] is already made by dotted keys, so a [${show(key)}] header would repeat it (duplicate)`);
  }
  return [...new Set(problems)];
}

/** Section names in an INI file (a header sits at the start of a line; comments and indented text are not). */
const iniSections = (text) => [...text.matchAll(/^\[([^\]\r\n]+)\][ \t\r]*$/gm)].map((m) => m[1].trim());
const sectionHit = (name, pattern) => (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern);

/** The conflicting config files and sections of a repo: strings for the blocked detail. */
function shadowing(e, targetRoot) {
  const out = e.conflictFiles.filter((f) => existsSync(join(targetRoot, f))).map((f) => `has ${f}, which would shadow it`);
  for (const [file, patterns] of Object.entries(e.conflictSections)) {
    const abs = join(targetRoot, file);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) {
      if (st.isSymbolicLink()) out.push(`has ${file}, a symlink that was not read (it may shadow the block)`);
      continue;
    }
    const hit = iniSections(readFileSync(abs, "utf8")).filter((name) => patterns.some((p) => sectionHit(name, p)));
    if (hit.length) out.push(`has ${file} with [${[...new Set(hit)].join("], [")}], which would shadow it`);
  }
  return out;
}

// Tables that were once in a standard block and are now repo-owned. They carry a gate, so a repository synced
// before the move never ends up without one.
const MOVED_TO_REPO = ["tool.coverage.report"];

/** How often a text sets each full key path (an array of tables repeats them). */
const keyCounts = (text) => scanToml(text).keys.reduce((m, { key }) => m.set(key, (m.get(key) ?? 0) + 1), new Map());

/** The keys of a file that are the repository's own: all but those the block holds, when it has one. */
function repoKeys(text, block) {
  const counts = keyCounts(text);
  if (block) for (const [key, c] of keyCounts(text.slice(block.from, block.to))) counts.set(key, counts.get(key) - c);
  return counts;
}

/** Whether each of the repository's keys (`keep`) still has its full path in `after`, outside the block. */
function keepsKeys(after, marker, keep) {
  const now = repoKeys(after, findBlock(after, marker));
  return [...keep].every(([key, c]) => (now.get(key) ?? 0) >= c);
}

/**
 * Where `tables` can go in `after`: at the end of the repo-owned region, or right after the block when there is
 * no region. A table header takes every key that follows it, so when that would move one of the repository's
 * keys (`keep`) into another table, the first later line where it moves none is used. null when there is none.
 */
function placeTables(after, tables, { marker, at, eol, keep, added }) {
  const region = repoRegion(after, marker, scanToml(after));
  const inRegion = region && !region.broken ? after.lastIndexOf(`# end ${marker} repo-owned`, region.to) : null;
  const from = inRegion ?? at;
  const between = (pos, gap) => `${after.slice(0, pos)}${gap}${tables}${after.slice(pos)}`;
  function* places() {
    yield between(from, inRegion === null ? eol + eol : eol);
    for (let pos = after.indexOf("\n", from) + 1; pos > 0; pos = after.indexOf("\n", pos) + 1) yield between(pos, eol);
    yield between(after.length, eol + eol);
  }
  const keepsAll = (text) => {
    const scan = scanToml(text);
    const headers = new Set(scan.headers.map((h) => h.key));
    if (scan.uncertain || !added.every((name) => headers.has(name.replaceAll(".", NUL)))) return false;
    return keepsKeys(text, marker, keep);
  };
  for (const text of places()) if (keepsAll(text)) return text;
  return null;
}

/**
 * `after` with each moved table it lacks added from the seed (see placeTables). `added` names what was added,
 * and `text` is null when it cannot be added without moving the repository's keys. This is the one time the
 * sync writes into a region that exists.
 */
function restoreMoved(after, { seed, ...where }) {
  const present = scanToml(after).paths;
  const parts = lf(seed).split(/^(?=\[)/m);
  const added = MOVED_TO_REPO.filter((name) => !present.has(name) && parts.some((p) => p.startsWith(`[${name}]`)));
  if (added.length === 0) return { text: after, added };
  const tables = added.map((name) => `${parts.find((p) => p.startsWith(`[${name}]`)).trimEnd()}\n`.replace(/\n/g, where.eol)).join(where.eol);
  return { text: placeTables(after, tables, { ...where, added }), added };
}

const wouldMove = (added) => `not written: ${added.length ? `[${added.join("], [")}] cannot be added` : "the block cannot be updated"} without moving settings of yours into another table; put a table header above them, then run the sync again`;

const restoredNote = (added) => (added.length ? `; [${added.join("], [")}], now the repository's own, is added to the repo-owned tables` : "");

/**
 * The state of an append-if-absent file: ok, append-pending, append-outdated or blocked (with the reason),
 * plus the bytes to write for the two pending states. Nothing is written here. The file is handled one byte
 * per character (latin1), so what is outside the markers is carried through byte for byte.
 */
function appendState(e, content, cur, targetRoot) {
  if (cur === null && !e.create) return { state: "blocked", detail: `${e.path} does not exist; create it first, then run the sync again` };
  const text = cur === null ? "" : cur.toString("latin1");
  const body = content.toString("latin1");
  const seed = e.seed ? e.seed.content.toString("latin1") : null;
  const scan = scanToml(text);
  const found = findBlock(text, e.marker, scan);
  const blocked = (detail) => ({ state: "blocked", detail });
  const version = blockVersion(body);
  const guard = (after) => {
    const problems = repeatProblems(after, body, seed);
    return problems.length ? blocked(`not written: ${problems.slice(0, 3).join("; ")}; merge the standard's block by hand (it is never edited over)`) : null;
  };
  if (found.kind === "bad") return blocked(found.detail);
  if (found.kind === "block") {
    if (scan.uncertain) return blocked("the file could not be read as TOML, so the block cannot be checked safely; fix the file by hand");
    if (!found.intact) return blocked(`the block was edited or emptied after it was written (its text no longer matches the version v${found.version} in its marker), and the sync never rewrites an edit; ${HOW_TO_RESTORE}`);
    if (found.version === version) return { state: "ok" };
    const block = blockText(e.marker, body, found.eol);
    const replaced = text.slice(0, found.from) + block + text.slice(found.to);
    const keep = repoKeys(text, found);
    const { text: after, added } = seed === null ? { text: replaced, added: [] } : restoreMoved(replaced, { seed, marker: e.marker, at: found.from + block.length, eol: found.eol, keep });
    if (after === null) return blocked(wouldMove(added));
    const detail = `block v${found.version} is replaced by v${version}${added.length ? restoredNote(added) : "; nothing outside the markers changes"}`;
    const moved = keepsKeys(after, e.marker, keep) ? null : blocked(wouldMove(added));
    return guard(after) ?? moved ?? { state: "append-outdated", detail, data: Buffer.from(after, "latin1") };
  }
  if (scan.uncertain) return blocked("the file could not be read as TOML (a line the scanner does not understand), so nothing is appended; fix the file or merge the block by hand");
  const region = seed === null ? null : repoRegion(text, e.marker, scan);
  if (region?.broken) return blocked(`the repo-owned region's start marker has no end marker after it, so the region cannot be told apart from the rest of the file; put back the line "# end ${e.marker} repo-owned" after your settings`);
  // The repo-owned region is the repo's: what it defines is not a conflict with the block it sits beside.
  const rest = region ? scanToml(text.slice(0, region.from) + text.slice(region.to)) : scan;
  const tables = e.conflictTables.filter((t) => [...rest.paths].some((p) => p === t || p.startsWith(`${t}.`)));
  const files = shadowing(e, targetRoot);
  const stranded = basename(e.path) === "Cargo.toml" && hasWorkspace(scanToml(body)) ? cratesLeftOut(rest, targetRoot) : [];
  if (stranded.length) {
    return blocked(`[workspace.lints] would make this package a workspace root, and cargo then refuses the crates below it that are not its members (${stranded.slice(0, 3).join(", ")}${stranded.length > 3 ? ", ..." : ""}); add a [workspace] table that lists them as members or excludes them, then run the sync again`);
  }
  if (tables.length || files.length) {
    const why = [tables.length ? `already defines ${tables.join(", ")}` : null, ...files].filter(Boolean);
    return blocked(`${why.join(" and ")}; merge the standard's block by hand (it is never edited over)`);
  }
  // A deleted block comes back right before the region (the order the first append wrote); with no region the block and the region are appended.
  if (!region) {
    const data = appendBlock(e, body, seed, cur);
    return guard(data.toString("latin1")) ?? { state: "append-pending", data };
  }
  const eol = eolOf(text);
  const block = blockText(e.marker, body, eol);
  const { text: after, added } = restoreMoved(text.slice(0, region.from) + block + eol + eol + text.slice(region.from), { seed, marker: e.marker, at: region.from + block.length, eol, keep: repoKeys(text, null) });
  if (after === null) return blocked(wouldMove(added));
  const detail = added.length ? `the block is appended${restoredNote(added)}` : undefined;
  return guard(after) ?? { state: "append-pending", detail, data: Buffer.from(after, "latin1") };
}

/** The file's bytes plus the block (and the repo-owned region when it is not there yet): existing bytes are never touched. */
function appendBlock(e, body, seed, cur) {
  const existing = cur ?? Buffer.alloc(0);
  const eol = eolOf(existing.toString("latin1"));
  const gap = existing.length === 0 ? "" : existing.at(-1) === 0x0a ? eol : eol + eol;
  const own = seed === null ? "" : `${eol}${`# ${e.marker} repo-owned\n${norm(seed)}# end ${e.marker} repo-owned`.replace(/\n/g, eol)}${eol}`;
  return Buffer.concat([existing, Buffer.from(`${gap}${blockText(e.marker, body, eol)}${eol}${own}`, "latin1")]);
}

// ---- what a repo's own members must still do after a block is in ------------------------------------------------------
const lstatOrNull = (p) => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};

/** Directory names a workspace member pattern names under the root: a plain path, or one with whole-segment `*`. */
function expandMembers(root, pattern) {
  if (!safeRel(pattern)) return null;
  let dirs = [""];
  for (const seg of pattern.split("/")) {
    if (seg === "*") {
      dirs = dirs.flatMap((d) => {
        if (d && throughSymlink(root, d)) return [];
        const st = lstatOrNull(join(root, d));
        if (!st?.isDirectory()) return [];
        return readdirSync(join(root, d), { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => (d ? `${d}/${x.name}` : x.name)).sort();
      });
    } else if (/[*?[\]{}]/.test(seg)) return null;
    else dirs = dirs.map((d) => (d ? `${d}/${seg}` : seg));
  }
  return dirs;
}

/** Whether any part of `rel` below the root is a symlink. It stops at the first, so no lstat goes through a link. */
const throughSymlink = (root, rel) => rel.split("/").some((_, i, parts) => lstatOrNull(join(root, ...parts.slice(0, i + 1)))?.isSymbolicLink() === true);

const DEPENDENCY_KEY = /^(?:target\u0000[^\u0000]+\u0000)?(?:dev-|build-)?dependencies\u0000([^\u0000]+)\u0000(path|workspace)$/;

/**
 * The directories below the root that a member's path dependencies name, its own and the workspace ones it
 * takes up. Cargo makes each of them a member without its being listed.
 */
function pathDependencies(dir, scan, rootScan) {
  return scan.keys.flatMap(({ key }) => {
    const m = DEPENDENCY_KEY.exec(key);
    if (!m) return [];
    const value = scan.values.get(key);
    let from = dir;
    let path = value;
    if (m[2] === "workspace") {
      if (value?.kind !== "bare" || value.raw !== "true") return [];
      from = ".";
      path = rootScan.values.get(["workspace", "dependencies", m[1], "path"].join(NUL));
    }
    if (path?.kind !== "string" || posix.isAbsolute(path.text)) return [];
    const to = posix.join(from, path.text).replace(/\/$/, "");
    return to === ".." || to.startsWith("../") ? [] : [to];
  });
}

const hasWorkspace = (scan) => [...scan.paths].some((p) => p === "workspace" || p.startsWith("workspace."));

/** Crates below a manifest that is not a workspace yet, which would stop building if it became one. */
function cratesLeftOut(scan, targetRoot) {
  if (hasWorkspace(scan)) return [];
  // A nested workspace is the root of everything below it, so cargo never looks further up from there.
  const ownRoot = (dir) => {
    const file = join(targetRoot, dir, "Cargo.toml");
    return lstatOrNull(file)?.isFile() === true && hasWorkspace(scanToml(readFileSync(file, "latin1")));
  };
  return filesBelow(targetRoot, ["Cargo.toml"], (dir) => !ownRoot(dir));
}

const optedIn = (file) => {
  const scan = scanToml(readFileSync(file, "utf8"));
  const v = scan.values.get(["lints", "workspace"].join(NUL));
  return !scan.uncertain && v?.kind === "bare" && v.raw === "true";
};

/**
 * Warnings about members that have not opted in to the workspace lints a block defines: the lints apply to a
 * crate only when its own manifest says `[lints] workspace = true`. Read-only; the result never changes an exit code.
 */
function optInFindings(targetRoot, e) {
  if (e.optIn !== "cargo-lints") return [];
  const rootFile = join(targetRoot, e.path);
  const st = lstatOrNull(rootFile);
  if (!st?.isFile()) return [];
  const text = readFileSync(rootFile, "utf8");
  const scan = scanToml(text);
  if (scan.uncertain || findBlock(text, e.marker, scan).kind !== "block") return [];
  const list = (key) => scan.values.get(["workspace", key].join(NUL))?.items?.filter((x) => typeof x === "string") ?? [];
  const hasPackage = scan.paths.has("package");
  const unchecked = [];
  const expand = (patterns) => patterns.flatMap((p) => {
    const dirs = expandMembers(targetRoot, p);
    if (dirs === null) unchecked.push(p);
    return dirs ?? [];
  });
  const excluded = new Set(expand(list("exclude")));
  const members = new Set([...(hasPackage ? ["."] : []), ...expand(list("members"))].filter((m) => !excluded.has(m)));
  // A member's manifest, or null when there is none or it could only be reached through a symlink.
  const manifestOf = (m) => {
    const rel = m === "." ? "Cargo.toml" : `${m}/Cargo.toml`;
    if (m !== "." && throughSymlink(targetRoot, rel)) return null;
    const file = join(targetRoot, rel);
    return lstatOrNull(file)?.isFile() === true ? file : null;
  };
  // A set visits what is added while it is walked, so a dependency's own path dependencies are followed too.
  for (const m of members) {
    const file = manifestOf(m);
    if (!file) continue;
    for (const d of pathDependencies(m, scanToml(readFileSync(file, "utf8")), scan)) {
      if (![...excluded].some((x) => d === x || d.startsWith(`${x}/`))) members.add(d);
    }
  }
  const missing = [...members].sort().filter((m) => {
    const file = manifestOf(m);
    return file !== null && !optedIn(file);
  });
  const findings = [];
  if (missing.length) {
    findings.push({
      path: e.path, code: "lints-not-opted-in", severity: "warning", members: missing,
      message: `${missing.length} member${missing.length === 1 ? "" : "s"} did not opt in to the workspace lints: add [lints] workspace = true to ${missing.join(", ")}`,
    });
  }
  if (unchecked.length) {
    findings.push({
      path: e.path, code: "lints-opt-in-unchecked", severity: "warning", patterns: unchecked,
      message: `member patterns this tool cannot expand were not checked: ${unchecked.join(", ")}`,
    });
  }
  return findings;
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
  // Before anything is opened: a link would have the run read a file outside the checkout.
  assertNoSymlinks(targetRoot, LOCK_PATH);
  if (!existsSync(p)) return { exists: false, text: null, files: {}, leftBehind: {}, merged: {}, profiles: {} };
  const text = readFileSync(p, "utf8");
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`${LOCK_PATH} is not valid JSON; fix or delete it by hand`);
  }
  if (!isObj(doc) || doc.lock_version !== 1 || !isObj(doc.files)) throw new UsageError(`${LOCK_PATH}: unsupported format`);
  if ([doc.left_behind, doc.merged].some((m) => m !== undefined && !isObj(m))) throw new UsageError(`${LOCK_PATH}: unsupported format`);
  for (const [path, hash] of [doc.files, doc.left_behind ?? {}, doc.merged ?? {}].flatMap((m) => Object.entries(m))) {
    if (path === LOCK_PATH) throw new UsageError(`${LOCK_PATH}: lists itself`);
    assertAllowedPath(path);
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new UsageError(`${LOCK_PATH}: bad hash for ${path}`);
  }
  if (doc.profiles !== undefined && !(isObj(doc.profiles) && Object.values(doc.profiles).every((v) => typeof v === "string"))) {
    throw new UsageError(`${LOCK_PATH}: profiles must map a language to a profile name`);
  }
  return { exists: true, text, files: doc.files, leftBehind: doc.left_behind ?? {}, merged: doc.merged ?? {}, profiles: doc.profiles ?? {} };
}

// An existing settings file is only ever replaced when it is byte for byte what the lock says the sync wrote (an
// earlier standard's hooks included), or already is the approved hooks-only content (same JSON, whatever the
// formatting). Anything else, including a hooks-only file with different hooks, belongs to the repository and is
// reported as blocked, never overwritten.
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

/**
 * A bundle is written whole or not at all. When one of its files is blocked, or kept as it is, the files the
 * repository would get only through the bundle are held back; a file its languages get anyway is written as
 * usual. Such a file is also never written over a local edit: a hook config may hold the repository's hooks.
 */
function holdBundles(files, order, keepLocal) {
  const edited = (f) => f.state === "locally-edited" || f.state === "diverged";
  const bundleOnly = (f) => f.entry.languages !== "all" && !f.entry.languages.some((l) => order.includes(l));
  const members = files.filter((f) => f.entry?.bundle);
  for (const f of members) {
    if (!edited(f) || !bundleOnly(f)) continue;
    Object.assign(f, { state: "blocked", held: true, detail: "edited here since the sync wrote it, so it is never replaced; to accept the standard, delete it and run the sync again" });
  }
  for (const bundle of new Set(members.map((f) => f.entry.bundle))) {
    const own = members.filter((f) => f.entry.bundle === bundle);
    const stuck = own.filter((f) => f.state === "blocked" || (keepLocal && edited(f))).map((f) => f.path);
    if (stuck.length === 0) continue;
    for (const f of own) {
      if (!bundleOnly(f) || !["missing", "outdated", "merge-pending", "merge-outdated"].includes(f.state)) continue;
      Object.assign(f, { state: "blocked", held: true, detail: `not written: the ${bundle} files go in together or not at all, and ${stuck.slice(0, 3).join(", ")} stays as it is here` });
    }
  }
}

/** The first directory `rel` needs that is something else here: nothing could be written below it. */
const inTheWay = (root, rel) => rel.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))
  .find((dir) => lstatOrNull(join(root, dir))?.isDirectory() === false);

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
  // Naming the languages (--lang) is a decision, so nothing is guessed about the rest of the repository then.
  const below = langs ? {} : languagesBelow(targetRoot, manifest, order);
  for (const l of order) if (!(l in manifest.detect)) throw new UsageError(`unknown language ${JSON.stringify(l)}`);
  const lock = parseLock(targetRoot);
  // The lock is written last, so a run that could not write it must not start.
  const noLock = inTheWay(targetRoot, LOCK_PATH);
  if (noLock !== undefined) throw new UsageError(`${noLock} is not a directory, so ${LOCK_PATH} cannot be written`);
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
    if ((rank(e) === Infinity && !e.bundle) || chosen.has(e.path)) continue;
    const v = variantOf(e);
    if (v) chosen.set(e.path, { entry: e, v });
  }

  const files = [];
  for (const { entry: e, v } of chosen.values()) {
    assertNoSymlinks(targetRoot, e.path);
    // Found now, not by a write that fails halfway through a bundle.
    const file = inTheWay(targetRoot, e.path);
    if (file !== undefined) {
      files.push({ path: e.path, mode: e.mode, state: "blocked", detail: `not written: ${file} is not a directory here`, source: v.source, hash: v.hash, seen: null, entry: e });
      continue;
    }
    const abs = join(targetRoot, e.path);
    const cur = existsSync(abs) ? readFileSync(abs) : null;
    const C = cur ? sha256(cur) : null;
    // A file left behind by a profile change is ours again only while it is byte for byte what was shipped.
    const L = lock.files[e.path] ?? (C !== null && lock.leftBehind[e.path] === C ? C : null);
    let state;
    let detail;
    let data;
    // A config that is not byte for byte what the sync wrote is the repository's, to be added to.
    const theirs = e.merge && C !== null && C !== v.hash && L !== C;
    if (theirs) ({ state, detail, data } = mergeConfig(cur, v.content, lock.merged[e.path]));
    else if (e.mode === "append-if-absent") ({ state, detail, data } = appendState(e, v.content, cur, targetRoot));
    else if (C === null) {
      const own = equivalentsOf(e, targetRoot);
      if (e.mode === "seed") state = own.length ? "seed-equivalent" : "seed-missing";
      else state = own.length ? "blocked" : "missing";
      if (own.length) detail = `the repository already has ${own.join(", ")} for the same tool, and a second config would shadow it or be ignored; ${e.mode === "seed" ? "extend the shared file from it by hand" : "remove it, then run the sync again"}`;
    } else if (e.mode === "seed") state = "seed-present";
    else if (C === v.hash) state = "ok";
    else if (e.path === SETTINGS_PATH && L !== C && settingsBlocked(cur, v.content)) state = "blocked";
    else if (L === null && e.path !== SETTINGS_PATH) {
      state = "blocked";
      detail = "the repository's own file: it differs from the standard and the lock does not track it, so it is never replaced; to accept the standard, move what you need elsewhere, delete the file and run the sync again";
    } else if (L === C) state = "outdated";
    else if (L === v.hash) state = "locally-edited";
    else state = "diverged";
    files.push({ path: e.path, mode: e.mode, state, detail, source: v.source, hash: v.hash, seen: C, entry: e, content: v.content, data, theirs });
  }
  holdBundles(files, order, keepLocal);
  // The hooks run the check script, so they are not installed while that script is, and stays, another one.
  const script = files.find((f) => f.path === CHECK_PATH);
  const hooks = files.find((f) => f.path === SETTINGS_PATH);
  if (script && hooks && hooks.state !== "blocked" && (script.state === "blocked" || (keepLocal && (script.state === "locally-edited" || script.state === "diverged")))) {
    hooks.detail = hooks.state === "missing"
      ? `not installed: its hooks run ${CHECK_PATH}, which is ${script.state} here and stays as it is, so they would run another script; settle that file first`
      : `its hooks are already in place and run ${CHECK_PATH}, which is ${script.state} here, so they run another script than the standard's; the sync never removes them: check that script, or remove this file by hand`;
    hooks.state = "blocked";
    hooks.held = true;
  }
  // A managed file that only other profiles of the language get: if this repo has one (it was shipped, or the lock
  // says it was), it is reported as orphaned and left where it is. The sync never deletes.
  const orphaned = new Set();
  for (const e of entries) {
    if (rank(e) === Infinity || !e.profiles || e.mode !== "managed" || chosen.has(e.path) || orphaned.has(e.path)) continue;
    assertNoSymlinks(targetRoot, e.path);
    const abs = join(targetRoot, e.path);
    if (!existsSync(abs)) continue;
    const now = sha256(readFileSync(abs));
    const ours = lock.files[e.path] !== undefined || lock.leftBehind[e.path] === now || [...e.variants.values()].some((v) => v.hash === now);
    if (!ours) continue;
    orphaned.add(e.path);
    files.push({
      path: e.path, mode: "managed", state: "orphaned", source: null, hash: null, entry: null,
      detail: `managed only for the ${e.profiles.join(", ")} profile${e.profiles.length > 1 ? "s" : ""}, and this repository is ${profiles[e.languages[0]]}; kept as it is (never deleted), remove it by hand if it is not wanted`,
    });
  }
  for (const path of Object.keys(lock.files)) {
    if (!chosen.has(path) && !orphaned.has(path)) {
      assertNoSymlinks(targetRoot, path);
      files.push({ path, mode: "managed", state: "orphan", source: null, hash: null, entry: null });
    }
  }

  const skipped = (f) => f.state === "blocked" || (keepLocal && (f.state === "locally-edited" || f.state === "diverged"));
  const lockFiles = {};
  // Files left over from another profile are no longer tracked, but what was shipped there is remembered, so that
  // going back to the profile still knows an untouched copy after the standard has moved on.
  const leftBehind = {};
  // For a merge file: the entry that is in it, so that a later standard can tell its own, unedited, from an edit.
  const merged = {};
  for (const f of files) {
    if (f.entry?.merge) {
      const entry = f.state === "blocked" ? lock.merged[f.path] : entryHash(entryOf(JSON.parse(f.content.toString("utf8"))).value);
      if (entry) merged[f.path] = entry;
    }
    const shipped = lock.files[f.path] ?? lock.leftBehind[f.path];
    if (f.state === "orphaned" && shipped) leftBehind[f.path] = shipped;
    if (f.mode !== "managed" || f.state === "orphan" || f.state === "orphaned") continue;
    // Hooks held back for their script were ours before and stay tracked; any other blocked file is not.
    if (f.state === "blocked" && !f.held) continue;
    // Never tracked whole: the next standard would then write over what the repository has there.
    if (f.theirs) continue;
    if (skipped(f)) {
      if (lock.files[f.path]) lockFiles[f.path] = lock.files[f.path];
      continue;
    }
    lockFiles[f.path] = f.hash;
  }
  const byPath = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
  const lockText =
    JSON.stringify({
      lock_version: 1, standards_version: manifest.standards_version, languages: order,
      ...(Object.keys(profiles).length ? { profiles } : {}), files: byPath(lockFiles),
      ...(Object.keys(leftBehind).length ? { left_behind: byPath(leftBehind) } : {}),
      ...(Object.keys(merged).length ? { merged: byPath(merged) } : {}),
    }, null, 2) + "\n";
  assertNoSymlinks(targetRoot, LOCK_PATH);
  files.push({
    path: LOCK_PATH, mode: "lock", source: null, hash: sha256(lockText),
    state: !lock.exists ? "missing" : lock.text === lockText ? "ok" : "outdated", lockText, entry: null,
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const drifted = files.filter((f) => !["ok", "seed-present", "seed-equivalent", "orphaned"].includes(f.state)).map((f) => f.path);
  // Languages below the root with none at it: nothing about them was compared, so the repository is not clean.
  const unchecked = order.length === 0 && Object.keys(below).length > 0;
  return { targetRoot, standardsVersion: manifest.standards_version, languages: order, below, unchecked, profiles, files, drifted, drift: drifted.length > 0, skipped, lock };
}

// A new file is 0644. A file that exists keeps the permission bits it has (the exec bit of a script, a
// stricter mode), because the sync replaces content, not ownership of how the repo set the file up.
// With `create` the file was absent when it was last read, so it is put there by a hard link, which fails
// rather than replace whatever has appeared since. Returns false for that, with nothing changed.
function atomicWrite(abs, data, create) {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}`;
  const st = lstatSync(abs, { throwIfNoEntry: false });
  const mode = st?.isFile() ? st.mode & 0o777 : 0o644;
  try {
    writeFileSync(tmp, data, { mode, flag: "wx" });
    chmodSync(tmp, mode);
    if (!create) renameSync(tmp, abs);
    else {
      linkSync(tmp, abs);
      unlinkSync(tmp);
    }
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    if (create && e.code === "EEXIST" && e.syscall === "link") return false;
    throw e;
  }
  return true;
}

const bytesNow = (root, rel) => {
  assertNoSymlinks(root, rel);
  const abs = join(root, rel);
  return existsSync(abs) ? readFileSync(abs) : null;
};
const hashNow = (root, rel) => {
  const cur = bytesNow(root, rel);
  return cur ? sha256(cur) : null;
};

/** The planned lock, with each file this run refused back to what the lock said before (or left out). */
function lockAfter(p, planned) {
  const doc = JSON.parse(planned);
  for (const path of p.refused) {
    if (doc.merged && path in doc.merged) {
      if (p.lock.merged[path]) doc.merged[path] = p.lock.merged[path];
      else delete doc.merged[path];
    }
    if (!(path in doc.files)) continue;
    if (p.lock.files[path]) doc.files[path] = p.lock.files[path];
    else delete doc.files[path];
    if (p.lock.leftBehind[path]) doc.left_behind = { ...doc.left_behind, [path]: p.lock.leftBehind[path] };
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Writes the plan. What a write was decided on is read again first: a file that changed since is left as it is
 * and listed in `p.refused`. The hooks go after the script they run, and the lock goes last: until it is
 * written, it describes the last run that finished.
 */
export function apply(p) {
  const changed = [];
  p.refused = [];
  const refuse = (f) => {
    p.refused.push(f.path);
    f.detail = "not written: it, or what it depends on, changed after it was read; run the sync again";
  };
  const order = (f) => (f.path === LOCK_PATH ? 2 : f.path === SETTINGS_PATH ? 1 : 0);
  const script = p.files.find((f) => f.path === CHECK_PATH);
  for (const f of [...p.files].sort((a, b) => order(a) - order(b))) {
    let data = null;
    let absent = false;
    if (f.path === LOCK_PATH) {
      const text = bytesNow(p.targetRoot, f.path)?.toString("utf8") ?? null;
      const next = lockAfter(p, f.lockText);
      // Another run has written the lock since: this run's older view must not replace it.
      if (text !== p.lock.text && text !== next) refuse(f);
      else if (text !== next) data = next;
      absent = text === null;
    } else if (f.mode === "seed") {
      // A seed is written once: whatever has appeared there, or does the same job, is the repository's.
      if (f.state === "seed-missing" && hashNow(p.targetRoot, f.path) === null && !equivalentsOf(f.entry, p.targetRoot).length) data = f.content;
      absent = true;
    } else if (f.mode === "append-if-absent") {
      // Decided again on the bytes now on disk: only an untouched, unblocked file is appended to.
      if (f.state === "append-pending" || f.state === "append-outdated") {
        const cur = bytesNow(p.targetRoot, f.path);
        absent = cur === null;
        const now = appendState(f.entry, f.content, cur, p.targetRoot);
        if (now.state === f.state) data = now.data;
        else if (now.state !== "ok") refuse(f);
      }
    } else if (f.theirs) {
      // Merged again from the bytes now on disk, so what appeared since is kept too.
      if (f.state === "merge-pending" || f.state === "merge-outdated") {
        const cur = bytesNow(p.targetRoot, f.path);
        const now = cur === null ? null : mergeConfig(cur, f.content, p.lock.merged[f.path]);
        if (now?.state === f.state) data = now.data;
        else if (now?.state !== "ok") refuse(f);
      }
    } else if (f.state === "ok" && p.lock.files[f.path] === undefined) {
      // The first adoption of a matching file: recorded only while it still is that file.
      if (hashNow(p.targetRoot, f.path) !== f.hash) refuse(f);
    } else if (["missing", "outdated", "locally-edited", "diverged"].includes(f.state) && !p.skipped(f)) {
      const cur = hashNow(p.targetRoot, f.path);
      absent = cur === null;
      if (cur === f.hash) continue;
      const shadowed = cur === null && equivalentsOf(f.entry, p.targetRoot).length > 0;
      const otherScript = f.path === SETTINGS_PATH && script && hashNow(p.targetRoot, CHECK_PATH) !== script.hash;
      if (cur !== f.seen || shadowed || otherScript) refuse(f);
      else data = f.content;
    }
    if (data === null) continue;
    assertAllowedPath(f.path);
    assertNoSymlinks(p.targetRoot, f.path);
    if (atomicWrite(join(p.targetRoot, f.path), data, absent)) changed.push(f.path);
    else refuse(f);
  }
  return changed;
}

const OPT_IN_NOTE = "the workspace lints apply only to members that opt in: add [lints] workspace = true to each member's Cargo.toml";

/** The files left for a person: the blocked ones and, after a write (`changed` is what it wrote), the refused ones. */
export function blockedOf(p, changed = null) {
  return p.files.filter((f) => f.state === "blocked" || (changed !== null && p.refused?.includes(f.path))).map((f) => f.path);
}

/** Warnings about what a repo must still do after a block is in (never drift, never an exit code). Read-only. */
export function findingsOf(p) {
  const found = p.files.filter((f) => f.entry?.optIn).flatMap((f) => optInFindings(p.targetRoot, f.entry));
  if (Object.keys(p.below).length === 0) return found;
  const list = Object.entries(p.below).map(([lang, files]) => `${lang} (${files.slice(0, 3).join(", ")}${files.length > 3 ? ", ..." : ""})`).join("; ");
  return [...found, {
    path: ".", code: "languages-in-subdirectories", severity: "warning", languages: p.below,
    message: `found only below the root, where the sync neither checks nor writes: ${list}; name the root's languages with --lang if that is intended`,
  }];
}

/** One note per block this run appended for the first time, for entries whose block needs a step from the repo. */
export function notesOf(p, changed) {
  return p.files.filter((f) => f.state === "append-pending" && f.entry?.optIn === "cargo-lints" && changed.includes(f.path))
    .map((f) => ({ path: f.path, code: "members-must-opt-in", message: OPT_IN_NOTE }));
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
  const findings = findingsOf(p);
  const blocked = blockedOf(p, o.mode === "write" ? changed : null);
  const notes = notesOf(p, changed);
  const report = {
    mode: o.mode,
    standards_version: p.standardsVersion,
    languages: p.languages,
    profiles: p.profiles,
    drift: p.drift,
    clean: !p.drift && !p.unchecked,
    drifted: p.drifted,
    blocked,
    changed,
    notes,
    findings,
    files: p.files.map(({ path, mode, state, source, detail }) => ({ path, mode, state, source, ...(detail ? { detail } : {}) })),
  };
  // JSON.stringify leaves DEL, C1 and the separators as they are; inside a string their escapes mean the same.
  if (o.json) out.write(JSON.stringify(report, null, 2).split("\n").map(printable).join("\n") + "\n");
  else {
    const line = (text) => out.write(`${printable(text)}\n`);
    const w = Math.max(...report.files.map((f) => f.path.length));
    const profs = Object.entries(p.profiles).map(([l, n]) => `${l}=${n}`).join(", ");
    line(`standards ${p.standardsVersion}  languages: ${p.languages.join(", ") || "none"}${profs ? `  profiles: ${profs}` : ""}  mode: ${o.mode}`);
    for (const f of report.files) line(`  ${f.path.padEnd(w)}  ${f.state}${changed.includes(f.path) ? "  (written)" : ""}${f.detail ? `  (${f.detail})` : ""}`);
    for (const n of notes) line(`note: ${n.code} ${n.path}: ${n.message}`);
    for (const f of findings) line(`warning: ${f.code} ${f.path}: ${f.message}`);
    line(p.drift ? "drift: yes" : p.unchecked ? "drift: unknown, no language at the root was checked" : "drift: none");
  }
  if (o.mode === "check" && p.drift) return 1;
  return (o.mode === "write" && blocked.length > 0) || (o.mode !== "dry-run" && p.unchecked) ? 3 : 0;
}

/** Whether this file is what node was started with, through a link or not (the module's own URL is already resolved). */
const isEntryPoint = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (process.argv[1] && isEntryPoint()) {
  // Exit 1 means drift and nothing else: a failure must never be read as a finished check.
  const failed = (message) => {
    process.exitCode = 2;
    process.stderr.write(`sync: ${message}\n`);
  };
  process.stderr.on("error", () => process.exit(2));
  process.stdout.on("error", (e) => {
    failed(`the report could not be written (${e.code ?? e.message})`);
    process.exit(2);
  });
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    const frames = e instanceof UsageError || typeof e.stack !== "string" ? "" : e.stack.split("\n").filter((l) => /^\s+at /.test(l)).map((l) => `\n${printable(l)}`).join("");
    failed(`${printable(e.message ?? e)}${frames}`);
  }
}
