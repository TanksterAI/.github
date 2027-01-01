#!/usr/bin/env node
// The one command: `node check.mjs`.
//
// Detects the languages in the repository from their manifests, reads
// .github/quality.json, runs each language's uniform command set, prints a
// pass/fail summary and exits with a code a hook or a CI step can act on.
// Local hooks and the `quality` composite action run this same file, so "it
// passes here" means "it passes in CI".
//
// Zero dependencies (node: modules only), no network, no secrets: commands
// get an allow-listed environment and the environment is never printed.
//
// Exit codes: 0 pass (or advisory), 1 a check failed, the quality.json ratchet
// was broken or (with --enforce) no step ran, 2 bad usage, an invalid
// quality.json, or (with --enforce) a base that could not be compared with.
//
// Environment contract for the repository's own scripts (the commands this file
// runs for TypeScript and Rust are the repository's scripts, so they are fully
// trusted code). Set only when the matching value exists:
//   QUALITY_COVERAGE_LINES      the coverage floor; the coverage script must exit non-zero below it
//   QUALITY_MUTATION_SCORE_MIN  the mutation floor; the mutation script must exit non-zero below it
//   QUALITY_BASE_REF            the base ref of a mutation run
//   QUALITY_CHANGED_FILES_FILE  a file listing the changed paths, one per line (mutation run)
// This file enforces a floor itself only where it says so in its output; every
// other floor is reported as "floor set but not enforced for <lang>".
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const STEPS = [
  "format",
  "lint",
  "typecheck",
  "vet",
  "imports",
  "deadcode",
  "ast",
  "unsafe-allowlist",
  "arch",
  "knip",
  "ratchet",
  "test",
  "coverage",
  "deps",
  "mutation",
];
export const QUALITY_KEYS = [
  "$schema",
  "version",
  "floors",
  "advisory",
  "skip",
  "strict_missing",
  "lint_scope",
  "lint_profile",
  "trunk",
  "edit_hook",
];
export const FLOOR_KEYS = ["coverage_lines", "mutation_score_min"];
// fast = staged format and lint (pre-commit); full = the TypeScript `check` script's list plus the language-specific static
// checks (pre-push); all = the `check:full` list: knip and coverage on top, with the suite run once (coverage runs it).
// `lint:typed` is not a quality.json step: it follows `lint` (skip, advisory) and also runs alone (--only lint:typed).
const STATIC = ["vet", "imports", "deadcode", "ast", "unsafe-allowlist", "arch"];
const MODES = {
  fast: ["format", "lint", "lint:typed"],
  full: ["format", "lint", "lint:typed", "typecheck", ...STATIC, "ratchet", "test"],
  all: [
    "format",
    "lint",
    "lint:typed",
    "typecheck",
    ...STATIC,
    "knip",
    "ratchet",
    "test",
    "coverage",
    "deps",
  ],
};
// Which languages a step exists for; a step not listed exists for all of them.
const ONLY = {
  knip: ["typescript"],
  "lint:typed": ["typescript"],
  deps: ["rust"],
  "unsafe-allowlist": ["rust"],
  vet: ["go"],
  arch: ["go"],
  imports: ["python"],
  deadcode: ["python"],
  ast: ["python", "rust", "go"],
  ratchet: ["typescript", "python", "rust", "go"],
};
// The quality.json step a runnable step answers to for skip and advisory.
const stepKey = (step) => (step === "lint:typed" ? "lint" : step);
const WARN_RATIO = 0.75;
const STEP_TIMEOUT_MS = 30 * 60 * 1000;
// How long a timed-out step has to stop after SIGTERM before it is killed.
const KILL_GRACE_MS = 5000;
// A probe may start a cold toolchain (rustup, uv), so a run waits; a session hook does not.
const PROBE_TIMEOUT_MS = 60 * 1000;
const PREFLIGHT_PROBE_TIMEOUT_MS = 4000;
// The commit hook (--fast) has someone waiting on it.
const HOOK_PROBE_TIMEOUT_MS = 15 * 1000;

// ---------------------------------------------------------------- quality.json

export function validateQuality(q) {
  const errs = [];
  if (q === null || typeof q !== "object" || Array.isArray(q)) return ["must be a JSON object"];
  for (const k of Object.keys(q)) if (!QUALITY_KEYS.includes(k)) errs.push(`unknown key "${k}"`);
  if (q.version !== 1) errs.push('"version" must be 1');
  if ("floors" in q) {
    if (q.floors === null || typeof q.floors !== "object" || Array.isArray(q.floors))
      errs.push('"floors" must be an object');
    else
      for (const [k, v] of Object.entries(q.floors)) {
        if (!FLOOR_KEYS.includes(k)) errs.push(`unknown floor "${k}"`);
        else if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100)
          errs.push(`floors.${k} must be a number from 0 to 100`);
      }
  }
  for (const k of ["advisory", "skip"]) {
    if (!(k in q)) continue;
    if (!Array.isArray(q[k]) || q[k].some((s) => !STEPS.includes(s)))
      errs.push(`"${k}" must be a list of: ${STEPS.join(", ")}`);
  }
  if ("strict_missing" in q && typeof q.strict_missing !== "boolean")
    errs.push('"strict_missing" must be true or false');
  if ("lint_scope" in q && !["diff", "all"].includes(q.lint_scope))
    errs.push('"lint_scope" must be "diff" or "all"');
  if ("lint_profile" in q && (typeof q.lint_profile !== "string" || !q.lint_profile))
    errs.push('"lint_profile" must be a non-empty string');
  if ("trunk" in q && typeof q.trunk !== "boolean") errs.push('"trunk" must be true or false');
  if ("edit_hook" in q && typeof q.edit_hook !== "boolean")
    errs.push('"edit_hook" must be true or false');
  return errs;
}

/** `strict` is the default of strict_missing: false, and true under --enforce, where a check nobody could run must not pass. */
export function withDefaults(q = {}, strict = false) {
  return {
    floors: { ...(q.floors || {}) },
    advisory: q.advisory ? [...q.advisory] : ["mutation"],
    skip: q.skip ? [...q.skip] : [],
    strict_missing: q.strict_missing ?? strict,
    lint_scope: q.lint_scope || "all",
  };
}

/** Floors only go up; nothing may be added to skip or advisory; strict only tightens. A base without a file is `{}`: the defaults. */
export function ratchet(base, head, strict = false) {
  const b = withDefaults(base, strict),
    h = withDefaults(head, strict);
  // A head that omits "advisory" inherits the base's list rather than gaining the default.
  if (head.advisory === undefined) h.advisory = [...b.advisory];
  const violations = [];
  const eff = {
    floors: { ...h.floors },
    advisory: h.advisory.filter((s) => b.advisory.includes(s)),
    skip: h.skip.filter((s) => b.skip.includes(s)),
    strict_missing: b.strict_missing || h.strict_missing,
    lint_scope: b.lint_scope === "all" ? "all" : h.lint_scope,
  };
  for (const [k, v] of Object.entries(b.floors)) {
    const hv = h.floors[k];
    if (hv === undefined) violations.push(`ratchet: floors.${k} was removed (base ${v})`);
    else if (hv < v) violations.push(`ratchet: floors.${k} fell from ${v} to ${hv}`);
    eff.floors[k] = Math.max(v, hv ?? v);
  }
  for (const k of ["skip", "advisory"])
    for (const s of h[k])
      if (!b[k].includes(s))
        violations.push(
          `ratchet: ${k} gained "${s}" (it loosens the bar; base has: ${b[k].join(", ") || "none"})`,
        );
  if (b.strict_missing && !h.strict_missing)
    violations.push("ratchet: strict_missing was turned off");
  if (b.lint_scope === "all" && h.lint_scope !== "all")
    violations.push('ratchet: lint_scope went from "all" back to "diff"');
  if (base.edit_hook && !head.edit_hook) violations.push("ratchet: edit_hook was turned off");
  return { violations, effective: eff };
}

// ------------------------------------------------------------------------- git

function sh(cmd, args, cwd, env = gitEnv()) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: GIT_MAX_BYTES, env });
  return r.error
    ? { status: null, stdout: "", stderr: String(r.error.code || r.error.message) }
    : { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const GIT_MAX_BYTES = 512 * 1024 * 1024;
function gitEnv() {
  const e = {};
  for (const k of ["PATH", "HOME", "USERPROFILE", "TMPDIR", "LANG", "SystemRoot"])
    if (process.env[k] !== undefined) e[k] = process.env[k];
  e.GIT_OPTIONAL_LOCKS = "0";
  // Objects are read as stored: a replace ref, which a repository's command can add, swaps none of them.
  e.GIT_NO_REPLACE_OBJECTS = "1";
  return e;
}
const git = (cwd, ...a) => sh("git", a, cwd);
const isRepo = (cwd) => git(cwd, "rev-parse", "--is-inside-work-tree").stdout.trim() === "true";
const hasRef = (cwd, ref) =>
  git(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`).status === 0;

/** The branch work is judged against: --base, then the PR's base branch, then the usual names. */
// A base ref ends up in a git argument and, for Rust, in the environment of a shell command string:
// refuse anything option-like or with shell metacharacters before either happens.
const SAFE_REF = /^[A-Za-z0-9_][A-Za-z0-9._/@~^{}-]*$/;
export function resolveBase(cwd, explicit, env = process.env) {
  if (!isRepo(cwd)) return null;
  const want = explicit || env.GITHUB_BASE_REF || "";
  if (want && !SAFE_REF.test(want)) return null;
  if (want) {
    for (const c of [`origin/${want}`, want]) if (hasRef(cwd, c)) return c;
    return null;
  }
  for (const c of ["origin/HEAD", "origin/main", "main", "origin/master", "master"])
    if (hasRef(cwd, c)) return c;
  return null;
}
/** The merge base, or null: a shallow checkout or unrelated histories have none, and "nothing changed" is not what that means. */
const mergeBase = (cwd, ref) => (ref && git(cwd, "merge-base", ref, "HEAD").stdout.trim()) || null;
// Both lists are relative to cwd and hold only what is below it; null when git could not answer, never an empty list.
const names = (r) => (r.status === 0 ? r.stdout.split("\0").filter(Boolean) : null);
// `git commit -a` and `git commit <file>` run the hook with the index being committed in GIT_INDEX_FILE; the usual index
// does not hold those changes. Only this read uses it.
const stagedFiles = (cwd) => {
  const env = gitEnv();
  if (process.env.GIT_INDEX_FILE) env.GIT_INDEX_FILE = process.env.GIT_INDEX_FILE;
  return names(
    sh(
      "git",
      ["diff", "--cached", "--relative", "--name-only", "--diff-filter=ACMRT", "-z", "--"],
      cwd,
      env,
    ),
  );
};
const changedSince = (cwd, mb) =>
  names(
    git(
      cwd,
      "diff",
      "--relative",
      "--name-only",
      "--no-renames",
      "--diff-filter=ACMRT",
      "-z",
      mb,
      "--",
    ),
  );

/** What changed since `mb` and what was never added, or null when git could not answer. */
function withUntracked(cwd, mb) {
  const changed = changedSince(cwd, mb);
  const untracked = names(git(cwd, "ls-files", "--others", "--exclude-standard", "-z", "--"));
  return changed && untracked && [...new Set([...changed, ...untracked])];
}

/** A file at a commit, or null. `path` is from the repository root unless it starts with "./": then it is from cwd. */
function readFromRef(cwd, ref, path) {
  const r = git(cwd, "show", `${ref}:${path}`);
  return r.status === 0 ? r.stdout : null;
}
/** A file below cwd at a commit: { text }, { absent: true } only when git says it is not there, else { error: true }. */
function baseFile(cwd, ref, path) {
  const ls = git(cwd, "ls-tree", "-z", ref, "--", path);
  if (ls.status !== 0) return { error: true };
  if (!ls.stdout) return { absent: true };
  const text = readFromRef(cwd, ref, `./${path}`);
  return text === null ? { error: true } : { text };
}
/**
 * The directory, from the repository root, that held this one's quality.json at the base, when the run's directory was
 * moved and the old path turned into a link to it; else null. git reports the new place as never having had a file.
 */
function movedFrom(cwd, ref, marker = /^(?:(.*)\/)?\.github\/quality\.json$/) {
  const ls = git(cwd, "ls-tree", "-r", "-z", "--full-tree", "--name-only", ref);
  if (ls.status !== 0) return null;
  const top = repoTop(cwd);
  for (const f of ls.stdout.split("\0")) {
    const m = marker.exec(f);
    if (!m) continue;
    try {
      if (realpathSync(join(top, m[1] || ".")) === realpathSync(cwd)) return m[1] || ".";
    } catch {
      /* gone: not reachable by the old path */
    }
  }
  return null;
}
const repoTop = (cwd) => git(cwd, "rev-parse", "--show-toplevel").stdout.trim() || cwd;
/** The path from the repository root of a file that lies inside the repository being checked (the pull request's own copy), else null. */
function insideRepo(cwd, file) {
  try {
    const rel = relative(realpathSync(repoTop(cwd)), realpathSync(file));
    return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
      ? rel.split(sep).join("/")
      : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ environment

// HOME stays: cargo, rustup, npm's cache and git all resolve their state from it, and
// without it the uniform commands cannot run. It makes ~/.npmrc and ~/.netrc reachable
// by the repository's own scripts, which is why those scripts are treated as fully trusted code.
// NODE_OPTIONS and the other NODE_* variables are not passed: they change what node loads.
const ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "NODE_ENV",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TERM",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "SystemRoot",
  "PATHEXT",
  "COMSPEC",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "AST_GREP_CONFIG",
  "MUTANTS_SCOPE",
  "GOPATH",
  "GOFLAGS",
  "GOCACHE",
  "GOMODCACHE",
  "GOROOT",
  "GOTOOLCHAIN",
  "GOPROXY",
]);
const ENV_PREFIX = [
  "LC_",
  "XDG_",
  "NPM_CONFIG_",
  "npm_config_",
  "CARGO_",
  "RUST",
  "PYTHON",
  "UV_",
  "VOLTA_",
  "NVM_",
  "FNM_",
  "PNPM_",
  "COREPACK_",
];
const SECRETISH = /(TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|PRIVATE|KEY|COOKIE|SESSION)/i;
const NEVER = new Set(["PYTHONSTARTUP", "NODE_OPTIONS"]);
// A URL with user[:password]@ in it carries a credential whatever the variable is called.
const URL_CREDENTIALS = /:\/\/[^/\s@]*@/;

// Under --enforce, the only uv variables passed on: where to fetch, cache and find Python, and what not to build. Any other could choose the
// project that is read or switch a check off (UV_PROJECT, UV_WORKING_DIR, UV_NO_SYNC, and whatever a later uv adds).
const UV_ENFORCED =
  /^UV_(CACHE_DIR|NO_CACHE|NO_BUILD|NO_BUILD_PACKAGE|OFFLINE|DEFAULT_INDEX|INDEX(_.*)?|EXTRA_INDEX_URL|FIND_LINKS|KEYRING_PROVIDER|SYSTEM_CERTS|NATIVE_TLS|TLS_CA_STORE|HTTP_TIMEOUT|CONCURRENT_.*|LINK_MODE|COMPILE_BYTECODE|PYTHON(_.*)?|MANAGED_PYTHON|NO_MANAGED_PYTHON|PROJECT_ENVIRONMENT)$/;
let enforced = false; // set once from --enforce, for the probes as well as the steps

/** What a command gets: a short allow-list, never anything that looks like a secret. */
export function childEnv(source, extra = {}, refused = null, dropped = null) {
  const out = {};
  const named = new Set(
    (source.CHECK_PASS_ENV || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (SECRETISH.test(k) || NEVER.has(k) || URL_CREDENTIALS.test(String(v))) {
      if (refused && named.has(k)) refused.push(k);
      continue;
    }
    if (enforced && k.startsWith("UV_") && !UV_ENFORCED.test(k)) {
      if (dropped && named.has(k)) dropped.push(k);
      continue;
    }
    if (ENV_EXACT.has(k) || ENV_PREFIX.some((p) => k.startsWith(p)) || named.has(k)) out[k] = v;
  }
  return { ...out, ...extra };
}

// -------------------------------------------------------------------- languages

const MANIFESTS = {
  typescript: ["package.json"],
  python: ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"],
  rust: ["Cargo.toml"],
  go: ["go.mod"],
};
export function detectLanguages(cwd) {
  return Object.keys(MANIFESTS).filter((lang) =>
    MANIFESTS[lang].some((f) => existsSync(join(cwd, f))),
  );
}

const SOURCE = {
  typescript: /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/,
  python: /\.(pyi?|ipynb)$/,
  rust: /\.rs$/,
  go: /\.go$/,
};
// What the sync writes into a repository is not its own source: a dropped language must not be kept alive by it.
// Named one by one: a repository's own *.config.ts is its source.
const KIT_FILE =
  /^(standards\/|scripts\/(ratchet|mutmut-diff|unsafe-allowlist)\.py$|(\.dependency-cruiser|eslint\.shared|depcruise\.shared|eslint\.config|eslint\.typed\.config)\.mjs$|vitest\.config\.ts$)/;
/** Languages whose manifest the base has and this tree does not, though their source files are still here. */
function droppedLanguages(cwd, mb, present) {
  const gone = Object.keys(MANIFESTS).filter(
    (lang) => !present.includes(lang) && MANIFESTS[lang].some((f) => !baseFile(cwd, mb, f).absent),
  );
  if (!gone.length) return [];
  const listed = names(git(cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard"));
  return gone.filter(
    (lang) =>
      listed === null ||
      listed.some((f) => !KIT_FILE.test(f) && SOURCE[lang].test(f) && existsSync(join(cwd, f))),
  );
}

const EXT = {
  typescript: /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|json|jsonc|css)$/,
  python: /\.(pyi?|ipynb)$/,
  rust: /\.rs$/,
  go: /\.go$/,
};
// What an agent hook names when no manifest here says to check a changed file. JSON and CSS alone are not worth a message.
const HOOK_SOURCE = { ...EXT, typescript: /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/ };
const unmanifested = (files, langs) =>
  Object.keys(HOOK_SOURCE).filter(
    (lang) => !langs.includes(lang) && files.some((f) => HOOK_SOURCE[lang].test(f)),
  );
const NOT_OURS = new Set([
  "node_modules",
  "vendor",
  "target",
  "dist",
  "build",
  "venv",
  "__pycache__",
]);
const WALK_LIMIT = 20000;
/**
 * The files below `cwd`, for a hook that nothing told what changed. Dependencies, build output, hidden directories and
 * links are left out. `complete` is false when a directory could not be read or there were too many entries to go on.
 */
function filesBelow(cwd) {
  const files = [];
  const dirs = [""];
  let seen = 0;
  let complete = true;
  for (let i = 0; i < dirs.length; i++) {
    let entries;
    try {
      entries = readdirSync(join(cwd, dirs[i]), { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }
    for (const x of entries) {
      if (++seen > WALK_LIMIT) return { files, complete: false };
      const at = join(dirs[i], x.name);
      if (x.isFile()) files.push(at);
      else if (x.isDirectory() && !x.name.startsWith(".") && !NOT_OURS.has(x.name)) dirs.push(at);
    }
  }
  return { files, complete };
}

/** What a hook run leaves unchecked because this directory has no manifest for it; `scope` null means everything here. */
function uncovered(cwd, scope, langs) {
  if (!langs.length) return ["every file (no supported language manifest in this directory)"];
  const { files, complete } = scope ? { files: scope, complete: true } : filesBelow(cwd);
  const found = unmanifested(files, langs).map(
    (l) => `${l} files (no manifest for them in this directory)`,
  );
  return complete ? found : [...found, "files in directories that could not all be looked through"];
}
const HINT = {
  npm: "install Node.js (it ships npm)",
  ruff: "pip install ruff, or uv tool install ruff",
  mypy: "pip install mypy",
  pytest: "pip install pytest",
  mutmut: "pip install mutmut",
  "pytest-cov": "pip install pytest-cov, or uv add --dev pytest-cov",
  cargo: "install Rust with rustup",
  "cargo fmt": "rustup component add rustfmt",
  "cargo clippy": "rustup component add clippy",
  "cargo nextest": "cargo install cargo-nextest --locked",
  "cargo mutants": "cargo install cargo-mutants --locked",
  "cargo deny": "cargo install cargo-deny --locked",
  go: "install Go (https://go.dev/dl/)",
  "golangci-lint": "install golangci-lint at the version in standards/go/versions.toml",
};
const TOOLCHAIN_HINT = "rustup toolchain install";
const BIOME_COMMANDS = new Set(["check", "ci", "format", "lint"]);
const UNMATCHED_OK = "--no-errors-on-unmatched";
/** Whether a script names "." as something to check: adding file names to it then narrows nothing. */
const targetsAll = (script) => /(?:^|\s)\.\/?(?=$|[\s;&|)])/.test(script);
/**
 * A script such as `biome lint .` keeps checking everything when file names are added to it, so a narrowed run calls
 * Biome itself, with the script's own flags and the files in place of ".". Null when the script is anything else, or has
 * a pre or post script, which a direct call would leave out.
 */
function narrowedBiome(scripts, name, files) {
  if (typeof scripts[`pre${name}`] === "string" || typeof scripts[`post${name}`] === "string")
    return null;
  const [tool, sub, ...rest] = scripts[name].trim().split(/\s+/);
  if (tool !== "biome" || !BIOME_COMMANDS.has(sub)) return null;
  const flags = rest.filter((t) => t !== "." && t !== "./");
  // Only flags that carry their own value: a separate word could be a second path to check.
  if (flags.length === rest.length || !flags.every((t) => /^-[\w=.,:/@+-]*$/.test(t))) return null;
  // A change may hold only files Biome is configured to leave alone, which is not a failure.
  if (!flags.includes(UNMATCHED_OK)) flags.push(UNMATCHED_OK);
  return ["npm", "exec", "--no", "--offline", "--", tool, sub, ...flags, ...safeNames(files)];
}
/**
 * Whether the last command of a script is `npm run`, as in the lint script of the TypeScript lint slice. File names
 * added to the script would reach only that command, whose own last step may not take any.
 */
const endsInNpmRun = (script) => {
  const last =
    script
      .split(/&&|\|\||[;|&\n]/)
      .filter((part) => part.trim())
      .at(-1) || "";
  return /^[\s(]*(?:\w+=\S*\s+)*npm\s+run(?:-script)?\s/.test(last);
};
/** A file name that starts with "-" must never be read as an option by the tool it is handed to. */
const safeNames = (files) => files.map((f) => (f.startsWith("-") ? `./${f}` : f));
const missing = (tool, why) => ({
  status: "missing",
  detail: `${tool} ${why || "is not installed"} (${HINT[tool] || "install it"})`,
});

let probeLimit = PROBE_TIMEOUT_MS;
const probed = new Map();
let silent = []; // probes that gave no answer in time since the list was last emptied: "not installed" is not known of them
function probe(cwd, cmd, args = ["--version"], extra = {}) {
  const line = [...cmd, ...args].join(" ");
  const key = probeKey(cwd, line, extra);
  if (!probed.has(key))
    probed.set(
      key,
      spawnSync(cmd[0], [...cmd.slice(1), ...args], {
        cwd,
        encoding: "utf8",
        // A probe only asks: rustup must not download a toolchain to answer it.
        env: childEnv(process.env, { ...extra, RUSTUP_AUTO_INSTALL: "0" }),
        timeout: probeLimit,
        // A tool that ignores SIGTERM must not outlast the limit.
        killSignal: "SIGKILL",
      }),
    );
  const r = probed.get(key);
  if (r.error && r.error.code === "ETIMEDOUT") silent.push(line);
  return !r.error && r.status === 0 ? r : null;
}
// A key set to undefined takes an inherited variable away, so it is not the same probe as one without the key.
const probeKey = (cwd, line, extra) =>
  `${cwd}\0${line}\0${JSON.stringify(extra, (_, v) => (v === undefined ? null : v))}`;
/** Whether the `cargo --version` probe failed only because rustup does not have the pinned toolchain. */
const absentToolchain = (cwd, pinned) =>
  /toolchain '[^']*' is not installed/.test(
    probed.get(probeKey(cwd, "cargo --version", pinned))?.stderr ?? "",
  );
/** The command that starts a Python tool. A uv repository's tools live in the environment uv manages, so that is asked first. */
function pyTool(cwd, tool) {
  const uv = existsSync(join(cwd, "uv.lock")) ? [["uv", "run", "--frozen", tool]] : [];
  // -I: a module of the repository's own named after the tool must not stand in for it. pytest and mutmut run the
  // repository's code anyway, and need it importable.
  const isolated = tool === "pytest" || tool === "mutmut" ? [] : ["-I"];
  const modules = ["python3", "python"].map((py) => [py, ...isolated, "-m", tool]);
  for (const c of [...uv, [tool], ...modules]) if (probe(cwd, c)) return c;
  return null;
}

/** Whether [tool.mypy] sets `files`: looked for up to the next table header, past any array before it. */
function setsMypyFiles(toml) {
  let inside = false;
  for (const line of toml.split("\n")) {
    const header = /^\[\[?\s*([^\]]*?)\s*\]\]?\s*(#.*)?$/.exec(line.trim());
    if (header) inside = header[1] === "tool.mypy";
    else if (inside && /^\s*files\s*=/.test(line)) return true;
  }
  return false;
}

// ------------------------------------------------------------------ rust commands

/**
 * A minimal reader for the flat tables of standards/rust/commands.toml and versions.toml: `[table]`
 * headers, comments, and `key = "basic string"` lines (only \" and \\ are unescaped). Values that are
 * not strings (arrays, numbers) are skipped; anything else it does not understand throws, so a command
 * file is never half-read.
 */
export function parseTomlStrings(text) {
  const out = {};
  let table = null;
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    const fail = (why) => {
      throw new Error(`line ${i + 1}: ${why}`);
    };
    if (!line || line.startsWith("#")) continue;
    const head = /^\[([A-Za-z0-9_.-]+)\]\s*(#.*)?$/.exec(line);
    if (head) {
      table = head[1];
      out[table] ??= {};
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+|"[^"\\]*")\s*=\s*(.*)$/.exec(line);
    if (!kv || table === null) fail("not a table header or key = value");
    const key = kv[1].replace(/^"|"$/g, "");
    const rest = kv[2];
    if (!rest.startsWith('"')) {
      if (/^(\[|\d|true\b|false\b)/.test(rest)) continue; // an array, number or boolean: not read
      fail("unsupported value");
    }
    let value = "",
      j = 1,
      closed = false;
    for (; j < rest.length; j++) {
      const c = rest[j];
      if (c === "\\") {
        const n = rest[++j];
        if (n !== '"' && n !== "\\") fail(`unsupported escape \\${n ?? ""}`);
        value += n;
      } else if (c === '"') {
        closed = true;
        j++;
        break;
      } else value += c;
    }
    if (!closed) fail("unterminated string");
    const tail = rest.slice(j).trim();
    if (tail && !tail.startsWith("#")) fail("text after the string");
    if (key in out[table]) fail(`duplicate key ${key}`);
    out[table][key] = value;
  }
  return out;
}

const LANG_DIR = { rust: "rust", python: "python", go: "go" };
// Which commands.toml entries run for a step. A step a language lacks here is not in its uniform command set.
const COMMANDS = {
  rust: {
    format: ["fmt"],
    lint: ["lint"],
    test: ["test", "test-doc"],
    deps: ["deps"],
    mutation: ["mutation-diff"],
    ast: ["ast"],
    "unsafe-allowlist": ["unsafe-allowlist"],
    ratchet: ["ratchet"],
  },
  python: {
    format: ["format-check"],
    lint: ["lint"],
    typecheck: ["typecheck"],
    test: ["test"],
    imports: ["imports"],
    deadcode: ["deadcode"],
    ast: ["ast"],
    ratchet: ["ratchet"],
  },
  go: {
    format: ["fmt"],
    lint: ["lint"],
    vet: ["vet"],
    test: ["test"],
    ast: ["ast"],
    ratchet: ["ratchet"],
    arch: ["arch"],
    mutation: ["mutation-diff"],
  },
};

/**
 * standards/<language>/commands.toml and versions.toml, read from NEXT TO this file, never from the repository being
 * checked (that copy can be a pull request's own). A missing file is `error: 'not found next to check.mjs'`, a
 * malformed one `unreadable (...)`; neither throws.
 */
function loadLang(scriptDir, lang) {
  const dir = join(scriptDir, "..", LANG_DIR[lang]);
  const res = {
    lang,
    file: `standards/${LANG_DIR[lang]}/commands.toml`,
    commands: null,
    channel: null,
    astGrep: null,
    error: null,
    versionsNote: null,
  };
  const read = (name) => {
    const p = join(dir, name);
    if (!existsSync(p)) return { missing: true };
    try {
      return { t: parseTomlStrings(readFileSync(p, "utf8")) };
    } catch (e) {
      return { bad: String(e.message).slice(0, 80) };
    }
  };
  const c = read("commands.toml");
  if (c.missing) res.error = "not found next to check.mjs";
  else if (c.bad) res.error = `unreadable (${c.bad})`;
  else res.commands = c.t.commands || {};
  const v = read("versions.toml");
  const ch = v.t?.toolchain?.channel;
  if (lang === "rust") {
    if (ch && /^[A-Za-z0-9._-]+$/.test(ch)) res.channel = ch;
    else
      res.versionsNote =
        "standards/rust/versions.toml has no usable toolchain channel: the toolchain is left to the environment";
  }
  // Rust and Go name it under [cross-language]; Python lists the PyPI build among its [tools].
  const pin = v.t && (v.t["cross-language"]?.["ast-grep"] || v.t.tools?.["ast-grep-cli"]);
  if (pin && /^[0-9][0-9A-Za-z.+-]*$/.test(pin)) res.astGrep = pin;
  return res;
}

/** ast-grep must be the pinned version (versions.toml, [cross-language]). It is checked, never installed from here: this file makes no network call. */
function astGrepProblem(cwd, runner, pin) {
  const r = probe(cwd, [...runner, "ast-grep"]);
  const how = pin
    ? `pip install ast-grep-cli==${pin}, or npm install --ignore-scripts @ast-grep/cli@${pin}`
    : "pip install ast-grep-cli, or npm install --ignore-scripts @ast-grep/cli";
  let problem = null;
  if (!r) problem = { status: "missing", detail: `ast-grep is not installed (${how})` };
  else if (!pin)
    problem = {
      status: "missing",
      detail:
        "no pinned ast-grep version in versions.toml [cross-language]: refusing to run an unpinned one",
    };
  else {
    const found = (/(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)/.exec(r.stdout || "") || [])[1];
    if (found !== pin)
      problem = {
        status: "missing",
        detail: `ast-grep ${found || "of unknown version"} found, the pinned version is ${pin} (${how})`,
      };
  }
  return problem;
}

// The ast-grep configs the command can use: its ${AST_GREP_CONFIG:-default}, unless the caller's environment overrides
// it. A default that is a `$(if ...; then echo a; else echo b; fi)` choice names every path it can echo.
function astGrepConfigs(ctx, command) {
  if (ctx.env.AST_GREP_CONFIG) return [ctx.env.AST_GREP_CONFIG];
  const m = /\$\{AST_GREP_CONFIG:-([^}]+)\}/.exec(command);
  if (!m) return [];
  return m[1].startsWith("$(") ? [...m[1].matchAll(/\becho ([^\s;)]+)/g)].map((e) => e[1]) : [m[1]];
}

/**
 * The plan for a step whose commands come from commands.toml, or null when this language and step are not data-driven
 * (Python without the file keeps its built-in commands). sh -c runs ONLY these repo-owned strings; nothing from a pull
 * request or an agent is put into them: a base ref reaches them as BASE_REF, after the safe-name check in resolveBase.
 */
function tomlPlan(lang, step, ctx) {
  const keys = COMMANDS[lang][step];
  if (!keys) return null;
  const { cwd, base } = ctx;
  const T = ctx.toml;
  // pre-commit lints and formats the staged Python files only; the repository-wide command is for --full and CI.
  // The same holds for lint_scope "diff": a narrowed run goes to the built-in commands, which take the file list.
  if (
    lang === "python" &&
    (ctx.mode === "fast" || ctx.scope) &&
    (step === "format" || step === "lint")
  )
    return null;
  if (T.error) {
    if (lang === "python" && T.error.startsWith("not found")) {
      return ["format", "lint", "typecheck", "test"].includes(step)
        ? null
        : // Nothing was checked: where the check is enforced that is a check that could not run, not a skip.
          { status: ctx.enforce ? "missing" : "skip", detail: `no ${T.file} next to check.mjs` };
    }
    return { status: "missing", detail: `${T.file} ${T.error}` };
  }
  const absent = keys.find((k) => typeof T.commands[k] !== "string");
  if (absent) return { status: "missing", detail: `no "${absent}" command in ${T.file}` };
  if (step === "arch" && !existsSync(join(cwd, ".go-arch-lint.yml"))) {
    if (ctx.enforce && ctx.mb && !baseFile(cwd, ctx.mb, ".go-arch-lint.yml").absent)
      return { status: "missing", detail: "the base has .go-arch-lint.yml and this tree does not" };
    return { status: "skip", detail: "no .go-arch-lint.yml: layer boundaries are not configured" };
  }
  const env = {};
  let installs = null;
  let runner = [];
  let text = (k) => T.commands[k];
  if (lang === "python") {
    const uv = existsSync(join(cwd, "uv.lock"));
    // --frozen runs an outdated lock as it is; an enforced run refuses one.
    const lock = ctx.enforce ? "--locked" : "--frozen";
    runner = uv ? ["uv", "run", lock] : [];
    const run = uv ? `uv run ${lock}` : "python -m";
    const bin = uv ? `uv run ${lock}` : "";
    const script = uv ? `uv run ${lock} python` : "python";
    text = (k) =>
      T.commands[k]
        .replaceAll("{run}", run)
        .replaceAll("{bin}", bin)
        .replaceAll("{script}", script);
  }
  // As the Clippy step in rust-ci.yml: a member that inherits no workspace lints is a Cargo warning, not a Clippy one.
  if (lang === "rust" && step === "lint" && ctx.enforce) env.CARGO_BUILD_WARNINGS = "deny";
  if (lang === "rust") {
    // A component is asked of the toolchain the step runs on, not whichever rustup would pick here.
    const pinned = T.channel ? { RUSTUP_TOOLCHAIN: T.channel } : {};
    const absent = !probe(cwd, ["cargo"], undefined, pinned) && absentToolchain(cwd, pinned);
    // A pinned toolchain that is not there yet is installed by rustup as the step runs, so the default one is asked.
    // Undefined, not left out: the caller's own RUSTUP_TOOLCHAIN may name the one that is missing.
    const asked = absent ? { RUSTUP_TOOLCHAIN: undefined } : pinned;
    if (!probe(cwd, ["cargo"], undefined, asked))
      return absent
        ? {
            status: "missing",
            detail: `Rust toolchain ${T.channel} is not installed (${TOOLCHAIN_HINT} ${T.channel})`,
          }
        : missing("cargo");
    if (absent)
      installs = `Rust toolchain ${T.channel} was not installed: the step asks rustup to download it`;
    const tool = {
      format: "fmt",
      lint: "clippy",
      ratchet: "clippy",
      test: "nextest",
      deps: "deny",
      mutation: "mutants",
    }[step];
    const found = !tool || probe(cwd, ["cargo", tool], undefined, asked);
    if (!found) return missing(`cargo ${tool}`);
    Object.assign(env, pinned);
  }
  if (step === "ast") {
    const configs = astGrepConfigs(ctx, text("ast"));
    if (configs.length && !configs.some((c) => existsSync(join(cwd, c))))
      return {
        status: "missing",
        detail: `no ast-grep config at ${configs.join(" or ")} (the sync puts the rules there)`,
      };
  }
  if (step === "ast" || step === "unsafe-allowlist") {
    const problem = astGrepProblem(cwd, runner, T.astGrep);
    if (problem) return problem;
  }
  if (step === "mutation") {
    if (!base)
      return {
        status: "missing",
        detail: "no base ref to scope the mutation run against (use --base)",
      };
    const diff = git(cwd, "diff", ctx.mb, "--");
    if (diff.status !== 0)
      return { status: "missing", detail: "git could not compare this tree with the base" };
    if (!diff.stdout.trim()) {
      // A file never added is in no diff; the mutation command takes it in all the same.
      const untracked = names(
        git(repoTop(cwd), "ls-files", "--others", "--exclude-standard", "-z"),
      );
      if (!untracked)
        return { status: "missing", detail: "git could not list the untracked files" };
      if (!untracked.length) return { status: "skip", detail: "no changes against base" };
    }
    env.BASE_REF = base;
  }
  const shell = keys.map((k) => ({ key: k, ...withTrustedScripts(text(k), ctx) }));
  const own = [...new Set(shell.flatMap((c) => c.own))];
  return {
    shell,
    env,
    note: [
      T.versionsNote,
      installs,
      own.length && `ran the repository's own ${own.join(", ")}: no pinned or base copy`,
    ]
      .filter(Boolean)
      .join("; "),
    ratchet: step === "ratchet",
  };
}

/**
 * A helper script from a place the pull request cannot edit: the pinned checkout this script runs from, else the base
 * commit's copy; null when there is neither. `spots` are where a repository keeps it.
 */
function trustedScript(
  ctx,
  lang,
  name,
  spots = [`./scripts/${name}`, `./standards/${lang}/${name}`],
) {
  const sibling = join(dirname(fileURLToPath(import.meta.url)), "..", lang, name);
  const own = existsSync(sibling) ? insideRepo(ctx.cwd, sibling) : null;
  if (existsSync(sibling) && own === null) return sibling;
  if (!ctx.base) return null;
  for (const f of [...spots, ...(own ? [own] : [])]) {
    const text = readFromRef(ctx.cwd, ctx.base, f);
    if (text === null) continue;
    const dir = mkdtempSync(join(tmpdir(), "check-wrapper-"));
    ctx.cleanups.push(dir);
    const out = join(dir, name);
    writeFileSync(out, text);
    return out;
  }
  return null;
}
const shellQuote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
// The scripts commands.toml runs from the repository's scripts/, and the standards/ directory each comes from.
const HELPERS = { "ratchet.py": "lint", "unsafe-allowlist.py": "rust" };
/** A command with each of those scripts replaced by a trusted copy; `own` lists the ones there is none of. */
function withTrustedScripts(command, ctx) {
  const own = [];
  const text = command.replace(/(?<![\w./-])scripts\/([\w-]+\.py)(?![\w.-])/g, (all, name) => {
    if (!Object.hasOwn(HELPERS, name)) return all;
    const found = trustedScript(ctx, HELPERS[name], name);
    if (found) return shellQuote(found);
    own.push(all);
    return all;
  });
  return { text, own };
}

// What a step becomes when the lock check refused it: uv's own message and code. It can never pass, because nothing of
// the step runs: a check that failed once (no network, the probe limit) and succeeds now exits 1.
const LOCK_REFUSAL = {
  cmd: [
    "sh",
    "-c",
    'uv lock --check; s=$?; [ "$s" -ne 0 ] || { echo "uv lock --check failed once and then succeeded: the step did not run, so run the check again" >&2; s=1; }; exit "$s"',
  ],
};

/** Plans one step for one language: a command to run, or a reason not to. */
function plan(lang, step, ctx) {
  const planned = planStep(lang, step, ctx);
  // Asked of uv itself, once, before any enforced Python step. `uv run --locked` exits 0 over an outdated lock when the
  // project says `managed = false`, and a lock uv cannot read sends the tool lookup to PATH. The step is then this check.
  if (
    ctx.enforce &&
    lang === "python" &&
    (planned.cmd || planned.shell || planned.status === "missing") &&
    existsSync(join(ctx.cwd, "uv.lock")) &&
    !probe(ctx.cwd, ["uv", "lock"], ["--check"])
  )
    return LOCK_REFUSAL;
  return planned;
}

function planStep(lang, step, ctx) {
  const { cwd, scope, base } = ctx;
  const files = scope ? scope.filter((f) => EXT[lang].test(f)) : null;
  const scoped = step === "format" || step === "lint";
  if (scoped && files && files.length === 0)
    return { status: "skip", detail: `no ${ctx.scopeName} ${lang} files`, noFiles: true };
  if (lang === "go" && !COMMANDS.go[step])
    return { status: "na", detail: "not in the uniform command set" };
  if (lang === "rust" && step === "typecheck") return { status: "na", detail: "covered by clippy" };
  if (lang === "rust" && step === "coverage")
    return { status: "na", detail: "not in the uniform command set" };
  if (lang !== "typescript") {
    const t = tomlPlan(lang, step, ctx);
    if (t) return t;
  }

  if (lang === "typescript") {
    const scripts = ctx.pkg.scripts || {};
    // pre-commit lints with the untyped tier when the repository has one; the typed ESLint rules run as their own row.
    const lintName =
      ctx.mode === "fast" && typeof scripts["lint:fast"] === "string" ? "lint:fast" : "lint";
    const name = {
      format: "format:check",
      lint: lintName,
      typecheck: "typecheck",
      "lint:typed": "lint:typed",
      knip: "knip",
      test: "test",
      coverage: "test:coverage",
      mutation: "test:mutation:diff",
    }[step];
    if (!probe(cwd, [process.platform === "win32" ? "npm.cmd" : "npm"])) return missing("npm");
    if (typeof scripts[name] !== "string")
      return { status: "missing", detail: `no "${name}" script in package.json` };
    // The repository's own mutation script is diff-scoped; the base goes in through its --base option.
    if (step === "mutation") return { cmd: ["npm", "run", "--silent", name, "--", "--base", base] };
    if (scoped && files && endsInNpmRun(scripts[name]))
      return {
        cmd: ["npm", "run", "--silent", name],
        note: `the "${name}" script ends in "npm run": run as written, without file names`,
      };
    const narrow = scoped && files;
    const direct = narrow ? narrowedBiome(scripts, name, files) : null;
    if (direct) return { cmd: direct };
    return {
      cmd: ["npm", "run", "--silent", name, ...(narrow ? ["--", ...safeNames(files)] : [])],
      note:
        narrow && targetsAll(scripts[name])
          ? `the "${name}" script targets ".": the whole repository was checked`
          : undefined,
    };
  }

  if (lang === "python") {
    // Tools are found and probed without judging the lock: plan() judges it, and the command runs with --locked.
    const locked = (found) =>
      found && ctx.enforce && found[0] === "uv"
        ? ["uv", "run", "--locked", ...found.slice(3)]
        : found;
    const need = (t) => locked(pyTool(cwd, t));
    const tgt = scoped && files ? safeNames(files) : ["."];
    if (step === "format" || step === "lint") {
      const ruff = need("ruff");
      if (!ruff) return missing("ruff");
      return {
        cmd:
          step === "lint"
            ? [...ruff, "check", "--force-exclude", "--", ...tgt]
            : [...ruff, "format", "--check", "--force-exclude", "--", ...tgt],
      };
    }
    if (step === "typecheck") {
      const mypy = need("mypy");
      if (!mypy) return missing("mypy");
      const toml = existsSync(join(cwd, "pyproject.toml"))
        ? readFileSync(join(cwd, "pyproject.toml"), "utf8")
        : "";
      return { cmd: [...mypy, ...(setsMypyFiles(toml) ? [] : ["."])] };
    }
    if (step === "test" || step === "coverage") {
      const found = pyTool(cwd, "pytest");
      if (!found) return missing("pytest");
      const py = locked(found);
      if (step === "test") return { cmd: [...py, "-q"] };
      const help = probe(cwd, found, ["--help"]);
      if (!help || !/--cov\b/.test(help.stdout))
        return missing("pytest-cov", "plugin is not installed");
      const f = ctx.cfg.floors.coverage_lines;
      return {
        cmd: [
          ...py,
          "-q",
          "--cov",
          "--cov-branch",
          ...(f !== undefined ? [`--cov-fail-under=${f}`] : []),
        ],
      };
    }
    if (step === "mutation") {
      const m = need("mutmut");
      if (!m) return missing("mutmut");
      // Diff-scoped through the mutmut-diff.py wrapper. It is never taken from the working tree (a pull request could
      // substitute it and run its own code in the enforce lane): the copy shipped next to check.mjs, else the one in the
      // BASE commit, else the run is not scoped.
      const wrapper = trustedScript(ctx, "python", "mutmut-diff.py");
      const uv = existsSync(join(cwd, "uv.lock")) ? [["uv", "run", "--frozen", "python"]] : [];
      const py = wrapper && [...uv, ["python3"], ["python"]].find((c) => probe(cwd, c));
      if (wrapper && py && base)
        return {
          cmd: [...locked(py), wrapper, "--base", base, "--worktree", "--run"],
          skipOnExit3: true,
        };
      return {
        cmd: [...m, "run"],
        note: `unscoped: ${wrapper ? "no Python answered to run mutmut-diff.py" : "no mutmut-diff.py wrapper found"}, so mutmut mutates everything`,
      };
    }
  }

  return { status: "na", detail: "not defined" };
}

// ---------------------------------------------------------------------- running

/**
 * A ratchet's exit 2 (no baseline, bad input) means nothing was compared: a loud warning, and a check that could not run
 * (MISSING) where strict_missing is on. Exit 1 (a count rise), any other code, a timeout or a signal stays a failure.
 */
export function downgradeRatchet(row, strictMissing) {
  if (row.status !== "fail" || !/: exit 2$/.test(row.detail)) return row;
  row.status = strictMissing ? "missing" : "warn";
  row.detail +=
    " (not a count rise: the baseline is created once with --init in a reviewed commit)";
  return row;
}

/**
 * Runs a step's command in a process group of its own, so a time limit ends everything it started, not only the process
 * that was launched (`uv run` cannot pass SIGKILL on). The group gets SIGTERM, then SIGKILL; so does anything a command
 * leaves running in it when it ends, before the next step starts. Signals sent to this process's group, Ctrl-C among
 * them, are passed to the step's. The outcome goes back on file descriptor 3.
 */
const SUPERVISOR = `
const { spawn } = require("node:child_process");
const { writeSync } = require("node:fs");
const [limit, grace, file, ...args] = process.argv.slice(1);
const own = process.platform !== "win32";
const child = spawn(file, args, { stdio: "inherit", detached: own });
const send = (signal) => {
  try {
    if (own) process.kill(-child.pid, signal);
    else child.kill(signal);
    return true;
  } catch {
    return false;
  }
};
const done = (outcome) => {
  writeSync(3, JSON.stringify(outcome));
  process.exit(0);
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => send(signal));
let timedOut = false;
let ended = null;
const endGroup = () => {
  const finish = () => done(timedOut ? { timedOut } : ended);
  send("SIGTERM");
  setInterval(() => {
    if (ended && !(own && send(0))) finish();
  }, 50);
  setTimeout(() => {
    send("SIGKILL");
    // A moment for the kill to land; a zombie nobody reaps still answers, so this is bounded.
    setTimeout(finish, 1000);
  }, Number(grace));
};
const deadline = setTimeout(() => {
  timedOut = true;
  endGroup();
}, Number(limit));
child.on("error", (e) => done({ error: { code: e.code, message: e.message } }));
child.on("exit", (status, signal) => {
  ended = { status, signal };
  if (timedOut) return;
  clearTimeout(deadline);
  if (!(own && send(0))) done(ended);
  else {
    writeSync(2, "check: the step left processes running: ending them\\n");
    endGroup();
  }
});
`;

export function runCmd(
  cmd,
  cwd,
  env,
  toStderr,
  shown = cmd.join(" "),
  limit = STEP_TIMEOUT_MS,
  grace = KILL_GRACE_MS,
) {
  const t0 = Date.now();
  (toStderr ? console.error : console.log)(`$ ${shown}`);
  const sup = spawnSync(
    process.execPath,
    ["-e", SUPERVISOR, "--", `${limit}`, `${grace}`, ...cmd],
    {
      cwd,
      env,
      stdio: ["ignore", toStderr ? 2 : 1, 2, "pipe"],
      encoding: "utf8",
    },
  );
  const ms = Date.now() - t0;
  const r = sup.output?.[3]
    ? JSON.parse(sup.output[3])
    : { error: sup.error, status: sup.status, signal: sup.signal };
  if (r.timedOut) return { status: "fail", detail: "timed out", ms };
  if (r.error)
    return r.error.code === "ENOENT"
      ? { status: "missing", detail: `${cmd[0]} not found`, ms }
      : { status: "fail", detail: String(r.error.message), ms };
  return r.status === 0
    ? { status: "pass", ms }
    : { status: "fail", detail: `exit ${r.status ?? r.signal}`, ms };
}

/**
 * The first command a commands.toml string names that is not installed, or null. Exit 127 alone does not say which it was:
 * a test suite can exit 127 too, and that is a failure. Only plain words in command position are looked up.
 */
function absentCommand(text, cwd, env) {
  const words = text
    .split(/&&|\|\||\$\(|[;|\n]/)
    .map(
      (part) =>
        part
          .trim()
          .replace(/^(?:(?:if|then|elif|else|while|until|do|!)\s+|[A-Za-z_]\w*=\S*(?:\s+|$))*/, "")
          .split(/\s/)[0],
    )
    .filter((w) => /^[\w./+-]+$/.test(w));
  const r = spawnSync(
    "sh",
    [
      "-c",
      'for w do command -v "$w" >/dev/null 2>&1 || { printf %s "$w"; exit 0; }; done',
      "sh",
      ...words,
    ],
    { cwd, env, encoding: "utf8" },
  );
  return (!r.error && r.stdout) || null;
}

/**
 * Holds the per-rule count baseline to the base commit's: the ratchet command compares the code with the file in the
 * working tree, so a pull request that raises a number or deletes the file would set its own bar. With `commit`, the copy
 * committed there is judged instead of the working tree's.
 * { fail } the bar was loosened, { unknown } it cannot be compared, { note }, { behind } the tip of the base has since
 * lowered it, or {}; with each, { file, text }: its name and the contents that were judged (null when there is none).
 */
function baselineCheck(
  cwd,
  ref,
  command,
  from = null,
  tip = null,
  {
    toCounts = (json) => json,
    ifAbsent = null,
    checkFirst = false,
    keyedByFile = false,
    commit = null,
    trackedFiles = null,
    copy = null,
    files = null,
    tipName = tip,
  } = {},
) {
  const file = (/--baseline ([\w./-]+)/.exec(command || "") || [])[1] || "ratchet-baseline.json";
  const parse = (text, has) => {
    try {
      const j = toCounts(JSON.parse(text), has);
      return j &&
        typeof j === "object" &&
        !Array.isArray(j) &&
        Object.values(j).every((v) => Number.isSafeInteger(v) && v >= 0)
        ? j
        : null;
    } catch {
      return null;
    }
  };
  // Git holds a link as its target's path: adopted, it could never be compared.
  const { link, there, text, error } =
    copy ?? (commit ? committedCopy(cwd, commit, file) : workingCopy(cwd, file, checkFirst));
  if (error) return { unknown: `${file} could not be read at HEAD`, file, text: null };
  if ((checkFirst || commit) && link)
    return { fail: `${file} must be a regular file, not a link`, file, text: null };
  const judged = (verdict) => ({ ...verdict, file, text });
  const at = from === null ? [cwd, file] : [repoTop(cwd), join(from, file)];
  const was = ref ? baseFile(at[0], ref, at[1]) : { error: true };
  if (was.error) return judged({ unknown: `${file} could not be read at the base commit` });
  // An entry for a file that is gone is spare allowance another file could take over, so only files that exist count.
  const names = (dir, ...args) => {
    const r = git(dir, ...args);
    return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : null;
  };
  const inside = from === null || from === "." ? "" : `${from}/`;
  const tree = (commit) => {
    const all = names(at[0], "ls-tree", "-r", "-z", "--name-only", commit);
    const own = all?.filter((p) => p.startsWith(inside));
    return own ? new Set(own.map((p) => p.slice(inside.length))) : null;
  };
  const present = files ?? filesNow(cwd);
  const onDisk = present.there;
  // A generated file git does not track is in no commit: where it exists, it counts on both sides.
  const inCommit = (committed) => (p) => committed.has(p) || (!tracked.has(p) && present.own(p));
  // Which files exist for the judged copy. A commit's own list is relative to cwd, whichever directory held the base's.
  let here = onDisk;
  if (was.absent && !(there && ifAbsent !== null)) {
    // Where no command reads the copy afterwards (none reads a committed one), a first baseline that cannot be read
    // would be adopted as it is.
    if (there && (checkFirst || commit) && !(text !== null && parse(text, here)))
      return judged({ fail: `${file} is not an object of rule to count` });
    return judged(
      there
        ? { note: `${file} is not at the base commit: this change sets its numbers, review them` }
        : {},
    );
  }
  if (!there) return judged({ fail: `${file} was deleted (the base commit has it)` });
  const index = keyedByFile ? trackedFiles : [];
  const baseTree = keyedByFile ? tree(ref) : new Set();
  if (!index || !baseTree)
    return judged({ unknown: `the files ${file} names could not be listed` });
  const tracked = new Set(index);
  if (commit && keyedByFile) {
    const own = names(cwd, "ls-tree", "-r", "-z", "--name-only", commit);
    if (!own) return judged({ unknown: `the files ${file} names could not be listed` });
    here = inCommit(new Set(own));
  }
  const base = parse(was.absent ? ifAbsent : was.text, inCommit(baseTree));
  if (!base)
    return judged({ unknown: `${file} at the base commit is not an object of rule to count` });
  const head = text === null ? null : parse(text, here);
  if (!head) return judged({ fail: `${file} is not an object of rule to count` });
  // Through a directory link an entry counts here but not at the base, which would read as a rise nobody made.
  const linked =
    keyedByFile && Object.keys(JSON.parse(text)).find((p) => !tracked.has(p) && present.through(p));
  if (linked)
    return judged({
      fail: `${file} names ${linked.slice(0, 120)} through a directory link: remove that entry`,
    });
  const count = (counts, k) => (Object.hasOwn(counts, k) ? counts[k] : 0);
  const above = (limit) => Object.keys(head).filter((k) => head[k] > count(limit, k));
  const list = (rules, pair) =>
    rules
      .slice(0, 5)
      .map((k) => `${k.slice(0, 60)} ${pair(k)}`)
      .join(", ");
  const rises = above(base);
  if (rises.length)
    return judged({
      fail: `${file} was raised: ${list(rises, (k) => `${count(base, k)} -> ${head[k]}`)}`,
    });
  const now = tip ? baseFile(at[0], tip, at[1]) : null;
  const tipTree = keyedByFile ? now?.text !== undefined && tree(tip) : new Set();
  // Without the tip's file list its counts would read low, so no comparison is made.
  const latest = now?.text === undefined || !tipTree ? null : parse(now.text, inCommit(tipTree));
  const lowered = latest ? above(latest) : [];
  return judged(
    lowered.length
      ? {
          behind: `${tipName} has since lowered ${file} (${list(lowered, (k) => `${head[k]} -> ${count(latest, k)}`)}): this run compared with where the branch left it, so merge ${tipName} in`,
        }
      : {},
  );
}

/** The working tree's copy. With `refuseLink` a link is not opened at all, since its target may never end. */
function workingCopy(cwd, file, refuseLink) {
  const path = join(cwd, file);
  const link = isLink(path);
  let text = null;
  if (!(refuseLink && link)) {
    try {
      text = readFileSync(path, "utf8");
    } catch {
      /* absent, or reported by the caller */
    }
  }
  // A link that points nowhere is still a committed file, so it must be read, not skipped.
  return { link, there: listed(path), text };
}

/** The copy committed at `commit`, or { error: true } when git cannot say what is there. */
function committedCopy(cwd, commit, file) {
  const ls = git(cwd, "ls-tree", "-z", commit, "--", file);
  if (ls.status !== 0) return { error: true };
  const there = Boolean(ls.stdout);
  return {
    link: ls.stdout.startsWith("120000 "),
    there,
    text: there ? readFromRef(cwd, commit, `./${file}`) : null,
  };
}

/**
 * The working tree's copy and the one committed at HEAD are both judged: either can be changed without the other, and
 * HEAD's is the one a merge takes. `commit` is HEAD as it was before any command ran, or null when there is none.
 */
function judgeBaseline(cwd, ref, command, from, tip, commit, options = {}) {
  const tree = baselineCheck(cwd, ref, command, from, tip, {
    ...options,
    copy: options.copies?.tree,
  });
  if (tree.fail || !commit) return tree;
  const copy = options.copies?.head;
  const head = baselineCheck(cwd, ref, command, from, tip, { ...options, commit, copy });
  if (head.fail) return { ...tree, fail: `${head.fail} (as committed at HEAD)` };
  return {
    ...tree,
    unknown: tree.unknown ?? head.unknown,
    note: tree.note ?? head.note,
    behind: tree.behind ?? head.behind,
  };
}

function listed(path) {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    return !["ENOENT", "ENOTDIR"].includes(err?.code);
  }
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Whether the path is reached without a link: through one, a long-gone path could be made to exist again. */
function unlinked(cwd, path) {
  try {
    return realpathSync(join(cwd, path)) === join(realpathSync(cwd), path);
  } catch {
    return false;
  }
}

// ESLint records findings per file; the debt is per rule, so a file that is moved or split adds none.
function suppressionCounts(byFile, has) {
  const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!record(byFile)) return null;
  const total = new Map();
  for (const [path, rules] of Object.entries(byFile)) {
    if (!record(rules)) return null;
    for (const [rule, entry] of Object.entries(rules)) {
      if (!Number.isSafeInteger(entry?.count) || entry.count < 0) return null;
      if (has(path)) total.set(rule, (total.get(rule) ?? 0) + entry.count);
    }
  }
  return Object.fromEntries(total);
}

// TypeScript's two baselines, which its own lint scripts read: no command here needs to run to hold them to the base.
const TS_BASELINES = [
  ["lint-ratchet.json", undefined],
  ["eslint-suppressions.json", suppressionCounts],
];

/** Which files a judgement counts: the ones there now. */
function filesNow(cwd) {
  const there = (p) => isFile(join(cwd, p));
  return {
    there,
    own: (p) => there(p) && unlinked(cwd, p),
    through: (p) => there(p) && !unlinked(cwd, p),
  };
}

/**
 * The files counted for copies taken before the commands: those among `paths` that were there then, and those a command
 * has made since that the base ignores, as generated files are. A command that creates any other file revives no
 * allowance.
 */
function filesSince(cwd, ref, from, paths) {
  const now = filesNow(cwd);
  const there = new Set(paths.filter(now.there));
  const own = new Set(paths.filter(now.own));
  const ignored = ignoredAtBase(cwd, ref, from, paths);
  return {
    there: (p) => there.has(p) || (ignored.has(p) && now.there(p)),
    own: (p) => own.has(p) || (ignored.has(p) && now.own(p)),
    through: (p) => (there.has(p) && !own.has(p)) || (ignored.has(p) && now.through(p)),
  };
}

/**
 * The paths the base commit's ignore files ignore, along with the clone's own excludes. Git is asked in a tree that holds
 * only those files, so neither the branch's rules nor its links have a say. A path git rejects costs only itself. `from`
 * is where the base had this directory, when it has moved.
 */
function ignoredAtBase(cwd, ref, from, paths) {
  if (!ref || !paths.length) return new Set();
  const listing = git(repoTop(cwd), "ls-tree", "-r", "-z", ref);
  const gitDir = git(cwd, "rev-parse", "--absolute-git-dir").stdout.trim();
  if (listing.status !== 0 || !gitDir) return new Set();
  const tree = mkdtempSync(join(tmpdir(), "check-ignore-"));
  try {
    for (const entry of listing.stdout.split("\0")) {
      // Regular files only: git does not follow an ignore file that is a link.
      const rules = /^100\d{3} blob \S+\t((?:.*\/)?\.gitignore)$/s.exec(entry)?.[1];
      const text = rules ? readFromRef(cwd, ref, rules) : null;
      if (text === null) continue;
      mkdirSync(dirname(join(tree, rules)), { recursive: true });
      writeFileSync(join(tree, rules), text);
    }
    const here = join(tree, from ?? git(cwd, "rev-parse", "--show-prefix").stdout.trim());
    mkdirSync(here, { recursive: true });
    const args = [`--git-dir=${gitDir}`, `--work-tree=${tree}`, "check-ignore", "--no-index"];
    const ask = (list) => {
      const r = spawnSync("git", [...args, "-z", "--stdin"], {
        cwd: here,
        input: list.map((p) => `${p}\0`).join(""),
        encoding: "utf8",
        maxBuffer: GIT_MAX_BYTES,
        env: gitEnv(),
      });
      // One rejected path fails the whole question: halve until it stands alone.
      if (r.status === 128 && list.length > 1) {
        const half = Math.ceil(list.length / 2);
        return [...ask(list.slice(0, half)), ...ask(list.slice(half))];
      }
      return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : [];
    };
    return new Set(ask(paths));
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
}

/** Where this directory's TypeScript baselines are at the base, and whether the base records any. */
function debtLayout(cwd, ref, moved) {
  // A project with no quality.json that was moved, leaving a link behind, is found by its baselines instead.
  const marker = /^(?:(.*)\/)?(?:lint-ratchet|eslint-suppressions)\.json$/;
  // A base that records a baseline here did not move: another directory's counts, linked to this one, are not its bar.
  const stayed = ref && TS_BASELINES.some(([file]) => baseFile(cwd, ref, file).text !== undefined);
  const from = stayed ? null : (moved ?? (ref ? movedFrom(cwd, ref, marker) : null));
  const recorded = TS_BASELINES.some(([file]) => baseBaseline(cwd, ref, from, file) !== undefined);
  return { from, recorded };
}

function baseBaseline(cwd, ref, from, file) {
  if (!ref) return undefined;
  const at = from === null ? [cwd, file] : [repoTop(cwd), join(from, file)];
  return baseFile(at[0], ref, at[1]).text;
}

/** What the TypeScript debt is judged on, as it is before any command runs. */
function captureDebt(cwd, ref, moved, tip, commit) {
  const layout = debtLayout(cwd, ref, moved);
  const copies = Object.fromEntries(
    TS_BASELINES.map(([file]) => [
      file,
      {
        tree: workingCopy(cwd, file, true),
        head: commit ? committedCopy(cwd, commit, file) : null,
      },
    ]),
  );
  const file = "eslint-suppressions.json";
  const texts = [
    copies[file].tree.text,
    copies[file].head?.text,
    baseBaseline(cwd, ref, layout.from, file),
    baseBaseline(cwd, tip, layout.from, file),
  ];
  const paths = [...new Set(texts.flatMap(namedIn))];
  return { ...layout, copies, files: filesSince(cwd, ref, layout.from, paths) };
}

/** The files a suppression file names; none when it is not an object, which the judgement itself reports. */
function namedIn(text) {
  try {
    return Object.keys(JSON.parse(text));
  } catch {
    return [];
  }
}

/**
 * The verdicts of the TypeScript baselines that exist here or at the base, or null when there is none. Once the base
 * records either file, one it lacks counts as empty: adding it would otherwise set any bar. With `captured`, the copies
 * taken before the commands are judged; without, the ones there now.
 */
function typescriptDebt(cwd, ref, moved, tip, tipName, commit, trackedFiles, captured = null) {
  const { from, recorded } = captured ?? debtLayout(cwd, ref, moved);
  // A base that could not be read is kept too: the change may have deleted the file. With no base at all, there is
  // nothing to say about a file that is not here.
  const verdicts = TS_BASELINES.map(([file, toCounts]) =>
    judgeBaseline(cwd, ref, `--baseline ${file}`, from, tip, commit, {
      toCounts,
      ifAbsent: recorded ? "{}" : null,
      checkFirst: true,
      keyedByFile: file === "eslint-suppressions.json",
      trackedFiles,
      tipName,
      copies: captured?.copies[file],
      files: captured?.files,
    }),
  ).filter((v) => v.text !== null || v.fail || (ref && v.unknown));
  if (!verdicts.length) return null;
  return Object.fromEntries(
    ["fail", "unknown", "note", "behind"].map((key) => [
      key,
      verdicts.flatMap((v) => v[key] ?? []).join("; "),
    ]),
  );
}

/** Two verdicts on the TypeScript debt, on the earlier copies and the current ones: whatever either found stands. */
function eitherDebt(before, now) {
  if (!before || !now) return before ?? now;
  return Object.fromEntries(Object.keys(before).map((key) => [key, before[key] || now[key]]));
}

/** A ratchet command reads the baseline long after it was judged, with the tools run in between: hand it a copy. */
function holdBaseline(commands, { file, text }, cleanups) {
  const dir = mkdtempSync(join(tmpdir(), "check-baseline-"));
  cleanups.push(dir);
  const held = join(dir, basename(file));
  if (text !== null) writeFileSync(held, text);
  return commands.map((c) => ({
    ...c,
    text: c.text.replaceAll(`--baseline ${file}`, `--baseline ${shellQuote(held)}`),
  }));
}

// ---------------------------------------------------------------------- limits

// Built-in fallbacks for a repository that has no org limits file (or an older one). Each is a copy of the org file's
// value, and a test pins it to that file whenever the file can be read. The comment table has no fallback: without it
// no language is known and every non-blank line counts as source (the conservative reading).
// BEGIN copied from limits.json by test/refresh.mjs
export const DEFAULT_SOURCE_LIMIT = 600;
export const DEFAULT_TOTAL_LIMIT = 2000;
export const DEFAULT_MAX_FILES = null;
export const DEFAULT_MAX_AGE_DAYS = 2;
export const DEFAULT_MAX_CLASSIFY = 1000000;
export const DEFAULT_EXCLUDE = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
  "go.sum",
  "Gemfile.lock",
  "composer.lock",
  "deno.lock",
  "flake.lock",
  "/dist/",
  "/build/",
  "/coverage/",
  ".next/",
  ".astro/",
  "__snapshots__/",
  "*.map",
  "*.snap",
  "*.pb.go",
  "*_pb2.py",
  "worker-configuration.d.ts",
  "/vendor/",
  "/e2e/vendor/",
  "node_modules/",
  "/third_party/",
];
export const DEFAULT_NON_SOURCE = {
  tests: [
    "tests/",
    "test/",
    "__tests__/",
    "spec/",
    "specs/",
    "e2e/",
    "cypress/",
    "*.test.*",
    "*.spec.*",
    "*.e2e-spec.*",
    "*.cy.*",
    "test_*.py",
    "*_test.py",
    "*_test.go",
    "*_test.rs",
    "conftest.py",
  ],
  fixtures: [
    "fixtures/",
    "__fixtures__/",
    "testdata/",
    "test-data/",
    "*.fixture.*",
    "*.fixtures.*",
  ],
  snapshots: ["__snapshots__/", "*.snap", "*.snapshot"],
  docs: ["docs/", "*.md", "*.mdx", "*.rst", "*.txt", "*.adoc"],
  generated: ["*.pb.go", "*_pb2.py", "worker-configuration.d.ts"],
  lockfiles: [
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "Cargo.lock",
    "uv.lock",
    "poetry.lock",
    "Pipfile.lock",
    "go.sum",
    "Gemfile.lock",
    "composer.lock",
    "deno.lock",
    "flake.lock",
  ],
};
export const DEFAULT_NON_SOURCE_CODE_GROUPS = ["snapshots", "generated", "lockfiles"];
export const DEFAULT_SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".astro",
  ".vue",
  ".svelte",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".kts",
  ".rb",
  ".php",
];
export const DEFAULT_GENERATED_BY_MARKER = ["*.generated.*", "*.gen.*"];
// END copied from limits.json
const REPO_POLICY = ".github/pr-policy.json";
const LIMITS_FILE = "standards/pr-policy/limits.json";
const BINARY_SNIFF_BYTES = 8000;
const DOC_EXT = /\.(md|mdx|rst|txt|adoc)$/i;
// A test is a test-named file, or a file in a test directory at the repository root. A directory name deeper in the
// tree does not make code a test (src/tests/prod.ts is source). The same two patterns as the pull request policy.
const TEST_DIR = /^(tests?|__tests__|spec|specs|e2e|cypress)\//i;
const TEST_NAME =
  /(^|\/)[^/]*\.(test|spec|e2e-spec|cy)\.[^/]+$|(^|\/)test_[^/]*\.py$|(^|\/)[^/]*_test\.(py|go|rs)$|(^|\/)tests\.py$|(^|\/)conftest\.py$/i;
export const isTest = (p) => (TEST_DIR.test(p) || TEST_NAME.test(p)) && !DOC_EXT.test(p);
// A file is generated when its name is in generated_by_marker AND its first lines carry a generator's marker.
const GENERATED_MARKER = /code generated|@generated|auto-?generated|do not edit/i;
const MARKER_LINES = 20;
const saysGenerated = (buf) =>
  GENERATED_MARKER.test(
    buf.subarray(0, BINARY_SNIFF_BYTES).toString("utf8").split("\n", MARKER_LINES).join("\n"),
  );
// What a repository's .github/pr-policy.json may set, by type; the same table as the pull request policy.
const CONFIG_TYPES = {
  max_changed_lines: "int",
  max_source_lines: "int",
  max_changed_files: "int",
  max_branch_age_days: "number",
  coverage_floor: "number|null",
};
const TIGHTEN_ONLY = [
  "max_changed_lines",
  "max_source_lines",
  "max_changed_files",
  "max_branch_age_days",
];
const IGNORED_KEYS = [
  "trunk",
  "require_test_change",
  "tdd_evidence",
  "exempt_authors",
  "extra_exclude",
];
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const typeOk = (kind, v) =>
  kind === "int" ? Number.isInteger(v) : kind === "number" ? isNum(v) : v === null || isNum(v);

/** The same small gitignore-style glob as the pull request policy: `dir/` matches a directory anywhere (and what is
 * below it, not a file of that name), a pattern with a slash (or a leading one) is anchored at the root, `*` stays in
 * one segment, `**` + `/` is zero or more whole directories and `**` otherwise crosses segments. */
export function globToRe(pattern) {
  const isDir = pattern.endsWith("/");
  const body = pattern.replace(/\/+$/, "").replace(/^\/+/, "");
  const anchored = body.includes("/") || pattern.startsWith("/");
  let out = "";
  for (let i = 0; i < body.length; ) {
    if (body.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 3;
    } else if (body.startsWith("**", i)) {
      out += ".*";
      i += 2;
    } else if (body[i] === "*") {
      out += "[^/]*";
      i++;
    } else if (body[i] === "?") {
      out += "[^/]";
      i++;
    } else {
      out += body[i].replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  return new RegExp(`${anchored ? "^" : "(?:^|.*/)"}${out}${isDir ? "/.+$" : "$"}`, "s");
}
const excluded = (path, res) => res.some((re) => re.test(path));
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

export const SPEC_FLAGS = [
  "regex_literals",
  "raw_strings",
  "heredoc",
  "template_interpolation",
  "unsure_open_quotes",
];
export const SPEC_LISTS = [
  "extensions",
  "line",
  "quotes",
  "multiline_quotes",
  "char_literal",
  "source_first_line",
  "jsx_extensions",
  "unsure_patterns",
];
/**
 * A Python regular expression of the limits file, matched at one position. Python's \w and \d are Unicode; anything not
 * known to mean the same in both languages is refused, never guessed, so the limits file reads as unusable instead.
 */
function pythonRegex(source) {
  let out = "";
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") {
      const e = source[++i] ?? "";
      if (e === "w") out += inClass ? "\\p{L}\\p{N}_" : "[\\p{L}\\p{N}_]";
      else if (e === "d") out += "\\p{Nd}";
      else if (e === "s") out += "\\s";
      else if (/[\^$\\.*+?()[\]{}|/]/.test(e) || (e === "-" && inClass)) out += `\\${e}`;
      else if (/[^A-Za-z0-9]/.test(e)) out += e;
      else throw new Error(`unsupported escape \\${e}`);
      continue;
    }
    if (c === "[" && !inClass) {
      inClass = true;
      if (/^\[\^?\]/.test(source.slice(i))) throw new Error("unsupported ] at the start of a set");
    } else if (c === "]") inClass = false;
    out += c;
  }
  return new RegExp(out, "uy");
}
/** extension -> comment syntax, from the `comment_syntax` table of limits.json (the only place it is stated). */
export function buildCommentTable(limits) {
  const table = limits.comment_syntax;
  if (table === undefined || table === null) return new Map();
  if (typeof table !== "object" || Array.isArray(table))
    throw new Error("comment_syntax is not an object");
  const byExt = new Map();
  for (const [name, spec] of Object.entries(table)) {
    if (name.startsWith("_")) continue;
    if (spec === null || typeof spec !== "object" || Array.isArray(spec))
      throw new Error(`comment_syntax.${name.slice(0, 40)} is not an object`);
    for (const k of Object.keys(spec))
      if (![...SPEC_LISTS, ...SPEC_FLAGS, "block", "nested_block"].includes(k))
        throw new Error(`comment_syntax.${name.slice(0, 40)} has an unknown key ${k.slice(0, 40)}`);
    const norm = {};
    for (const k of SPEC_LISTS) {
      const v = spec[k] ?? [];
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x))
        throw new Error(
          `comment_syntax.${name.slice(0, 40)}.${k} must be a list of non-empty strings`,
        );
      norm[k] = v;
    }
    if (!norm.extensions.length || !norm.extensions.every((e) => e.startsWith(".")))
      throw new Error(`comment_syntax.${name.slice(0, 40)}.extensions is invalid`);
    const block = spec.block ?? [];
    if (
      !Array.isArray(block) ||
      !block.every(
        (b) => Array.isArray(b) && b.length === 2 && b.every((x) => typeof x === "string" && x),
      )
    )
      throw new Error(`comment_syntax.${name.slice(0, 40)}.block must be [open, close] pairs`);
    norm.block = block;
    const nested = spec.nested_block ?? false;
    if (typeof nested !== "boolean")
      throw new Error(`comment_syntax.${name.slice(0, 40)}.nested_block must be true or false`);
    norm.nested_block = nested;
    for (const k of SPEC_FLAGS) {
      const v = spec[k] ?? false;
      if (typeof v !== "boolean")
        throw new Error(`comment_syntax.${name.slice(0, 40)}.${k} must be true or false`);
      norm[k] = v;
    }
    norm.multiline_quotes = [...norm.multiline_quotes].sort((a, b) => b.length - a.length);
    try {
      norm.unsure_patterns = norm.unsure_patterns.map(pythonRegex);
    } catch (e) {
      throw new Error(`comment_syntax.${name.slice(0, 40)}.unsure_patterns: ${e.message}`);
    }
    for (const e of norm.extensions)
      byExt.set(e.toLowerCase(), { ...norm, jsx: norm.jsx_extensions.includes(e) });
  }
  return byExt;
}

const CHAR_LITERAL = /'(?:\\[^']+|[^'\\])'/uy;
const RAW_OPEN = /b?r(#*)"/y; // r"..", r#".."#, and the byte forms br"..", br#".."#
const HEREDOC = /<<(-?)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/y;
const JSX_TAG = /<[A-Za-z_$>]/y;
// What Python's str.isspace() accepts: JavaScript's \s differs on a few control characters and the byte-order mark.
const SPACE = new Set(
  "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000",
);
const isBlank = (line) => {
  for (const c of line) if (!SPACE.has(c)) return false;
  return true;
};
const REGEX_PRECEDERS = new Set("(,=:[!&|?{};+-*%<>~^");
const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "void",
  "yield",
  "await",
  "throw",
  "new",
  "delete",
  "instanceof",
]);
const at = (re, line, i) => {
  re.lastIndex = i;
  return re.exec(line);
};

/** Whether a slash here starts a regex literal: after an operator or keyword, not after a value. */
function regexAllowed(tail) {
  if (!tail || REGEX_PRECEDERS.has(tail[tail.length - 1])) return true;
  const word = /([A-Za-z_]+)$/.exec(tail);
  return Boolean(word && REGEX_KEYWORDS.has(word[1]));
}
/** Index just past the regex literal that starts at line[i], or null if it does not close on this line. */
function regexEnd(line, i) {
  let inClass = false;
  for (let j = i + 1; j < line.length; j++) {
    const c = line[j];
    if (c === "\\") j++;
    else if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") inClass = true;
    else if (c === "/") return j + 1;
  }
  return null;
}

/**
 * 'blank', 'comment' or 'source' for every line of a file: a port of classify_text in the pull request policy, and a
 * test runs both on the same text. Blank is whitespace only; comment is a line with a comment and no code;
 * everything else is source (code with a trailing comment, a line inside a string, regex literal, heredoc or raw
 * string, any line of a language the table does not know). It fails conservative: a block comment or string still open
 * at the end of the file, a block opened after code on its line, the first JSX tag and, where the table says so, a
 * string that runs past its line or an unsure pattern all make the rest of the file source.
 */
export function classifyText(text, spec) {
  const lines = text.split("\n").map((l) => l.replace(/\r+$/, ""));
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const kinds = [];
  let state = null; // { block, opener, closer, depth, start } | { str, start, escapes } | { heredoc, dash, start }
  let tail = ""; // recent code characters, across lines, for the regex decision
  let uncertainFrom = null;
  // Where each delimiter next occurs in the current line, so a deeply nested comment does not rescan the rest of it.
  let found = new Map();
  const next = (line, delimiter, from) => {
    let at = found.get(delimiter);
    if (at === undefined || (at !== -1 && at < from)) {
      at = line.indexOf(delimiter, from);
      found.set(delimiter, at);
    }
    return at;
  };
  const templates = []; // open `${` interpolations: { depth of braces, line the template started on }
  for (let no = 0; no < lines.length; no++) {
    const line = lines[no];
    found = new Map();
    if (isBlank(line)) {
      kinds.push("blank");
      continue;
    }
    if (!spec) {
      kinds.push("source");
      continue;
    }
    if (no === 0 && spec.source_first_line.some((p) => line.startsWith(p))) {
      kinds.push("source");
      continue;
    }
    let hasCode = false,
      hasComment = false;
    let i = 0;
    const n = line.length;
    while (i < n) {
      if (state?.block) {
        const { opener, closer, depth } = state;
        hasComment = true;
        const j = next(line, closer, i);
        const k = spec.nested_block ? next(line, opener, i) : -1;
        if (k !== -1 && (j === -1 || k < j)) {
          state = { ...state, depth: depth + 1 };
          i = k + opener.length;
        } else if (j !== -1) {
          i = j + closer.length;
          state = depth <= 1 ? null : { ...state, depth: depth - 1 };
        } else i = n;
        continue;
      }
      if (state && state.str !== undefined) {
        // inside a string that spans lines
        const { str, start, escapes } = state;
        hasCode = true;
        while (i < n) {
          if (escapes && line[i] === "\\") i += 2;
          else if (line.startsWith(str, i)) {
            i += str.length;
            state = null;
            break;
          } else if (spec.template_interpolation && str === "`" && line.startsWith("${", i)) {
            templates.push({ depth: 0, start });
            i += 2;
            state = null;
            tail = "{";
            break;
          } else i++;
        }
        if (state) i = n;
        else if (!/["{]$/.test(tail)) tail += '"';
        continue;
      }
      if (state) {
        // heredoc: every body line is data, and the terminator line is code
        hasCode = true;
        if ((state.dash ? line.replace(/^\t+/, "") : line) === state.heredoc) state = null;
        i = n;
        continue;
      }
      const ch = line[i];
      if (SPACE.has(ch)) {
        i++;
        continue;
      }
      if (spec.line.some((p) => line.startsWith(p, i))) {
        hasComment = true;
        break;
      }
      const pair = spec.block.find((b) => line.startsWith(b[0], i));
      if (pair) {
        hasComment = true;
        if (hasCode && uncertainFrom === null) uncertainFrom = no; // opened after code: not sure what follows is code
        state = { block: true, opener: pair[0], closer: pair[1], depth: 1, start: no };
        i += pair[0].length;
        continue;
      }
      if (
        uncertainFrom === null &&
        (spec.unsure_patterns.some((p) => at(p, line, i)) ||
          (spec.jsx && regexAllowed(tail) && at(JSX_TAG, line, i)))
      )
        uncertainFrom = no;
      if (templates.length && (ch === "{" || ch === "}")) {
        const open = templates[templates.length - 1];
        if (ch === "}" && open.depth === 0) {
          hasCode = true;
          state = { str: "`", start: templates.pop().start, escapes: true };
          tail = "";
          i++;
          continue;
        }
        open.depth += ch === "{" ? 1 : -1;
      }
      if (spec.regex_literals && ch === "/" && regexAllowed(tail)) {
        const end = regexEnd(line, i);
        if (end !== null) {
          hasCode = true;
          tail += '"';
          i = end;
          continue;
        }
      }
      if (
        spec.raw_strings &&
        (ch === "r" || ch === "b") &&
        !(i && /[\p{L}\p{N}_]/u.test(line[i - 1]))
      ) {
        const m = at(RAW_OPEN, line, i);
        if (m) {
          hasCode = true;
          tail += '"';
          state = { str: `"${m[1]}`, start: no, escapes: false };
          i += m[0].length;
          continue;
        }
      }
      if (spec.heredoc && line.startsWith("<<", i)) {
        const m = at(HEREDOC, line, i);
        if (m) {
          hasCode = true;
          tail += "x";
          state = { heredoc: m[3], dash: m[1] === "-", start: no };
          i += m[0].length;
          continue;
        }
      }
      const delim = spec.multiline_quotes.find((d) => line.startsWith(d, i));
      if (delim !== undefined) {
        hasCode = true;
        state = { str: delim, start: no, escapes: true };
        i += delim.length;
        continue;
      }
      hasCode = true;
      if (spec.quotes.includes(ch)) {
        i++;
        while (i < n && line[i] !== ch) i += line[i] === "\\" ? 2 : 1;
        // A backslash at the end of the line: the string goes on.
        if (i > n) state = { str: ch, start: no, escapes: true };
        else if (i === n && spec.unsure_open_quotes && uncertainFrom === null) uncertainFrom = no;
        i++;
        tail += '"';
      } else if (spec.char_literal.includes(ch)) {
        const m = at(CHAR_LITERAL, line, i);
        if (m) {
          i += m[0].length;
          tail += "x";
        } else {
          i++;
          tail += ch;
        }
      } else {
        i++;
        tail += ch;
      }
      tail = tail.slice(-40);
    }
    kinds.push(hasCode ? "source" : hasComment ? "comment" : "source");
  }
  if (state || templates.length) {
    const { start } = templates[0] ?? state;
    uncertainFrom = uncertainFrom === null ? start : Math.min(uncertainFrom, start);
  }
  if (uncertainFrom !== null)
    for (let k = uncertainFrom; k < kinds.length; k++)
      if (kinds[k] !== "blank") kinds[k] = "source";
  return kinds;
}

// A blob or a file as bytes (git's output is not text).
function gitBytes(cwd, args, input = "") {
  const r = spawnSync("git", args, { cwd, input, maxBuffer: GIT_MAX_BYTES, env: gitEnv() });
  return r.error || r.status !== 0 ? null : r.stdout;
}
const kindsOf = (buf, spec, maxBytes) => {
  if (buf === null || buf.length > maxBytes) return null;
  try {
    return classifyText(new TextDecoder("utf-8", { fatal: true }).decode(buf), spec);
  } catch {
    return null;
  }
};

/**
 * The size limits and globs, the way the pull request policy reads them. The org file (`max_source_lines`,
 * `max_changed_lines` as the TOTAL ceiling, `max_changed_files`, `exclude` and `non_source` as objects of glob lists,
 * `non_source_code_groups`, `source_extensions`, `max_classify_bytes`, the `comment_syntax` table) first; a missing key
 * falls back to the built-in default and an explicit null means no limit. Then the repository's .github/pr-policy.json,
 * read from the BASE commit so a pull request cannot loosen the bar it is judged by (the working tree when there is no
 * base): it may only tighten the four limits (a bigger value is ignored); it cannot exclude files. An unknown key or a wrong type makes the file unreadable and it is ignored.
 *
 * The org file comes from standards/pr-policy/limits.json next to this script, unless that copy lies inside the checked
 * repository: there it is the pull request's own, so the BASE commit's copy is read instead (the built-in defaults if
 * the base has none).
 */
export function loadLimits(cwd, scriptDir = dirname(fileURLToPath(import.meta.url)), base = null) {
  const L = {
    sourceLimit: DEFAULT_SOURCE_LIMIT,
    totalLimit: DEFAULT_TOTAL_LIMIT,
    filesLimit: DEFAULT_MAX_FILES,
    ageDays: DEFAULT_MAX_AGE_DAYS,
    exclude: DEFAULT_EXCLUDE,
    nonSource: DEFAULT_NON_SOURCE,
    codeGroups: DEFAULT_NON_SOURCE_CODE_GROUPS,
    exts: DEFAULT_SOURCE_EXTENSIONS,
    maxBytes: DEFAULT_MAX_CLASSIFY,
    markers: DEFAULT_GENERATED_BY_MARKER,
    table: new Map(),
  };
  const orgInt = (j, k) => {
    if (k in j && j[k] !== null && !(Number.isInteger(j[k]) && j[k] > 0))
      throw new Error(`bad ${k}`);
  };
  const adjacent = join(scriptDir, "..", "pr-policy", "limits.json");
  let limitsText = null;
  if (existsSync(adjacent)) {
    const own = insideRepo(cwd, adjacent);
    limitsText =
      own === null ? readFileSync(adjacent, "utf8") : base ? readFromRef(cwd, base, own) : null;
  } else if (base) limitsText = readFromRef(cwd, base, LIMITS_FILE);
  let source = "default";
  if (limitsText !== null) {
    try {
      const j = JSON.parse(limitsText);
      if (j === null || typeof j !== "object" || Array.isArray(j)) throw new Error("not an object");
      for (const k of ["max_source_lines", "max_changed_lines", "max_changed_files"]) orgInt(j, k);
      if (
        "max_branch_age_days" in j &&
        j.max_branch_age_days !== null &&
        !(isNum(j.max_branch_age_days) && j.max_branch_age_days > 0)
      )
        throw new Error("bad max_branch_age_days");
      const next = { ...L };
      const lim = (k) => (Number.isInteger(j[k]) && j[k] > 0 ? j[k] : null);
      if ("max_source_lines" in j) next.sourceLimit = lim("max_source_lines");
      if ("max_changed_lines" in j) next.totalLimit = lim("max_changed_lines");
      if ("max_changed_files" in j) next.filesLimit = lim("max_changed_files");
      if ("max_branch_age_days" in j) next.ageDays = j.max_branch_age_days;
      if ("exclude" in j)
        next.exclude = Array.isArray(j.exclude)
          ? strings(j.exclude)
          : Object.values(j.exclude || {}).flatMap(strings);
      if ("non_source" in j)
        next.nonSource = Array.isArray(j.non_source)
          ? { all: strings(j.non_source) }
          : Object.fromEntries(Object.entries(j.non_source || {}).map(([g, v]) => [g, strings(v)]));
      if ("non_source_code_groups" in j)
        next.codeGroups = Array.isArray(j.non_source_code_groups)
          ? strings(j.non_source_code_groups)
          : [];
      if (Array.isArray(j.non_source)) next.codeGroups = [...next.codeGroups, "all"]; // an older flat list: every glob applies to any file
      if ("source_extensions" in j) {
        if (!Array.isArray(j.source_extensions)) throw new Error("bad source_extensions");
        next.exts = strings(j.source_extensions).map((e) => e.toLowerCase());
      }
      if ("max_classify_bytes" in j) {
        if (!Number.isInteger(j.max_classify_bytes) || j.max_classify_bytes < 0)
          throw new Error("bad max_classify_bytes");
        next.maxBytes = j.max_classify_bytes;
      }
      if ("generated_by_marker" in j) next.markers = strings(j.generated_by_marker);
      next.table = buildCommentTable(j);
      Object.assign(L, next);
      source = "file";
    } catch {
      source = "unreadable";
    }
  }
  // The repository's own file, from the base commit.
  let override = null;
  const org = {
    sourceLimit: L.sourceLimit,
    totalLimit: L.totalLimit,
    filesLimit: L.filesLimit,
    ageDays: L.ageDays,
  };
  const notes = [];
  try {
    let text = null;
    const local = join(repoTop(cwd), REPO_POLICY);
    if (base) text = readFromRef(cwd, base, REPO_POLICY);
    else if (existsSync(local)) text = readFileSync(local, "utf8");
    if (text !== null) {
      const r = JSON.parse(text);
      if (r === null || typeof r !== "object" || Array.isArray(r)) throw new Error("not an object");
      for (const [k, v] of Object.entries(r)) {
        if (k === "extra_exclude")
          notes.push("extra_exclude is ignored: a repository may not hide files");
        if (k.startsWith("_") || IGNORED_KEYS.includes(k)) continue;
        const kind = CONFIG_TYPES[k];
        if (!kind || typeof v === "boolean" || !typeOk(kind, v))
          throw new Error(`bad ${k.slice(0, 40)}`);
        if (k === "coverage_floor" && v !== null && !(v >= 0 && v <= 100))
          throw new Error("bad coverage_floor");
      }
      const target = {
        max_source_lines: "sourceLimit",
        max_changed_lines: "totalLimit",
        max_changed_files: "filesLimit",
        max_branch_age_days: "ageDays",
      };
      for (const k of TIGHTEN_ONLY) {
        const v = r[k];
        if (v === undefined) continue;
        const cur = L[target[k]];
        if (!(v > 0)) notes.push(`${k} is not above 0; ignored`);
        else if (cur !== null && v > cur)
          notes.push(`${k} above the org limit; the org value applies`);
        else L[target[k]] = v;
      }
      override = "applied";
    }
  } catch {
    override = "unreadable";
    Object.assign(L, org);
  }
  return {
    sourceLimit: L.sourceLimit,
    totalLimit: L.totalLimit,
    filesLimit: L.filesLimit,
    ageDays: L.ageDays,
    exclude: L.exclude.map(globToRe),
    markers: L.markers.map(globToRe),
    groups: Object.entries(L.nonSource).map(([name, globs]) => ({
      name,
      code: L.codeGroups.includes(name),
      res: globs.map(globToRe),
    })),
    exts: L.exts,
    maxBytes: L.maxBytes,
    table: L.table,
    source,
    override,
    notes,
  };
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_FLAGS = ["--no-color", "--text", "--no-textconv", "--no-ext-diff"];
/** The name in a "--- a/x" or "+++ b/x" line; git quotes one that holds a control character, a quote or a backslash. */
function patchName(raw) {
  if (!raw.startsWith('"')) return raw.replace(/\t$/, "").slice(2);
  const esc = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
  const bytes = [];
  const body = Buffer.from(raw.slice(1, raw.lastIndexOf('"')), "utf8");
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== 92) {
      bytes.push(body[i]);
      continue;
    }
    const octal = /^[0-7]{3}/.exec(body.toString("latin1", i + 1, i + 4));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else {
      i++;
      bytes.push(esc[String.fromCharCode(body[i])] ?? body[i]);
    }
  }
  return Buffer.from(bytes).toString("utf8").slice(2);
}

/**
 * new path (the old one of a deleted file) -> its hunks as [old start, old count, new start, new count], from one
 * zero-context text diff of the merge base against the working tree. One git run for the whole diff: the alarm runs after every agent turn.
 */
function allHunks(top, mb, ignoreSpace) {
  const r = git(
    top,
    "-c",
    "core.quotePath=false",
    "diff",
    ...DIFF_FLAGS,
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "-U0",
    ...(ignoreSpace ? ["-w"] : []),
    "-M",
    mb,
    "--",
  );
  if (r.status !== 0) throw new Error("git diff failed");
  const byPath = new Map();
  let old = null,
    cur = null,
    body = 0;
  for (const ln of r.stdout.split("\n")) {
    if (body > 0) {
      if (!ln.startsWith("\\")) body--;
      continue;
    } // a hunk's own lines, whatever they look like
    if (ln.startsWith("diff --git ")) {
      old = null;
      cur = null;
    } else if (!cur && ln.startsWith("--- "))
      old = ln === "--- /dev/null" ? null : patchName(ln.slice(4));
    else if (!cur && ln.startsWith("+++ ")) {
      // A type change is two sections for one path: the old file deleted, then the new one added.
      const name = ln === "+++ /dev/null" ? old : patchName(ln.slice(4));
      cur = byPath.get(name) ?? [];
      byPath.set(name, cur);
    } else {
      const m = HUNK.exec(ln);
      if (!m || !cur) continue;
      const h = [
        Number(m[1]),
        m[2] === undefined ? 1 : Number(m[2]),
        Number(m[3]),
        m[4] === undefined ? 1 : Number(m[4]),
      ];
      cur.push(h);
      body = h[1] + h[3];
    }
  }
  return byPath;
}

/** Files at a commit as bytes, from one git run; a name with a line break, which that run cannot take, is read on its own. */
function blobsAt(top, ref, paths) {
  const found = new Map();
  const odd = paths.filter((p) => p.includes("\n"));
  const ask = paths.filter((p) => !p.includes("\n"));
  for (const p of odd) found.set(p, gitBytes(top, ["show", `${ref}:${p}`]));
  if (!ask.length) return found;
  const out = gitBytes(top, ["cat-file", "--batch"], ask.map((p) => `${ref}:${p}\n`).join(""));
  if (out === null) throw new Error("git cat-file failed");
  let i = 0;
  for (const p of ask) {
    const nl = out.indexOf(10, i);
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(out.toString("utf8", i, nl));
    i = nl + 1;
    if (!m) {
      found.set(p, null);
      continue;
    }
    const end = i + Number(m[2]);
    found.set(p, m[1] === "blob" ? out.subarray(i, end) : null);
    i = end + 1;
  }
  return found;
}

const isUtf8 = (buf) => {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
};
/** A NUL byte near the start of bytes that are not UTF-8 text. */
const isBinary = (buf) => buf.subarray(0, BINARY_SNIFF_BYTES).includes(0) && !isUtf8(buf);

/** The extension as Python's os.path.splitext gives it: a name that only starts with dots has none. */
export const extensionOf = (path) =>
  (/\.[^.]*$/.exec(path.slice(path.lastIndexOf("/") + 1).replace(/^\.+/, "")) || [
    "",
  ])[0].toLowerCase();

/** The size picture of the work in progress: the merge base against the working tree, plus untracked files. */
export function measureSize(cwd, base, lim) {
  const top = repoTop(cwd);
  const mb = mergeBase(top, base) || "HEAD"; // no base: the uncommitted work only, and the caller says so
  const isCode = (p) => lim.exts.some((e) => p.toLowerCase().endsWith(e));
  const isExcluded = (p) => excluded(p, lim.exclude);
  const nonSource = (p) => {
    const code = isCode(p);
    return lim.groups.some((g) => (g.code || !code) && excluded(p, g.res));
  };
  const readHead = (p) => {
    try {
      return readFileSync(join(top, p));
    } catch {
      return null;
    }
  };
  const blobs = new Map();
  const load = (paths) => {
    for (const [p, b] of blobsAt(
      top,
      mb,
      [...new Set(paths)].filter((p) => !blobs.has(p)),
    ))
      blobs.set(p, b);
  };
  const readBase = (p) => blobs.get(p) ?? null;
  const rows = []; // { path, old, n, dash, fresh }
  const stat = git(top, "diff", ...DIFF_FLAGS, "--numstat", "-z", "-M", mb, "--");
  if (stat.status !== 0) throw new Error("git diff failed");
  const parts = stat.stdout.split("\0");
  for (let i = 0; i < parts.length && parts[i]; ) {
    const m = /^([^\t]*)\t([^\t]*)\t(.*)$/s.exec(parts[i]);
    if (!m) {
      i++;
      continue;
    }
    let path = m[3],
      old = m[3];
    if (path === "") {
      old = parts[i + 1];
      path = parts[i + 2];
      i += 3;
    } else i++;
    const dash = m[1] === "-" || m[2] === "-";
    rows.push({ path, old, n: dash ? 0 : Number(m[1]) + Number(m[2]), dash, fresh: false });
  }
  for (const f of git(top, "ls-files", "--others", "--exclude-standard", "-z")
    .stdout.split("\0")
    .filter(Boolean)) {
    const buf = readHead(f);
    if (buf === null) continue;
    const n =
      buf.length === 0
        ? 0
        : buf.toString("utf8").split("\n").length - (buf[buf.length - 1] === 10 ? 1 : 0);
    rows.push({
      path: f,
      old: f,
      n,
      dash: false,
      fresh: true,
      binary: !isCode(f) && isBinary(buf),
    });
  }
  const generated = (p) => {
    if (!excluded(p, lim.markers)) return false;
    const buf = readHead(p) ?? readBase(p);
    return buf !== null && saysGenerated(buf);
  };
  load(
    rows
      .filter(
        (row) => !row.fresh && excluded(row.path, lim.markers) && !existsSync(join(top, row.path)),
      )
      .map((row) => row.path),
  );
  load(
    rows
      .filter((row) => row.dash && !isCode(row.path) && !isExcluded(row.path))
      .map((row) => row.old),
  );
  let every = null; // the diff with whitespace changes in it, read only when a file needs it
  const linesFound = (row) => {
    every ??= allHunks(top, mb, false);
    return (every.get(row.path) || []).reduce((s, h) => s + h[1] + h[3], 0);
  };
  const kept = [],
    binary = new Set();
  for (const row of rows) {
    if (isExcluded(row.path) || generated(row.path)) continue;
    if (row.dash) {
      // git also prints "-" for text a -diff attribute hides, or that holds a NUL: only a non-code file with a NUL
      // that is not UTF-8 is binary and costs nothing.
      const sides = isCode(row.path)
        ? []
        : [readHead(row.path), row.old ? readBase(row.old) : null];
      if (sides.some((b) => b && isBinary(b))) {
        row.n = 0;
        binary.add(row.path);
      } else row.n = linesFound(row);
    } else if (row.binary) {
      row.n = 0;
      binary.add(row.path);
    }
    kept.push(row);
  }
  const total = kept.reduce((s, r) => s + r.n, 0);
  const counts = { source: 0, comment: 0, blank: 0 };
  const judged = kept.filter(
    (row) => !binary.has(row.path) && !isTest(row.path) && !nonSource(row.path),
  );
  const spaced = judged.some((row) => !row.fresh) ? allHunks(top, mb, true) : new Map();
  load(
    judged
      .filter((row) => (spaced.get(row.path) || []).some((h) => h[1] > 0))
      .map((row) => row.old),
  );
  for (const row of judged) {
    const spec = lim.table.get(extensionOf(row.path)) || null;
    let added, removed;
    if (row.fresh) {
      added = Array.from({ length: row.n }, (_, i) => i + 1);
      removed = [];
    } else {
      const found = spaced.get(row.path) || [];
      if (!found.length && linesFound(row) !== row.n) {
        counts.source += row.n; // not merely whitespace: its lines were not found
        continue;
      }
      added = found.flatMap(([, , c, d]) => Array.from({ length: d }, (_, i) => c + i));
      removed = found.flatMap(([a, b]) => Array.from({ length: b }, (_, i) => a + i));
    }
    for (const [lines, getBuf] of [
      [added, () => readHead(row.path)],
      [removed, () => readBase(row.old)],
    ]) {
      if (!lines.length) continue;
      const kinds = kindsOf(getBuf(), spec, lim.maxBytes);
      for (const ln of lines)
        counts[kinds && ln > 0 && ln <= kinds.length ? kinds[ln - 1] : "source"]++;
    }
  }
  return {
    total,
    source: counts.source,
    comment: counts.comment,
    blank: counts.blank,
    files: kept.length,
  };
}

export function sizeAlarm(cwd, baseArg, env = process.env) {
  try {
    if (!isRepo(cwd)) return "size-alarm: skipped (not a git repository)";
    const base = resolveBase(cwd, baseArg, env);
    const lim = loadLimits(cwd, undefined, base);
    const { total, source, comment, blank, files } = measureSize(cwd, base, lim);
    const notes = [
      lim.source === "unreadable" ? "limits.json unreadable; default limits" : "",
      lim.override === "unreadable" ? `${REPO_POLICY} unreadable; ignored` : "",
      ...lim.notes,
      !base
        ? "no base ref; uncommitted work only"
        : mergeBase(cwd, base)
          ? ""
          : `no merge base with ${base}; uncommitted work only`,
    ].filter(Boolean);
    const note = notes.length ? ` (${notes.join("; ")})` : "";
    const skipped =
      comment + blank ? `; ${comment} comment and ${blank} blank lines not counted` : "";
    const pct = (n, l) => Math.round((n / l) * 100);
    const src =
      lim.sourceLimit === null
        ? `${source} source lines (no source limit)`
        : `${source}/${lim.sourceLimit} source lines (${pct(source, lim.sourceLimit)}%)`;
    const tot =
      lim.totalLimit === null
        ? `${total} total (no total limit)`
        : `${total}/${lim.totalLimit} total (${pct(total, lim.totalLimit)}%)`;
    const fil = lim.filesLimit === null ? "" : `, ${files}/${lim.filesLimit} files`;
    const pairs = [
      [source, lim.sourceLimit],
      [total, lim.totalLimit],
      [files, lim.filesLimit],
    ].filter(([, l]) => l !== null);
    const body = `${src}, ${tot}${fil}`;
    if (!pairs.length)
      return `size-alarm: no limit configured, ${source} source lines, ${total} total changed lines${skipped}${note}`;
    if (pairs.some(([n, l]) => n > l))
      return `size-alarm: OVER ${body} - split the pull request${skipped}${note}`;
    if (pairs.some(([n, l]) => n >= l * WARN_RATIO))
      return `size-alarm: WARN ${body} - commit and open a pull request soon${skipped}${note}`;
    return `size-alarm: ok ${body}${skipped}${note}`;
  } catch (e) {
    return `size-alarm: skipped (${String(e.message || e)
      .split("\n")[0]
      .slice(0, 80)})`;
  }
}

// -------------------------------------------------------------------- config io

function loadConfig(cwd) {
  const p = join(cwd, ".github/quality.json");
  if (!existsSync(p)) return { present: false, raw: {}, errors: [] };
  let raw;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    return { present: true, raw: {}, errors: [`not valid JSON (${e.message.split("\n")[0]})`] };
  }
  return { present: true, raw, errors: validateQuality(raw) };
}

/** HEAD's quality.json: { raw } ({} when it has none), { fail } when it is no bar at all, { error } when unreadable. */
function committedQuality(cwd) {
  const copy = committedCopy(cwd, "HEAD", ".github/quality.json");
  if (copy.error || (copy.there && copy.text === null)) return { error: true };
  if (!copy.there) return { raw: {} };
  if (copy.link) return { fail: ".github/quality.json must be a regular file, not a link" };
  try {
    const raw = JSON.parse(copy.text);
    if (!validateQuality(raw).length) return { raw };
  } catch {
    /* said below */
  }
  return { fail: ".github/quality.json is invalid" };
}

// -------------------------------------------------------------- tool settings

// The files that hold settings of Ruff, mypy and coverage, or can take over from one that does. A file that one of
// Ruff's `extend` keys names is read too.
const SETTINGS_FILES = [
  "pyproject.toml",
  ".ruff.toml",
  "ruff.toml",
  "ruff-ratchet.toml",
  "mypy.ini",
  ".mypy.ini",
  ".coveragerc",
  ".coveragerc.toml",
  "setup.cfg",
  "tox.ini",
];
// Parsed by Python's own readers. -I and the filtered path keep any file of the repository from being imported.
// TOML's `nan` and `inf` are passed on as strings, which JSON can carry.
const PARSE_SETTINGS = `import sys
sys.path = [p for p in sys.path if p]
import configparser, json, tomllib
out = {}
for key, (name, text) in json.load(sys.stdin).items():
    try:
        if name.endswith((".ini", ".cfg", ".coveragerc")):
            ini = configparser.ConfigParser(interpolation=None)
            ini.read_string(text)
            out[key] = {section: dict(ini[section]) for section in ini.sections()}
        else:
            out[key] = tomllib.loads(text)
    except Exception:
        out[key] = None
json.dump(json.loads(json.dumps(out, default=str), parse_constant=str), sys.stdout)
`;

/** `docs` is { key: [file name, text] }; the answer holds null for a file that does not parse, and is null with no Python. */
export function parseSettings(docs) {
  for (const python of ["python3", "python"]) {
    const r = spawnSync(python, ["-I", "-c", PARSE_SETTINGS], {
      cwd: tmpdir(),
      input: JSON.stringify(docs),
      encoding: "utf8",
      env: gitEnv(),
      timeout: probeLimit,
      killSignal: "SIGKILL",
    });
    if (!r.error && r.status === 0) return JSON.parse(r.stdout);
  }
  return null;
}

// How a key may differ from the base and still be no looser. A key that no rule names has to match the base. Keys and
// entries are compared as they are written: no rule works out what one selector, path or table makes of another.
const MAY = {
  // May gain entries, not lose them. Only an `extend-` key or an error code list may be new: the others replace a default.
  more: /^((extend-)?(select|include)|enable_error_code|files)$/,
  // May lose entries, not gain them.
  less: /^((extend-)?(ignore|exclude|per-file-ignores)|disable_error_code|(run|report)\.omit|report\.exclude_(also|lines))$/,
  lower: /^(mccabe\.max-complexity|pylint\.max-[a-z-]+)$/,
  higher: /^report\.fail_under$/,
  // May be turned on.
  on: /^(strict|check_untyped_defs|(warn|disallow)_\w+|run\.branch)$/,
  // Changes what is printed or how code is laid out, never what is found.
  free: /^(format\.(?!exclude$).*|src|isort\.known-first-party|output-format|pretty|show_(error_codes|column_numbers|error_context)|color_output|report\.(show_missing|skip_covered|skip_empty)|(html|xml|json|lcov)\..*)$/,
};
// What a tool uses where a number is left out. Ruff's positional limit then follows its argument limit.
const DEFAULTS = {
  "mccabe.max-complexity": 10,
  "pylint.max-args": 5,
  "pylint.max-bool-expr": 5,
  "pylint.max-branches": 12,
  "pylint.max-locals": 15,
  "pylint.max-nested-blocks": 5,
  "pylint.max-public-methods": 20,
  "pylint.max-returns": 6,
  "pylint.max-statements": 50,
  "pylint.max-statements-in-try": 5,
  "report.fail_under": 0,
};
const isTable = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const asList = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const splitAt = (v, at) =>
  typeof v === "string"
    ? v
        .split(at)
        .map((s) => s.trim())
        .filter(Boolean)
    : asList(v);
const tidyPath = (p) => p.replace(/^(\.\/)+/, "").replace(/\/+$/, "") || ".";

/** One Ruff table as flat keys. `lint.x` and `x`, and `extend-x` and `x`, stay apart. */
function ruffFlat(table) {
  const out = {};
  const walk = (t, at) => {
    for (const [name, v] of Object.entries(t)) {
      const key = `${at}${name}`;
      const value = /^(lint\.)?(extend-)?per-file-ignores$/.test(key)
        ? Object.entries(v).flatMap(([pattern, codes]) => asList(codes).map((c) => [pattern, c]))
        : v;
      // An empty table is kept: under `lint.` it still replaces the top-level one.
      if (isTable(value) && Object.keys(value).length) walk(value, `${key}.`);
      else out[key] = value;
    }
  };
  const { lint = {}, ...top } = table;
  // A plugin's table under `lint.` replaces the top-level one as a whole, so what only that one set is gone. The
  // per-file-ignores tables are not plugins' and are left as written.
  const replaced = (name) => isTable(lint[name]) && !name.endsWith("per-file-ignores");
  walk(Object.fromEntries(Object.entries(top).filter(([name]) => !replaced(name))), "");
  walk(lint, "lint.");
  return out;
}

/** A Ruff table, then each one it extends. `extend` stays as a key only where it cannot be followed. */
function ruffChain(read, table, dir = ".", seen = new Set()) {
  const { extend, ...own } = table;
  const flat = ruffFlat(own);
  if (extend === undefined) return [flat];
  const at = posix.normalize(posix.join(dir, String(extend)));
  const outside = isAbsolute(String(extend)) || at.startsWith("..") || seen.has(at);
  const doc = outside ? undefined : read(at);
  const below = doc && (posix.basename(at) === "pyproject.toml" ? doc.tool?.ruff : doc);
  if (!below) return [{ ...flat, extend }];
  return [flat, ...ruffChain(read, below, posix.dirname(at), seen.add(at))];
}

/** mypy's or coverage's settings with their lists as lists. */
function settingLists(flat) {
  for (const [k, v] of Object.entries(flat)) {
    if (/^(files|(enable|disable)_error_code|run\.source|(run|report)\.omit)$/.test(k))
      flat[k] = splitAt(v, /[,\n]/);
    else if (/^report\.exclude_(also|lines)$/.test(k)) flat[k] = splitAt(v, /\n/);
    else if (k === "exclude") flat[k] = asList(v);
  }
  return flat;
}
/** [mypy] and [mypy-*] of an INI file, or null when it has neither. */
function mypyIni(doc) {
  const found = Object.entries(doc).filter(([s]) => s === "mypy" || s.startsWith("mypy-"));
  if (!found.length) return null;
  return Object.fromEntries(
    found.flatMap(([s, t]) =>
      Object.entries(t).map(([k, v]) => [s === "mypy" ? k : `${s}.${k}`, v]),
    ),
  );
}
/** coverage's sections of an INI file, or null. A `coverage:` section hides the plain one, which only .coveragerc has. */
function coverageIni(doc, own) {
  const sections = {};
  for (const prefix of own ? ["", "coverage:"] : ["coverage:"])
    for (const [name, t] of Object.entries(doc))
      if (name.startsWith(prefix)) sections[name.slice(prefix.length)] = t;
  return Object.keys(sections).length ? coverageFlat(sections) : null;
}
const coverageFlat = (sections) =>
  Object.fromEntries(
    Object.entries(sections).flatMap(([s, t]) =>
      Object.entries(t).map(([k, v]) => [`${s}.${k}`, v]),
    ),
  );

/** What each tool reads on one side, from the file that wins for it; null where it has no settings. */
export function toolSettings(read) {
  const own = read("pyproject.toml")?.tool ?? {};
  const main = read(".ruff.toml") ?? read("ruff.toml") ?? own.ruff;
  const ratchetFile = read("ruff-ratchet.toml");
  const shared = ["setup.cfg", "tox.ini"].map((f) => read(f) ?? {});
  const ini = read("mypy.ini") ?? read(".mypy.ini");
  const rc = read(".coveragerc");
  const mypy = ini ? (mypyIni(ini) ?? {}) : (own.mypy ?? mypyIni(shared[0]));
  const coverage = rc
    ? (coverageIni(rc, true) ?? {})
    : (coverageIni(shared[0]) ??
      coverageIni(shared[1]) ??
      (own.coverage && coverageFlat(own.coverage)));
  return {
    ruff: main ? ruffChain(read, main) : null,
    ratchet: ratchetFile ? ruffChain(read, ratchetFile) : null,
    mypy: mypy ? settingLists({ ...mypy }) : null,
    coverage: coverage ? settingLists({ ...coverage }) : null,
  };
}

/**
 * How one table looks at less than it did. With `inherits` the table extends another, so a key that comes or goes
 * changes what is taken from there, and is refused whatever it holds.
 */
function loosenedTable(tool, config, was, now, inherits) {
  const found = [];
  const say = (text) => found.push(`${tool} ${text}`);
  const plain = (key) => (tool === "ruff" ? key.replace(/^lint\./, "") : key);
  // The number a tool would use: Ruff's `lint.` spelling wins over the old top-level one.
  const number = (t, k) =>
    t[`lint.${k}`] ??
    t[k] ??
    (k === "pylint.max-positional-args" ? number(t, "pylint.max-args") : DEFAULTS[k]);
  // A `lint.` key replaces the top-level spelling of it, so one that newly takes over must hold all that added.
  if (tool === "ruff")
    for (const [key, a] of Object.entries(was)) {
      const b = now[`lint.${key}`];
      if (b === undefined || was[`lint.${key}`] !== undefined || !MAY.more.test(key)) continue;
      const there = new Set(asList(b));
      for (const x of asList(a)) if (!there.has(x)) say(`no longer selects ${x}`);
    }
  for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
    const [a, b] = [was[key], now[key]];
    const rule = plain(key);
    // A limit is judged by the number in use, which another key can change while this one stays as it is.
    const same = JSON.stringify(a) === JSON.stringify(b) && !MAY.lower.test(rule);
    if (same || MAY.free.test(rule)) continue;
    const name = rule.replace(/^(mccabe|pylint|run|report)\./, "");
    const before = found.length;
    const missing = (from, to) => {
      const tidy = rule === "files" ? (x) => tidyPath(x) : (x) => JSON.stringify(x);
      const there = new Set(asList(to).map(tidy));
      return asList(from).filter((x) => !there.has(tidy(x)));
    };
    if (MAY.more.test(rule)) {
      if (a === undefined && !/^(extend-|enable_)/.test(rule)) say(`${name} added`);
      for (const x of missing(a, b))
        if (rule.endsWith("select")) found.push(`${config} no longer selects ${x}`);
        else if (rule === "files") say(`files no longer covers "${x}"`);
        else say(`${name} lost "${x}"`);
    } else if (MAY.less.test(rule)) {
      const leaf = name.replace(/^extend-/, "");
      // Ruff's `exclude` and coverage's `exclude_lines` replace a default, which comes back when they go. Ruff's
      // `lint.exclude` replaces nothing: it only adds to the other.
      if (
        b === undefined &&
        (rule === "report.exclude_lines" || (tool === "ruff" && key === "exclude"))
      )
        say(`${leaf} removed, which brings back the default`);
      for (const x of missing(b, a))
        if (leaf === "ignore") say(`now ignores ${x}`);
        else if (leaf === "per-file-ignores") say(`${leaf} gained ${x[1]} for "${x[0]}"`);
        else say(`${leaf} gained "${x}"`);
      // With the `lint.` spelling gone, Ruff reads the old top-level one again.
      const replaced = key.startsWith("lint.") && leaf !== "exclude" && b === undefined;
      if (replaced && missing(now[rule], a).length)
        say(`${leaf} override removed, which brings back the top-level one`);
    } else if (MAY.lower.test(rule)) {
      const [x, y] = [number(was, rule), number(now, rule)];
      if (!(Number(y) <= Number(x))) say(`${name} rose from ${x} to ${y}`);
    } else if (MAY.higher.test(rule)) {
      const [x, y] = [number(was, rule), number(now, rule)];
      if (!(Number(y) >= Number(x))) say(`${name} fell from ${x} to ${y}`);
    } else if (!(MAY.on.test(rule) && String(b).toLowerCase() === "true")) say(`${rule} changed`);
    if (inherits && found.length === before && (a === undefined || b === undefined))
      say(`${rule} ${a === undefined ? "added" : "removed"} where the file extends another`);
  }
  return found;
}

/** How `now` looks at less than `was` did. A tool with no settings before has nothing to loosen. */
export function loosened(was, now) {
  const found = [];
  for (const [k, config] of [
    ["ruff", "ruff"],
    ["ratchet", "ruff-ratchet.toml"],
  ]) {
    if (!was[k]) continue;
    const to = now[k] ?? [];
    if (to.length && to.length !== was[k].length) found.push("ruff extend changed");
    was[k].forEach((level, i) => {
      // `extend` is still a key where it could not be followed, so there is a parent that nobody read.
      const unread = level.extend !== undefined || to[i]?.extend !== undefined;
      const inherits = to.length > 0 && (i < was[k].length - 1 || unread);
      found.push(...loosenedTable("ruff", config, level, to[i] ?? {}, inherits));
    });
  }
  for (const tool of ["mypy", "coverage"])
    if (was[tool]) found.push(...loosenedTable(tool, tool, was[tool], now[tool] ?? {}, false));
  return found;
}

// -------------------------------------------------------- the files Ruff checks

// A Ruff config below the run's directory.
const NESTED_RUFF = /\/(\.?ruff|pyproject)\.toml$/;
// The files Ruff's walker takes ignore rules from. It does not match them as git does (braces, a linked file), so
// git cannot say what Ruff leaves out: Ruff is asked.
const IGNORE_FILE = /(^|\/)\.(git)?ignore$/;
/** An ignore file that can matter to a run in `dir`: one in it, below it or above it. One beside it cannot. */
const bearsOn = (path, dir) =>
  IGNORE_FILE.test(path) &&
  (path.startsWith(dir) || dir.startsWith(path.slice(0, path.lastIndexOf("/") + 1)));

/** The entries of a commit's tree, from the repository root: { mode, blob, path }; null when git cannot list them. */
function treeEntries(top, ref) {
  const list = names(git(top, "ls-tree", "-r", "-z", "--full-tree", ref));
  if (!list) return null;
  return list.map((line) => {
    const [, mode, blob, path] = /^(\d+) \S+ (\S+)\t([\s\S]*)$/.exec(line);
    return { mode, blob, path };
  });
}

/** What is read through `path` in a commit, a link followed within it; null when that leads anywhere else. */
function readInTree(top, entries, path) {
  const blob = (entry) => {
    const r = git(top, "cat-file", "blob", entry.blob);
    return r.status === 0 ? r.stdout : null;
  };
  // One part of the path at a time, as a directory on the way can be a link too.
  const parts = path.split("/");
  const at = [];
  let hops = 0;
  while (parts.length) {
    const part = parts.shift();
    if (part === "..") {
      // As the filesystem does: `..` leaves only a directory that is there.
      const dir = `${at.join("/")}/`;
      if (at.pop() === undefined || ![...entries.keys()].some((k) => k.startsWith(dir)))
        return null;
    } else if (part && part !== ".") {
      at.push(part);
      const entry = entries.get(at.join("/"));
      if (entry?.mode !== "120000") continue;
      let to = blob(entry);
      if (to === null || ++hops > 40) return null;
      at.pop();
      if (isAbsolute(to)) {
        // An absolute link into the checkout leads to a file the commit holds. Cut as text: a `..` in it must
        // still be applied after the link before it.
        const inside = `${realpathSync(top)}/`;
        if (!to.startsWith(inside)) return null;
        to = to.slice(inside.length);
        at.length = 0;
      }
      parts.unshift(...to.split("/"));
    }
  }
  const entry = entries.get(at.join("/"));
  return entry ? blob(entry) : null;
}

/** The text of a working-tree file, a link followed within the repository; null when there is no such file. */
function readInWork(top, path) {
  try {
    const real = realpathSync.native(join(top, path));
    const inside = !relative(realpathSync.native(top), real).startsWith("..");
    return inside && statSync(real).isFile() ? readFileSync(real, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * One side as Ruff's walker needs it: { path: text }. Ignore files and TOML files carry what is read through them
 * (null: it could not be read); any other file is there by name only. `ref` null is the working tree.
 */
function sideFiles(top, ref, dir) {
  // An ignore file beside the run's directory is left out, readable or not.
  const counts = (path) => !IGNORE_FILE.test(path) || bearsOn(path, dir);
  const wanted = (path) => IGNORE_FILE.test(path) || path.endsWith(".toml");
  if (ref === null) {
    const list = (...more) => names(git(top, "ls-files", "-z", ...more));
    const listed = list("--cached", "--others", "--exclude-standard");
    // An ignore file that ignores itself still hides what is beside it.
    const unseen = list(
      "--others",
      "--ignored",
      "--exclude-standard",
      "--",
      ":(glob)**/.gitignore",
      ":(glob)**/.ignore",
    );
    if (!listed || !unseen) return null;
    const files = {};
    for (const path of new Set([...listed, ...unseen].filter(counts))) {
      const stat = lstatSync(join(top, path), { throwIfNoEntry: false });
      if (!stat || stat.isDirectory()) continue;
      files[path] = wanted(path) ? readInWork(top, path) : "";
    }
    return files;
  }
  const entries = treeEntries(top, ref);
  if (!entries) return null;
  const byPath = new Map(entries.map((e) => [e.path, e]));
  return Object.fromEntries(
    entries
      .filter((e) => e.mode !== "160000" && counts(e.path))
      .map((e) => [e.path, wanted(e.path) ? readInTree(top, byPath, e.path) : ""]),
  );
}

/** The files `ruff check` would read in a copy holding `files`, under `prefix`; null when Ruff does not say. */
function shownByRuff(cwd, ruff, files, prefix, config) {
  const copy = realpathSync(mkdtempSync(join(tmpdir(), "check-ruff-")));
  try {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) {
        if (IGNORE_FILE.test(path)) return null;
        continue;
      }
      mkdirSync(dirname(join(copy, path)), { recursive: true });
      writeFileSync(join(copy, path), text);
    }
    // Ruff reads .gitignore only inside a git repository.
    if (git(copy, "init", "-q").status !== 0) return null;
    const at = join(copy, prefix);
    const r = spawnSync(
      ruff[0],
      [
        ...ruff.slice(1),
        "check",
        "--no-cache",
        "--show-files",
        ...(config ? ["--config", join(at, config)] : []),
        at,
      ],
      {
        cwd,
        encoding: "utf8",
        env: childEnv(process.env),
        maxBuffer: GIT_MAX_BYTES,
        timeout: probeLimit,
        killSignal: "SIGKILL",
      },
    );
    if (r.error || r.status !== 0) return null;
    return new Set(
      r.stdout
        .split("\n")
        .filter((line) => line.startsWith(`${copy}${sep}`))
        .map((line) => relative(at, line)),
    );
  } catch {
    return null;
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * The files of each side that Ruff leaves out only because of that side's ignore files: those it would check if the
 * base's were there instead. { hidden } or { unverified }.
 */
function hiddenFromRuff(cwd, ref, moved, committed) {
  const top = repoTop(cwd);
  const prefix = git(cwd, "rev-parse", "--show-prefix").stdout.trim();
  const ruff = pyTool(cwd, "ruff");
  const unverified =
    "Ruff could not say which files it checks, so what the ignore files hide is unknown";
  // Where this directory was at the base, if it has moved since.
  const from = moved === null ? prefix : moved && `${moved}/`;
  const base = sideFiles(top, ref, from);
  if (!ruff || !base) return { unverified };
  // The base's ignore files, at the places they have now.
  const rules = Object.entries(base)
    .filter(([path]) => IGNORE_FILE.test(path))
    .map(([path, text]) => [path.startsWith(from) ? prefix + path.slice(from.length) : path, text]);
  const hidden = new Set();
  for (const side of committed ? [null, "HEAD"] : [null]) {
    const files = sideFiles(top, side, prefix);
    if (!files) return { unverified };
    const before = Object.fromEntries([
      ...Object.entries(files).filter(([path]) => !IGNORE_FILE.test(path)),
      ...rules,
    ]);
    const ratchet = `${prefix}ruff-ratchet.toml` in files ? ["ruff-ratchet.toml"] : [];
    for (const config of [null, ...ratchet]) {
      const was = shownByRuff(cwd, ruff, before, prefix, config);
      const now = shownByRuff(cwd, ruff, files, prefix, config);
      if (!was || !now) return { unverified };
      for (const f of was) if (!now.has(f) && !IGNORE_FILE.test(f)) hidden.add(f);
    }
  }
  return { hidden: [...hidden].sort() };
}

/** Whether anything is at a path, a link that leads nowhere included. */
function isThere(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The nested Ruff configs that are links on the base and now read differently: what one says can change while it does
 * not. Each as { path, side, before, after, gone }, the path from the run's directory and the texts it led to; `gone`
 * when nothing is at the path any more, which a link that leads nowhere is not.
 */
function relinkedConfigs(cwd, ref, moved, committed) {
  const top = repoTop(cwd);
  const prefix = git(cwd, "rev-parse", "--show-prefix").stdout.trim();
  const from = moved === null ? prefix : moved && `${moved}/`;
  const byPath = (entries) => new Map((entries ?? []).map((e) => [e.path, e]));
  const base = byPath(treeEntries(top, ref));
  const head = committed ? byPath(treeEntries(top, "HEAD")) : null;
  const found = [];
  for (const { mode, path } of base.values()) {
    const rel = path.slice(from.length);
    if (mode !== "120000" || !path.startsWith(from) || !NESTED_RUFF.test(`/${rel}`)) continue;
    if (!rel.includes("/")) continue;
    const before = readInTree(top, base, path);
    const here = prefix + rel;
    const sides = [["tree", readInWork(top, here), () => !isThere(join(top, here))]];
    if (head) sides.push(["head", readInTree(top, head, here), () => !head.has(here)]);
    for (const [side, after, gone] of sides)
      if (after !== before) found.push({ path: rel, side, before, after, gone: gone() });
  }
  return found;
}

/** Whether an ignore file is a link, on either side: what it says can then change while it does not. */
function linkedIgnoreFile(cwd, ref, moved) {
  const top = repoTop(cwd);
  const prefix = git(cwd, "rev-parse", "--show-prefix").stdout.trim();
  const from = moved === null ? prefix : moved && `${moved}/`;
  const linked = (list, dir) =>
    !list || list.some((e) => e.mode === "120000" && bearsOn(e.path, dir));
  const staged = names(git(top, "ls-files", "-s", "-z"));
  return (
    linked(treeEntries(top, ref), from) ||
    !staged ||
    staged.some((line) => line.startsWith("120000 ") && bearsOn(line.split("\t")[1], prefix))
  );
}

// The kit's own Ruff settings, read from next to this script and never from the repository being checked.
const KIT_BLOCK =
  /^# tankster-standards: python tools(?: v[0-9a-f]{12})?[ \t]*\n([\s\S]*?)^# end tankster-standards: python tools[ \t]*$/gm;
const lf = (text) => text.replaceAll("\r\n", "\n");
function kitFile(name) {
  try {
    return lf(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "python", name), "utf8"),
    );
  } catch {
    return null;
  }
}

// The tables the sync gives a repository as its own when a new block drops them (MOVED_TO_REPO in sync.mjs, which is
// not synced): they carry a gate, so one the branch has nowhere was removed, not moved.
const SYNC_CARRIES = new Set(["[tool.coverage.report]"]);
const TABLE = /^\[\[?[\w."' -]+\]\]?[ \t]*(?:#.*)?$/gm;

/**
 * The tables of the old kit block that the new one no longer carries and that the branch has outside it or the sync
 * carries over, as the base had them: a table moved out is then judged against what it held, not as new or as never there.
 */
function movedOut(old, block, outside) {
  const header = (line) => line.split("#")[0].trim();
  const named = (text) => new Set((text.match(TABLE) ?? []).map(header));
  const [kept, moved] = [named(block), named(outside)];
  const starts = [...old.matchAll(TABLE)];
  return starts
    .map((m, i) =>
      kept.has(header(m[0])) || !(moved.has(header(m[0])) || SYNC_CARRIES.has(header(m[0])))
        ? ""
        : old.slice(m.index, starts[i + 1]?.index),
    )
    .join("");
}

/**
 * The base's files with what the kit ships put in where the branch carries exactly that: the marked block of
 * pyproject.toml, and ruff-ratchet.toml as a whole. A standards update is then no change of the repository's own.
 */
function withKit(base, side) {
  const out = { ...base };
  const block = kitFile("pyproject.fragment.toml");
  const file = "pyproject.toml";
  if (block && base[file] !== undefined && side[file] !== undefined) {
    const [was, now] = [base[file], side[file]].map((t) => [...lf(t).matchAll(KIT_BLOCK)]);
    if (was.length === 1 && now.length === 1 && now[0][1].trimEnd() === block.trimEnd()) {
      const moved = movedOut(was[0][1], block, lf(side[file]).replace(KIT_BLOCK, ""));
      out[file] = `${lf(base[file]).replace(KIT_BLOCK, () => now[0][0])}\n${moved}`;
    }
  }
  const ratchet = kitFile("ruff-ratchet.pyproject.toml");
  const own = "ruff-ratchet.toml";
  // Only where the base's already extends pyproject.toml: otherwise the kit's file leaves what the base's extends.
  const top = lf(base[own] ?? "").split(/^[ \t]*\[/m, 1)[0];
  if (
    ratchet &&
    /^extend[ \t]*=[ \t]*(["'])pyproject\.toml\1/m.test(top) &&
    side[own] !== undefined &&
    lf(side[own]) === ratchet
  )
    out[own] = side[own];
  return out;
}

/**
 * The Python tools' settings in the working tree and, with `committed`, at HEAD, against those at `ref`:
 * { violations, unverified }. `moved` is the directory this one was at the base. Python is asked only when a file that
 * can matter differs.
 */
function judgeSettings(cwd, ref, moved, committed) {
  const violations = [];
  const sides = ["base", "tree", ...(committed ? ["head"] : [])];
  // { text }, {} for a file that is not there, or { error }.
  const load = (side, file) => {
    if (side === "base") {
      const was =
        moved === null ? baseFile(cwd, ref, file) : baseFile(repoTop(cwd), ref, join(moved, file));
      return was.error ? { error: "at the base commit" } : was;
    }
    if (side === "tree") {
      const tree = workingCopy(cwd, file, false);
      if (tree.there && tree.text === null) violations.push(`ratchet: ${file} cannot be read`);
      return tree.text === null ? {} : { text: tree.text };
    }
    const head = committedCopy(cwd, "HEAD", file);
    if (head.error || (head.there && head.text === null)) return { error: "at HEAD" };
    return head.there ? { text: head.text } : {};
  };
  const texts = Object.fromEntries(sides.map((s) => [s, {}]));
  for (const side of sides)
    for (const file of SETTINGS_FILES) {
      const got = load(side, file);
      if (got.error) return { violations, unverified: `${file} could not be read ${got.error}` };
      if (got.text !== undefined) texts[side][file] = got.text;
    }
  if (!Object.keys(texts.base).length) return { violations };
  const changed = withUntracked(cwd, ref);
  // What HEAD changed counts although the working tree has put it back.
  const atHead = committed
    ? names(git(cwd, "diff", "--relative", "--no-renames", "--name-only", "-z", ref, "HEAD", "--"))
    : [];
  // Deleted files too, which `changed` leaves out: removing an ignore file can hide as much as editing one.
  const gone = names(
    git(
      cwd,
      "diff",
      "--relative",
      "--no-renames",
      "--name-only",
      "--diff-filter=D",
      "-z",
      ref,
      "--",
    ),
  );
  if (!changed || !atHead || !gone)
    return { violations, unverified: "git could not say which files changed" };
  const touched = [...new Set([...changed, ...gone, ...atHead])];
  // Ruff leaves out what .gitignore and .ignore name, a tracked file included.
  const ignores = touched.filter((f) => posix.basename(f) === ".ignore");
  const gitignored = touched.some((f) => posix.basename(f) === ".gitignore");
  const linked = linkedIgnoreFile(cwd, ref, moved);
  if (gitignored) {
    // git reads the working tree's .gitignore, so HEAD's can be judged only when the two are the same.
    for (const f of atHead.filter((n) => posix.basename(n) === ".gitignore"))
      if (git(cwd, "diff", "--quiet", "HEAD", "--", f).status !== 0)
        violations.push(
          `ratchet: ${f} differs from HEAD, so what HEAD leaves out cannot be judged`,
        );
  }
  // A file that `extend` names can have any name, so any TOML file that changed may be one.
  const differs = sides.some((s) => SETTINGS_FILES.some((f) => texts[s][f] !== texts.base[f]));
  const toml = touched.some((f) => f.endsWith(".toml"));
  const relinked = relinkedConfigs(cwd, ref, moved, committed);
  const quiet = !differs && !toml && !ignores.length && !gitignored && !linked && !relinked.length;
  if (quiet && !violations.length) return { violations };
  const noPython = "the Python tool settings changed and no Python 3.11+ answered to compare them";
  const docs = {};
  // The base as each other side is judged against it: with the kit's settings where that side carries them.
  for (const side of sides.slice(1)) texts[`base+${side}`] = withKit(texts.base, texts[side]);
  for (const [side, files] of Object.entries(texts))
    for (const [file, text] of Object.entries(files)) docs[`${side}/${file}`] = [file, text];
  const parsed = parseSettings(docs);
  if (!parsed) return { violations, unverified: noPython };
  let unverified = null;
  const broken = (side, file) => {
    if (side.startsWith("base")) unverified ??= `${file} at the base commit cannot be parsed`;
    else violations.push(`ratchet: ${file} cannot be parsed`);
  };
  const reader = (side) => (file) => {
    const key = `${side}/${file}`;
    if (!(key in parsed)) {
      const got = load(side.split("+")[0], file);
      if (got.error) unverified ??= `${file} could not be read ${got.error}`;
      if (got.text === undefined) return undefined;
      const one = parseSettings({ [key]: [file, got.text] });
      if (!one) unverified ??= noPython;
      parsed[key] = one ? one[key] : undefined;
    }
    if (parsed[key] === null) broken(side, file);
    return parsed[key] ?? undefined;
  };
  for (const side of Object.keys(texts))
    for (const file of Object.keys(texts[side]))
      if (parsed[`${side}/${file}`] === null) broken(side, file);
  if (unverified) return { violations: [...new Set(violations)], unverified };
  const was = toolSettings(reader("base"));
  if (was.ruff || was.ratchet) {
    for (const f of ignores)
      violations.push(`ratchet: ${f} changed, and Ruff leaves out what it names`);
    const ruff =
      gitignored || linked || ignores.length
        ? hiddenFromRuff(cwd, ref, moved, committed)
        : { hidden: [] };
    // Not a reason to stop: what the settings themselves lost is still to be said.
    if (ruff.unverified) unverified ??= ruff.unverified;
    const why = gitignored
      ? ".gitignore changed and names a tracked file, which Ruff then skips"
      : "an ignore file now hides a file from Ruff that the base's ignore files would not";
    for (const f of ruff.hidden ?? []) violations.push(`ratchet: ${why}: ${f}`);
    // Ruff takes a file's settings from the nearest config above it, so one further down can switch off anything.
    const ruffOf = (f, doc) => (posix.basename(f) === "pyproject.toml" ? doc?.tool?.ruff : doc);
    for (const { path, side, before, after, gone } of relinked) {
      // Judged by what it says, as a config that changed is. A text that cannot be read or parsed is refused, and so
      // is a removed link, unless it led to no Ruff table: only a pyproject.toml can say nothing to Ruff.
      const texts = { was: before, ...(gone ? {} : { now: after }) };
      const docs =
        !Object.values(texts).includes(null) &&
        Object.fromEntries(Object.entries(texts).map(([k, text]) => [k, [path, text]]));
      const got = docs ? parseSettings(docs) : {};
      if (!got) unverified ??= noPython;
      else if (
        !got.was ||
        (!gone && !got.now) ||
        JSON.stringify(ruffOf(path, got.was)) !== JSON.stringify(ruffOf(path, got.now))
      )
        violations.push(
          `ratchet: ${path} adds or changes Ruff settings below this directory${side === "head" ? " (as committed at HEAD)" : ""}`,
        );
    }
    for (const f of touched.filter((n) => NESTED_RUFF.test(n))) {
      const settings = (side) => ruffOf(f, reader(side)(f));
      for (const side of sides.slice(1)) {
        if (load(side, f).text === undefined) continue;
        if (JSON.stringify(settings(side)) !== JSON.stringify(settings("base")))
          violations.push(`ratchet: ${f} adds or changes Ruff settings below this directory`);
      }
    }
  }
  const alone = ".coveragerc.toml";
  for (const side of sides.slice(1)) {
    // coverage reads it ahead of setup.cfg, tox.ini and pyproject.toml, so any change to it is refused.
    const held = was.coverage || texts.base[alone] !== undefined;
    const found = held && texts[side][alone] !== texts.base[alone] ? [`${alone} changed`] : [];
    found.push(...loosened(toolSettings(reader(`base+${side}`)), toolSettings(reader(side))));
    for (const v of found) {
      const said = `ratchet: ${v}`;
      if (side === "head" && violations.includes(said)) continue;
      violations.push(side === "head" ? `${said} (as committed at HEAD)` : said);
    }
  }
  return { violations: [...new Set(violations)], unverified };
}

// -------------------------------------------------------------------- preflight

/** What an agent needs at the start of a session: problems, plus one line each of what is fine. Never throws. */
export function preflight(cwd, baseArg, env = process.env) {
  probeLimit = PREFLIGHT_PROBE_TIMEOUT_MS;
  try {
    return preflightReport(cwd, baseArg, env);
  } catch (e) {
    return `preflight: skipped (${String(e?.message || e)
      .split("\n")[0]
      .slice(0, 80)})`;
  }
}

function preflightReport(cwd, baseArg, env) {
  const out = [];
  const cfg = loadConfig(cwd);
  let base = null;
  if (!isRepo(cwd)) out.push("git: not a git repository (no branch or base checks)");
  else {
    let branch = git(cwd, "symbolic-ref", "--short", "-q", "HEAD").stdout.trim();
    base = resolveBase(cwd, baseArg, env);
    const short = base ? base.replace(/^origin\//, "") : "main";
    // A jj colocated repository keeps git on a detached HEAD by design; that is its normal state, not a mistake.
    // It is still work on the default branch when HEAD sits exactly at the base.
    if (!branch && existsSync(join(cwd, ".jj"))) {
      const same =
        base &&
        git(cwd, "rev-parse", "HEAD").stdout.trim() ===
          git(cwd, "rev-parse", `${base}^{commit}`).stdout.trim();
      branch = same ? short : "jj working copy (detached HEAD is normal here)";
    }
    if (!branch || branch === short || branch === "main" || branch === "master")
      out.push(`WARN default branch: work on a feature branch, not ${branch || "a detached HEAD"}`);
    else if (!base)
      out.push(`branch: ${branch}; base: none found (cannot tell if the branch is fresh)`);
    else {
      const behind = Number(git(cwd, "rev-list", "--count", `HEAD..${base}`).stdout.trim() || 0);
      const ahead = Number(git(cwd, "rev-list", "--count", `${base}..HEAD`).stdout.trim() || 0);
      out.push(
        behind
          ? `WARN stale: ${behind} commit${behind === 1 ? "" : "s"} behind ${base}; rebase before more work`
          : `branch: ${branch}, fresh (0 behind ${base}, ${ahead} ahead)`,
      );
    }
  }
  const langs = detectLanguages(cwd);
  if (!langs.length) out.push("languages: none found");
  const okTools = [],
    optional = [];
  let pkg = {};
  // A probe that ran out of time says nothing about whether the tool is there.
  const ask = (find) => {
    silent = [];
    return find();
  };
  const lacks = (what, tool) =>
    out.push(
      silent.length
        ? `UNKNOWN ${what}: no answer within ${probeLimit / 1000} s`
        : `MISSING ${what}: ${HINT[tool]}`,
    );
  for (const lang of langs) {
    const ok = [];
    if (lang === "typescript") {
      try {
        pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
      } catch {
        /* reported as missing scripts */
      }
      if (ask(() => probe(cwd, [process.platform === "win32" ? "npm.cmd" : "npm"]))) {
        ok.push("npm");
        const has = (n) => typeof pkg.scripts?.[n] === "string";
        const absent = [
          "format:check",
          "lint",
          "lint:typed",
          "typecheck",
          "knip",
          "test",
          "test:coverage",
        ].filter((n) => !has(n));
        if (absent.length)
          out.push(`MISSING typescript package.json scripts: ${absent.join(", ")}`);
        if (!has("test:mutation:diff")) optional.push('typescript script "test:mutation:diff"');
      } else lacks("typescript npm", "npm");
    } else if (lang === "python") {
      for (const t of ["ruff", "mypy", "pytest"]) {
        if (ask(() => pyTool(cwd, t))) ok.push(t);
        else lacks(`python ${t}`, t);
      }
      if (!pyTool(cwd, "mutmut")) optional.push(`python mutmut (${HINT.mutmut})`);
      const P = loadLang(dirname(fileURLToPath(import.meta.url)), "python");
      if (P.error && !P.error.startsWith("not found"))
        out.push(`MISSING python ${P.file} ${P.error}`);
    } else if (lang === "go") {
      // go has no --version flag.
      if (ask(() => probe(cwd, ["go"], ["version"]))) ok.push("go");
      else lacks("go go", "go");
      if (ask(() => probe(cwd, ["golangci-lint"]))) ok.push("golangci-lint");
      else lacks("go golangci-lint", "golangci-lint");
      const G = loadLang(dirname(fileURLToPath(import.meta.url)), "go");
      if (G.error) out.push(`MISSING go ${G.file} ${G.error}`);
    } else {
      const R = loadLang(dirname(fileURLToPath(import.meta.url)), "rust");
      const pinned = R.channel ? { RUSTUP_TOOLCHAIN: R.channel } : {};
      const has = (...cmd) => probe(cwd, cmd, undefined, pinned);
      const absent = !ask(() => has("cargo")) && absentToolchain(cwd, pinned);
      if (absent) {
        out.push(
          `MISSING rust toolchain ${R.channel}: not installed (${TOOLCHAIN_HINT} ${R.channel}); a check run's Rust steps ask rustup to download it`,
        );
        pinned.RUSTUP_TOOLCHAIN = undefined;
      }
      if (!ask(() => has("cargo"))) lacks("rust cargo", "cargo");
      else {
        ok.push("cargo");
        if (R.error) out.push(`MISSING rust standards/rust/commands.toml ${R.error}`);
        for (const t of ["fmt", "clippy", "nextest", "deny"]) {
          if (ask(() => has("cargo", t))) ok.push(t);
          else lacks(`rust cargo ${t}`, `cargo ${t}`);
        }
        if (!has("cargo", "mutants"))
          optional.push(`rust cargo mutants (${HINT["cargo mutants"]})`);
      }
    }
    if (ok.length) okTools.push(`${lang}: ${ok.join(", ")}`);
  }
  if (okTools.length) out.push(`tools ok: ${okTools.join("; ")}`);
  if (optional.length)
    out.push(`optional, not needed unless you run --mutation: ${optional.join("; ")}`);
  if (!cfg.present)
    out.push("quality.json: none (defaults apply; see standards/check/quality.example.json)");
  else if (cfg.errors.length) out.push(`quality.json: INVALID - ${cfg.errors.join("; ")}`);
  else {
    const floors = Object.entries(withDefaults(cfg.raw).floors).map(([k, v]) => `${k}=${v}`);
    if (floors.length) out.push(`floors: ${floors.join(" ")}`);
  }
  const lim = loadLimits(cwd, undefined, base);
  const lims = [
    lim.sourceLimit === null ? null : `${lim.sourceLimit} source lines`,
    lim.totalLimit === null ? null : `${lim.totalLimit} total changed lines`,
  ].filter(Boolean);
  out.push(
    !lims.length
      ? "size limit: none configured"
      : `size limit: ${lims.join(", ")} per pull request${lim.source === "default" ? " (default)" : lim.source === "unreadable" ? " (limits.json unreadable; default)" : ""}`,
  );
  return out.join("\n");
}

// ------------------------------------------------------------------ agent hooks

/** What Claude Code hands a hook on stdin; {} when there is nothing to read or it is not JSON. */
function hookInput() {
  if (process.stdin.isTTY) return {};
  try {
    const input = JSON.parse(readFileSync(0, "utf8"));
    return input && typeof input === "object" ? input : {};
  } catch {
    return {};
  }
}

/**
 * Everything a session may have changed: since the merge base (committed, staged or not) and untracked files. `deleted`
 * is what it removed: nothing to lint, but still a change (quality.json among them). Null when git could not answer.
 */
function sessionChanges(cwd, baseArg, env) {
  const base = resolveBase(cwd, baseArg, env);
  const from = (base && mergeBase(cwd, base)) || "HEAD";
  const changed = changedSince(cwd, from);
  const untracked = names(git(cwd, "ls-files", "--others", "--exclude-standard", "-z", "--"));
  const deleted = names(
    git(
      cwd,
      "diff",
      "--relative",
      "--name-only",
      "--no-renames",
      "--diff-filter=D",
      "-z",
      from,
      "--",
    ),
  );
  return changed && untracked && deleted
    ? { files: [...new Set([...changed, ...untracked])], deleted }
    : null;
}

/** What a session committed that no base can show: null when the base is there to compare with. */
function unseenCommits(cwd, baseArg, env) {
  const base = resolveBase(cwd, baseArg, env);
  const from = base && mergeBase(cwd, base);
  if (!from) return { base, comparable: false, what: "committed work (no base to compare with)" };
  // A local base moves with the commits made on it: with HEAD still inside it, they cannot be told apart from old ones.
  if (!hasRef(cwd, `refs/heads/${base}`) || git(cwd, "rev-parse", "HEAD").stdout.trim() !== from)
    return null;
  return {
    base,
    comparable: true,
    what: `any commits already on ${base} (a local branch, with no origin copy to compare with)`,
  };
}

/** The command that checks what a hook left out. `--fast` would not: it looks at staged files only. */
const rerun = (unseen) =>
  `node standards/check/check.mjs --full${unseen ? " --base <a commit from before this work>" : ""}`;

/** A hook that exits 0 has its stderr dropped, so what was not checked is said where the person sees it. */
function hookReport(unchecked, warned, size = "", unseen = null) {
  const said = [
    warned.length && `these advisory checks failed: ${warned.join(", ")}`,
    unchecked.length && `these were not checked: ${unchecked.join(", ")}`,
  ].filter(Boolean);
  if (!said.length) {
    if (size) console.log(size);
    return;
  }
  const what = `The hook passed, but ${said.join("; and ")}. Run: ${rerun(unseen)} (it includes typecheck and tests).`;
  console.log(JSON.stringify({ systemMessage: size ? `${what} ${size}` : what }));
}

/**
 * The Stop hook: the fast check over what the session changed. Exit 2 keeps the agent working; it does so once: when
 * Claude Code says it is already continuing because of a stop hook, this reports and lets it stop.
 */
function stopHook(o, input, cwd, env, cleanups) {
  const again = input.stop_hook_active === true;
  // Outside a repository nothing says what changed, so the whole directory is checked.
  const changes = isRepo(cwd) ? sessionChanges(cwd, o.base, env) : null;
  const size = sizeAlarm(cwd, o.base, env);
  const unchecked = [];
  const warned = [];
  const unseen = changes && unseenCommits(cwd, o.base, env);
  // With no base to compare with the ratchet cannot be verified, which strict_missing fails on a clean tree as on a
  // changed one. A base that is there but shares no history still says whether it asked for that.
  const strictAndBaseless =
    unseen &&
    !unseen.comparable &&
    (loadConfig(cwd).raw?.strict_missing === true ||
      (unseen.base && setAt(cwd, unseen.base, "strict_missing")));
  const code =
    changes && !changes.files.length && !changes.deleted.length && !strictAndBaseless
      ? 0
      : mainRun(
          { ...o, mode: "fast", hook: { scope: changes?.files ?? null, unchecked, warned } },
          cwd,
          env,
          cleanups,
        );
  if (unseen) unchecked.push(unseen.what);
  const touched = changes && (changes.files.length || changes.deleted.length);
  if (code === 0) hookReport(unchecked, warned, size, unseen);
  else if (again) {
    console.log(
      JSON.stringify({
        systemMessage: `The fast check still fails after one retry, so the agent was let stop. Run: ${rerun(unseen)}. ${size}`,
      }),
    );
    return 0;
  } else if (changes && !touched)
    console.error(
      `${size}\nThe fast check failed, and nothing is uncommitted. Tell the person what it reports before you finish.`,
    );
  else
    console.error(
      `${size}\nThe fast check failed on the files changed here. Fix what it reports before you finish.`,
    );
  return code === 0 ? 0 : 2;
}

/**
 * The hook after an edit: lint and type-check for the language of the edited file. It runs only where quality.json sets
 * "edit_hook": true, which is for a repository that already passes: elsewhere every edit would report old debt.
 */
function editHook(o, input, cwd, env, cleanups) {
  const path = input.tool_input?.file_path;
  const cfg = loadConfig(cwd);
  if (typeof path !== "string") return 0;
  // On in the working tree or where the branch left the base: an edit to quality.json must not switch this off without a word.
  if (cfg.raw?.edit_hook !== true && !editHookAtBase(cwd, o.base, env)) return 0;
  let file;
  try {
    file = relative(realpathSync(cwd), realpathSync(isAbsolute(path) ? path : join(cwd, path)));
  } catch {
    return 0;
  }
  if (file === ".." || file.startsWith(`..${sep}`) || isAbsolute(file)) return 0;
  const langs = detectLanguages(cwd);
  const lang = langs.find((l) => EXT[l].test(file));
  if (!lang) {
    hookReport(
      unmanifested([file], langs).map((l) => `${l} (no manifest for it in this directory)`),
      [],
    );
    return 0;
  }
  const unchecked = [];
  const warned = [];
  const code = mainRun(
    {
      ...o,
      mode: "fast",
      only: ["lint", "typecheck"],
      hook: { scope: [file.split(sep).join("/")], lang, unchecked, warned },
    },
    cwd,
    env,
    cleanups,
  );
  if (code === 0) hookReport(unchecked, warned);
  return code === 0 ? 0 : 2;
}

function editHookAtBase(cwd, baseArg, env) {
  const base = resolveBase(cwd, baseArg, env);
  // The merge base, not the base's tip: a branch cut before the base turned the hook on has switched nothing off.
  const from = base && (mergeBase(cwd, base) || base);
  return Boolean(from) && setAt(cwd, from, "edit_hook");
}

/** Whether quality.json at `ref` sets `key` to true; false when there is none or it cannot be read. */
function setAt(cwd, ref, key) {
  try {
    return JSON.parse(baseFile(cwd, ref, ".github/quality.json").text)[key] === true;
  } catch {
    return false;
  }
}

/**
 * Runs a hook to its exit contract: 0 or 2, never another code. A checker that threw has checked nothing, so it blocks,
 * except on the retry of a stop, which is let through and told why.
 */
function runHook(hook, o, cwd, env, cleanups) {
  const input = hookInput();
  try {
    return hook(o, input, cwd, env, cleanups);
  } catch (e) {
    const why = `the check could not run (${String(e?.message || e)
      .split("\n")[0]
      .slice(0, 120)})`;
    if (input.stop_hook_active !== true) {
      console.error(`${why}. Fix this before you finish.`);
      return 2;
    }
    console.log(JSON.stringify({ systemMessage: `The agent was let stop, but ${why}.` }));
    return 0;
  }
}

// ------------------------------------------------------------------------- main

const HELP = `usage: node check.mjs [mode] [options]

modes (default: everything except mutation)
  --fast        format + lint on staged files; untyped lint tier only   (pre-commit)
  --full        format, lint (typed rules too), typecheck, test          (pre-push)
  (default)     --full plus knip (TypeScript) and deps (Rust); coverage runs the suite once instead of test   (CI)
  --only STEPS  run just these steps (comma-separated; STEPS or lint:typed), whatever the mode
  --mutation    also run the diff-scoped mutation step (opt-in, advisory unless quality.json says otherwise)
  --preflight   branch fresh? tools present? quality.json and limits; always exits 0
  --size-alarm  one line: running diff against the PR size limit; always exits 0
  --stop-hook   for an agent's Stop hook: --fast over what the session changed; exit 2 (once) while it fails
  --edit-hook   for an agent's PostToolUse hook: lint and type-check the edited file's language, exit 2 on failure;
                runs only where quality.json sets "edit_hook": true

options
  --base REF       branch to judge against (default: GITHUB_BASE_REF, else origin/HEAD, main, master)
  --advisory       report failures but exit 0
  --enforce        nothing passes unchecked (the CI enforce lane): a base that cannot be compared with exits 2, strict_missing
                   is on whatever quality.json says, a tool that does not answer fails, and so does a run of no step
  --json           machine-readable summary on stdout (command output goes to stderr)
  --summary-file F append a markdown summary (use $GITHUB_STEP_SUMMARY in CI)
  --help

exit: 0 pass, 1 check failed or ratchet broken, 2 usage error, invalid .github/quality.json, or (--enforce) a base that cannot be compared with`;

function parseArgs(argv) {
  const o = {
    mode: null,
    mutation: false,
    json: false,
    advisory: false,
    enforce: false,
    base: "",
    summaryFile: "",
    preflight: false,
    sizeAlarm: false,
    stopHook: false,
    editHook: false,
    help: false,
    only: null,
  };
  const bad = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fast" || a === "--full") {
      if (o.mode && o.mode !== a.slice(2)) bad.push("--fast and --full are exclusive");
      o.mode = a.slice(2);
    } else if (a === "--mutation") o.mutation = true;
    else if (a === "--json") o.json = true;
    else if (a === "--advisory") o.advisory = true;
    else if (a === "--enforce") o.enforce = true;
    else if (a === "--preflight") o.preflight = true;
    else if (a === "--size-alarm") o.sizeAlarm = true;
    else if (a === "--stop-hook") o.stopHook = true;
    else if (a === "--edit-hook") o.editHook = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--only") {
      if (!argv[i + 1]) bad.push("--only needs a value");
      else {
        const list = argv[++i]
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
        const unknown = list.filter((x) => !STEPS.includes(x) && x !== "lint:typed");
        if (!list.length || unknown.length)
          bad.push(
            `--only: unknown step ${unknown.map((x) => x.slice(0, 30)).join(", ") || "(empty)"} (steps: ${[...STEPS, "lint:typed"].join(", ")})`,
          );
        else o.only = [...new Set(list)];
      }
    } else if (a === "--base" || a === "--summary-file") {
      if (!argv[i + 1]) bad.push(`${a} needs a value`);
      else o[a === "--base" ? "base" : "summaryFile"] = argv[++i];
    } else bad.push(`unknown option ${a}`);
  }
  return { o, bad };
}

export function main(argv, cwd = process.cwd(), env = process.env) {
  const cleanups = [];
  try {
    const { o, bad } = parseArgs(argv);
    if (bad.length) {
      console.error(`check: ${bad.join("; ")}\n\n${HELP}`);
      return 2;
    }
    if (o.stopHook) return runHook(stopHook, o, cwd, env, cleanups);
    if (o.editHook) return runHook(editHook, o, cwd, env, cleanups);
    return mainRun(o, cwd, env, cleanups);
  } finally {
    for (const d of cleanups) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
}

function mainRun(o, cwd, env, cleanups) {
  enforced = Boolean(o.enforce);
  probed.clear();
  if (o.help) {
    console.log(HELP);
    return 0;
  }
  if (o.sizeAlarm) {
    try {
      console.log(sizeAlarm(cwd, o.base, env));
    } catch {
      /* a hook must never fail */
    }
    return 0;
  }
  if (o.preflight) {
    try {
      console.log(preflight(cwd, o.base, env));
    } catch {
      /* a hook must never fail */
    }
    return 0;
  }

  const mode = o.mode || "all";
  probeLimit = mode === "fast" ? HOOK_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS;
  const cfgFile = loadConfig(cwd);
  if (cfgFile.errors.length) {
    console.error(`check: .github/quality.json is invalid: ${cfgFile.errors.join("; ")}`);
    return 2;
  }

  const repo = isRepo(cwd);
  const base = resolveBase(cwd, o.base, env);
  const mb = base ? mergeBase(cwd, base) : null;
  // The ratchet needs the base's quality.json (from cwd, like the head's). If the base cannot be resolved, or its file is
  // unusable, nothing is checked against it; that is said loudly, never passed over. A base without the file is judged by
  // the built-in defaults: the change that adds the file may not loosen them.
  let baseRaw = null,
    adopting = false,
    was = null,
    unverified = null;
  const wanted = o.base || env.GITHUB_BASE_REF || "";
  if (!repo) unverified = "not a git repository";
  else if (!base)
    unverified = `base ref ${wanted ? `"${wanted.slice(0, 60)}" ` : ""}cannot be resolved (CI needs a checkout with full history, fetch-depth 0)`;
  else {
    let file = baseFile(cwd, base, ".github/quality.json");
    was = file.absent ? movedFrom(cwd, base) : null;
    if (was !== null) file = baseFile(repoTop(cwd), base, join(was, ".github/quality.json"));
    if (file.absent) {
      // lint_scope is the one choice the first file makes for itself: a repository with old findings adopts on its diffs.
      const { lint_scope } = cfgFile.raw;
      baseRaw = lint_scope ? { lint_scope } : {};
      adopting = true;
    } else if (file.error) unverified = `.github/quality.json at ${base} cannot be read`;
    else {
      try {
        const j = JSON.parse(file.text);
        const errs = validateQuality(j);
        if (errs.length)
          unverified = `.github/quality.json at ${base} is invalid (${errs.slice(0, 3).join("; ")})`;
        else baseRaw = j;
      } catch {
        unverified = `.github/quality.json at ${base} is not valid JSON`;
      }
    }
    if (!mb && !unverified)
      unverified = `no merge base between ${base} and HEAD, so what changed is unknown (CI needs a checkout with full history, fetch-depth 0)`;
  }
  const ratcheted = baseRaw
    ? ratchet(baseRaw, cfgFile.raw, o.enforce)
    : { violations: [], effective: withDefaults(cfgFile.raw, o.enforce) };
  // A merge takes HEAD's quality.json, not the working tree's, so that one is held to the base too. Not at commit time:
  // HEAD is then the commit before, and judging it would refuse the commit that repairs it.
  if (baseRaw && mode !== "fast" && hasRef(cwd, "HEAD")) {
    const head = committedQuality(cwd);
    if (head.error) unverified ??= ".github/quality.json cannot be read at HEAD";
    else if (head.fail) ratcheted.violations.push(`ratchet: ${head.fail} (as committed at HEAD)`);
    else {
      const first = head.raw.lint_scope ? { lint_scope: head.raw.lint_scope } : {};
      for (const v of ratchet(adopting ? first : baseRaw, head.raw, o.enforce).violations)
        if (!ratcheted.violations.includes(v))
          ratcheted.violations.push(`${v} (as committed at HEAD)`);
    }
  }
  // What Ruff, mypy and coverage look at is part of the bar too. Judged before any command has run.
  if (mb) {
    const settings = judgeSettings(cwd, mb, was, mode !== "fast" && hasRef(cwd, "HEAD"));
    ratcheted.violations.push(...settings.violations);
    unverified ??= settings.unverified ?? null;
  }
  // Where the check is enforced, no quality.json may let a step that could not run pass.
  const cfg = {
    ...ratcheted.effective,
    strict_missing: o.enforce || ratcheted.effective.strict_missing,
  };

  const stepsWanted = o.only ? [...o.only] : [...MODES[mode], ...(o.mutation ? ["mutation"] : [])];
  // test is planned before coverage whatever order --only names them in, since one can stand in for the other.
  const coverageAt = stepsWanted.indexOf("coverage");
  if (coverageAt !== -1 && coverageAt < stepsWanted.indexOf("test")) {
    stepsWanted.splice(coverageAt, 1);
    stepsWanted.splice(stepsWanted.indexOf("test") + 1, 0, "coverage");
  }
  const langs = o.hook?.lang ? [o.hook.lang] : detectLanguages(cwd);
  const rows = [];
  // A hook's caller reads stderr: everything a hooked run prints goes there.
  const toStderr = o.json || Boolean(o.hook);
  const say = (s) => (toStderr ? console.error(s) : console.log(s));

  let scope = null,
    scopeName = "";
  if (o.hook) {
    scope = o.hook.scope;
    scopeName = "session's";
  } else if (mode === "fast" && repo) {
    scope = stagedFiles(cwd);
    scopeName = "staged";
  } else if (cfg.lint_scope === "diff" && repo && mb) {
    scope = changedSince(cwd, mb);
    scopeName = "changed";
  }
  if (scopeName && scope === null)
    say(`note: git could not list the ${scopeName} files: the whole repository is checked`);

  let changedFile = "";
  const extra = {};
  if (cfg.floors.coverage_lines !== undefined)
    extra.QUALITY_COVERAGE_LINES = String(cfg.floors.coverage_lines);
  if (cfg.floors.mutation_score_min !== undefined)
    extra.QUALITY_MUTATION_SCORE_MIN = String(cfg.floors.mutation_score_min);
  // null: git could not list them, which is never handed on as "nothing changed".
  // Untracked files are in no diff, and are as new as anything that is.
  const toMutate = stepsWanted.includes("mutation") && mb ? withUntracked(cwd, mb) : undefined;
  if (toMutate) {
    const dir = mkdtempSync(join(tmpdir(), "check-changed-"));
    cleanups.push(dir);
    changedFile = join(dir, "changed-files.txt");
    writeFileSync(changedFile, `${toMutate.join("\n")}\n`);
    extra.QUALITY_BASE_REF = base;
    extra.QUALITY_CHANGED_FILES_FILE = changedFile;
  }
  const refusedEnv = [];
  const droppedEnv = [];
  const env2 = childEnv(env, extra, refusedEnv, droppedEnv);
  for (const k of new Set(refusedEnv))
    say(
      `note: CHECK_PASS_ENV names ${k.slice(0, 60)}, which looks like a secret: it is not passed to the commands`,
    );
  for (const k of new Set(droppedEnv))
    say(
      `note: CHECK_PASS_ENV names ${k.slice(0, 60)}, which --enforce does not pass to the commands`,
    );

  // A floor only counts where something enforces it. check.mjs enforces coverage_lines for
  // Python (pytest --cov-fail-under) and nothing else; the rest reach the repository's script as
  // an environment variable, which may ignore it. Say so rather than let a passing step imply it.
  const floorNote = (lang, step) => {
    const key =
      step === "coverage" ? "coverage_lines" : step === "mutation" ? "mutation_score_min" : null;
    if (!key || cfg.floors[key] === undefined || (key === "coverage_lines" && lang === "python"))
      return;
    const v = key === "coverage_lines" ? "QUALITY_COVERAGE_LINES" : "QUALITY_MUTATION_SCORE_MIN";
    rows.push({
      language: lang,
      step: "floor",
      status: "warn",
      detail: `floor set but not enforced for ${lang}: ${key}=${cfg.floors[key]} is only passed to the repository's script as ${v}`,
    });
  };

  const soften = (row, step) => {
    if (row.status === "fail" && cfg.advisory.includes(step)) {
      row.status = "warn";
      row.detail += " (advisory step)";
    }
  };
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const wantsCoverage = stepsWanted.includes("coverage") && !cfg.skip.includes("coverage");
  const delegated = new Map(); // languages whose test step is run by their coverage step
  let executed = 0; // steps whose command ran to an answer
  const nothingToDo = new Set(); // rows with no changed file of their language

  if (o.enforce && mb)
    for (const language of droppedLanguages(cwd, mb, langs))
      rows.push({
        language,
        step: "manifest",
        status: "missing",
        detail: `the base has ${MANIFESTS[language].join(" or ")} and this tree does not, but its source files remain`,
      });

  // A repository's own scripts can rewrite a baseline, remove the files it names, commit over HEAD or move the base, so
  // what is judged is taken before the first command. Git's names for commits are pinned for the same reason.
  const headCommit =
    (repo && git(cwd, "rev-parse", "--verify", "--quiet", "HEAD^{commit}").stdout.trim()) || null;
  // The index too: a file a command adds to it would be in neither commit, and its counts in neither side.
  const trackedFiles = names(git(cwd, "ls-files", "-z"));
  const tipCommit =
    base && git(cwd, "rev-parse", "--verify", "--quiet", `${base}^{commit}`).stdout.trim();
  const baseCommit = mb || tipCommit;
  const judging = stepsWanted.includes("ratchet") && !cfg.skip.includes("ratchet");
  // TypeScript's copies are judged at the ratchet step, when the files a command generates exist.
  const captured =
    judging && langs.includes("typescript")
      ? captureDebt(cwd, baseCommit, was, tipCommit, headCommit)
      : null;
  const verdicts = new Map(
    (judging ? langs.filter((l) => l !== "typescript" && ONLY.ratchet.includes(l)) : []).map(
      (l) => [
        l,
        judgeBaseline(
          cwd,
          baseCommit,
          LANG_DIR[l] ? loadLang(scriptDir, l).commands?.ratchet : undefined,
          was,
          base,
          headCommit,
        ),
      ],
    ),
  );

  for (const lang of langs) {
    let pkg = {};
    if (lang === "typescript") {
      try {
        pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
      } catch {
        pkg = {};
      }
    }
    const ctx = {
      cwd,
      pkg,
      cfg,
      scope,
      scopeName,
      base,
      mb,
      mode,
      enforce: o.enforce,
      env: env2,
      cleanups,
      toml: LANG_DIR[lang] ? loadLang(scriptDir, lang) : null,
    };
    for (const step of stepsWanted) {
      if (ONLY[step] && !ONLY[step].includes(lang)) continue;
      const row = { language: lang, step, status: "skip", detail: "" };
      rows.push(row);
      if (step === "lint:typed" && mode === "fast" && !o.only) {
        rows.pop();
        if (typeof pkg.scripts?.["lint:typed"] === "string") {
          row.detail = "typed ESLint rules run in --full and CI, not at commit";
          rows.push(row);
        }
        continue;
      }
      if (cfg.skip.includes(stepKey(step))) {
        row.detail = "skipped in quality.json";
        continue;
      }
      if (step === "mutation" && !mb) {
        row.status = "missing";
        row.detail = `no ${base ? "merge base" : "base ref"} to scope the mutation run against (use --base)`;
        continue;
      }
      if (step === "mutation" && toMutate === null) {
        row.status = "missing";
        row.detail = "git could not list the changed files";
        continue;
      }
      if (step === "mutation" && toMutate?.length === 0 && lang !== "rust") {
        row.detail = "no changes against base";
        continue;
      }
      // The coverage step runs the suite itself, so with it in the run the test step must not run it a second time.
      if (
        step === "test" &&
        wantsCoverage &&
        (lang === "typescript" || lang === "python") &&
        plan(lang, "coverage", ctx).cmd
      ) {
        row.status = "delegated";
        row.delegated_to = "coverage";
        row.detail = `run by the coverage step (${lang === "typescript" ? "test:coverage" : "pytest --cov"}); the suite runs once`;
        delegated.set(lang, row);
        continue;
      }
      if (step === "ratchet" && lang === "typescript") {
        const debtOf = (copies) =>
          typescriptDebt(cwd, baseCommit, was, tipCommit, base, headCommit, trackedFiles, copies);
        // The current copies are judged too: a command must not leave a raised one behind.
        const debt = eitherDebt(debtOf(captured), debtOf(null));
        if (!debt) {
          rows.pop();
          continue;
        }
        row.status = debt.fail
          ? "fail"
          : debt.unknown
            ? cfg.strict_missing
              ? "missing"
              : "warn"
            : debt.behind
              ? "warn"
              : "pass";
        row.detail = [debt.fail, debt.unknown, debt.note, debt.behind].filter(Boolean).join("; ");
        if (row.status !== "missing") executed++;
        soften(row, step);
        continue;
      }
      let baseline = {};
      if (step === "ratchet") {
        baseline = verdicts.get(lang);
        if (baseline.fail) {
          row.status = "fail";
          row.detail = baseline.fail;
          soften(row, step);
          continue;
        }
      }
      silent = [];
      const p = plan(lang, step, ctx);
      if (!p.cmd && !p.shell) {
        row.status = p.status;
        row.detail = p.detail || "";
        if (p.noFiles) nothingToDo.add(row);
        if (p.status === "na") floorNote(lang, step);
        // No answer is not "not installed": say what happened, and never let it pass where the check is enforced.
        if (p.status === "missing" && silent.length) {
          row.detail = `${silent[0]} gave no answer within ${probeLimit / 1000} s, so whether the tool is there is unknown`;
          if (o.enforce) row.status = "fail";
        }
        continue;
      }
      let r;
      if (p.ratchet && p.shell) p.shell = holdBaseline(p.shell, baseline, cleanups);
      if (p.shell) {
        // sh -c runs only the repo-owned command strings from standards/<language>/commands.toml next to this file (see tomlPlan).
        const shellEnv = { ...env2, ...p.env };
        r = { status: "pass", ms: 0 };
        for (const c of p.shell) {
          const one = runCmd(["sh", "-c", c.text], cwd, shellEnv, toStderr, c.text);
          r = { ...one, ms: r.ms + one.ms };
          if (one.status !== "pass") {
            r.detail = `${c.key}: ${one.detail}`;
            const gone = one.detail === "exit 127" && absentCommand(c.text, cwd, shellEnv);
            if (gone) {
              r.status = "missing";
              r.detail = `${c.key}: ${gone}: command not found (exit 127)`;
            }
            break;
          }
        }
      } else r = runCmd(p.cmd, cwd, env2, toStderr);
      Object.assign(row, r);
      if (row.status !== "missing") executed++;
      if (p.skipOnExit3 && row.status === "fail" && row.detail === "exit 3") {
        row.status = "skip";
        row.detail = "no changed source file to mutate";
      }
      if (p.ratchet) downgradeRatchet(row, cfg.strict_missing);
      if (baseline.unknown && row.status === "pass") {
        row.status = cfg.strict_missing ? "missing" : "warn";
        row.detail = baseline.unknown;
      }
      if (baseline.behind && row.status === "pass") row.status = "warn";
      for (const extra of [baseline.note, baseline.behind])
        if (extra) row.detail = `${row.detail ? `${row.detail}; ` : ""}${extra}`;
      if (p.note) row.detail = `${row.detail ? `${row.detail}; ` : ""}${p.note}`;
      // When coverage ran the suite for the test step, its failure is a failure of the tests: it is advisory only if `test` is.
      const counted = step === "coverage" && delegated.has(lang) ? "test" : stepKey(step);
      if (step === "coverage" && counted === "test" && row.status === "fail")
        row.detail += " (the suite ran here: counted as the test step)";
      soften(row, counted);
      if (step === "coverage" && delegated.has(lang)) {
        // The test row mirrors the run that executed the suite, so a JSON reader sees the suite's result, not "skip".
        const t = delegated.get(lang);
        t.status = row.status === "skip" || row.status === "missing" ? "delegated" : row.status;
        t.detail = `run by the coverage step; ${row.status === "pass" ? "passed" : row.status === "missing" ? "the coverage step could not run" : row.status}${row.detail ? ` (${row.detail})` : ""}`;
      }
      if (row.status !== "missing") floorNote(lang, step);
    }
  }

  o.hook?.unchecked.push(
    ...rows.filter((r) => r.status === "missing").map((r) => `${r.language} ${r.step}`),
    ...uncovered(cwd, o.hook.scope, langs),
  );

  o.hook?.warned.push(
    ...rows.filter((r) => r.status === "warn").map((r) => `${r.language} ${r.step}`),
  );

  // ---- summary
  const label = {
    delegated: "DELEGATED",
    pass: "PASS",
    fail: "FAIL",
    warn: "WARN",
    missing: "MISSING",
    skip: "SKIP",
    na: "N/A",
  };
  const failing = rows.filter(
    (r) => r.status === "fail" || (r.status === "missing" && cfg.strict_missing),
  );
  const problems = [...ratcheted.violations];
  // Fail closed in one direction only: a head file that asks for strict_missing is believed when the base cannot be read.
  // A hook outside Git has no base to compare with, and the agent cannot make one: it is named, not failed.
  if (o.hook && !repo) o.hook.unchecked.push("the ratchet (not a Git repository)");
  else if (unverified && cfgFile.raw && cfgFile.raw.strict_missing === true)
    problems.push(`strict_missing: the ratchet could not be verified (${unverified})`);
  else if (o.hook && unverified) o.hook.unchecked.push(`the ratchet (${unverified})`);
  if (!langs.length) {
    say(
      "check: no supported language found (looked in this directory for package.json, pyproject.toml/setup.py/setup.cfg/requirements.txt, Cargo.toml, go.mod)",
    );
    if (cfg.strict_missing) problems.push("strict_missing: no language found");
  }
  // A change with no file for any step asked for (documents only, under lint_scope "diff") has nothing to run. The
  // change itself must be there: an empty one can be a base that is wrong.
  const outOfScope =
    scopeName === "changed" &&
    scope !== null &&
    rows.length > 0 &&
    rows.every((r) => nothingToDo.has(r)) &&
    Boolean(git(cwd, "diff", "--name-only", mb, "--").stdout.trim());
  if (o.enforce && !executed && !outOfScope)
    problems.push(
      `--enforce: no step ran, so nothing was checked${mode === "fast" && !o.only ? " (--fast looks at staged files, and a CI checkout has none: use the full or the default mode)" : ""}`,
    );
  say("");
  say(`check (${mode}${o.mutation ? " + mutation" : ""}) base: ${base || "none"}`);
  for (const r of rows)
    say(
      `${label[r.status].padEnd(8)} ${r.language.padEnd(11)} ${r.step.padEnd(10)} ${r.detail || ""}`.trimEnd(),
    );
  for (const v of problems) say(`FAIL     ${v}`);
  if (unverified)
    say(
      `WARN     ratchet NOT VERIFIED: ${unverified}; the comparison with the base is not complete${o.enforce && !o.advisory ? " (--enforce: failing)" : ""}`,
    );
  if (adopting)
    say(
      "note: no .github/quality.json at the base commit: this one is held to the built-in defaults",
    );
  if (was !== null && !adopting)
    say(`note: this directory was ${was} at the base commit: held to what that one had`);
  const failed = failing.length > 0 || problems.length > 0;
  const unusable = Boolean(unverified) && o.enforce && !o.advisory;
  const exit = unusable ? 2 : failed && !o.advisory ? 1 : 0;
  say(
    `result: ${failed || unusable ? "FAIL" : "PASS"}${failed && o.advisory ? " (advisory run: not enforced, exit 0)" : ""}`,
  );

  if (o.json)
    console.log(
      JSON.stringify(
        {
          result: failed || unusable ? "fail" : "pass",
          mode,
          base,
          ratchet: { verified: !unverified, reason: unverified },
          steps: rows,
          violations: problems,
          effective: cfg,
        },
        null,
        2,
      ),
    );
  if (o.summaryFile) {
    const md = [
      `### Quality check (${mode}${o.mutation ? " + mutation" : ""})`,
      "",
      "| | language | step | detail |",
      "|---|---|---|---|",
      ...rows.map(
        (r) =>
          `| ${label[r.status]} | ${r.language} | ${r.step} | ${(r.detail || "").replace(/\|/g, "/")} |`,
      ),
      ...problems.map(
        (v) =>
          `| FAIL | | ${ratcheted.violations.includes(v) ? "ratchet" : "check"} | ${v.replace(/\|/g, "/")} |`,
      ),
      ...(unverified
        ? [`| WARN | | ratchet | not verified: ${unverified.replace(/\|/g, "/")} |`]
        : []),
      "",
      `**${failed || unusable ? "FAIL" : "PASS"}**${failed && o.advisory ? " (advisory: not enforced)" : ""}`,
      "",
    ].join("\n");
    try {
      appendFileSync(o.summaryFile, md);
    } catch {
      /* summary is a courtesy */
    }
  }
  return exit;
}

const invoked =
  process.argv[1] &&
  (() => {
    try {
      return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return false;
    }
  })();
if (invoked) process.exitCode = main(process.argv.slice(2));
