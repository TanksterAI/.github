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
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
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
  "obfuscation",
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
  "shipped_ui",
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
    "obfuscation",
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
  ratchet: ["python", "rust", "go"],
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
  if (
    "shipped_ui" in q &&
    (!Array.isArray(q.shipped_ui) || !q.shipped_ui.length || !q.shipped_ui.every(isSubdirectory))
  )
    errs.push('"shipped_ui" must be a non-empty list of directories below this one');
  if ("trunk" in q && typeof q.trunk !== "boolean") errs.push('"trunk" must be true or false');
  if ("edit_hook" in q && typeof q.edit_hook !== "boolean")
    errs.push('"edit_hook" must be true or false');
  return errs;
}

const isSubdirectory = (d) =>
  typeof d === "string" &&
  /^[^/-]/.test(d) &&
  !d.split("/").some((part) => part === ".." || part === ".");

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
  if (base.shipped_ui && !head.shipped_ui) violations.push("ratchet: shipped_ui was removed");
  else if (base.shipped_ui) {
    const trim = (d) => d.replace(/\/+$/, "");
    const kept = new Set(head.shipped_ui.map(trim));
    for (const d of base.shipped_ui.map(trim))
      if (!kept.has(d)) violations.push(`ratchet: shipped_ui lost "${d}"`);
  }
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
  e.GIT_NO_REPLACE_OBJECTS = "1"; // a commit is what its id says, whatever a command has put in refs/replace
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
      ["diff", "--cached", "--relative", "--name-only", "--diff-filter=ACMR", "-z", "--"],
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
      "--diff-filter=ACMR",
      "-z",
      mb,
      "--",
    ),
  );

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
function movedFrom(cwd, ref) {
  const ls = git(cwd, "ls-tree", "-r", "-z", "--full-tree", "--name-only", ref);
  if (ls.status !== 0) return null;
  const top = repoTop(cwd);
  for (const f of ls.stdout.split("\0")) {
    const m = /^(?:(.*)\/)?\.github\/quality\.json$/.exec(f);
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
function probe(cwd, cmd, args = ["--version"]) {
  const line = [...cmd, ...args].join(" ");
  const key = `${cwd}\0${line}`;
  if (!probed.has(key))
    probed.set(
      key,
      spawnSync(cmd[0], [...cmd.slice(1), ...args], {
        cwd,
        encoding: "utf8",
        env: childEnv(process.env),
        timeout: probeLimit,
        // A tool that ignores SIGTERM must not outlast the limit.
        killSignal: "SIGKILL",
      }),
    );
  const r = probed.get(key);
  if (r.error && r.error.code === "ETIMEDOUT") silent.push(line);
  return !r.error && r.status === 0 ? r : null;
}
/** The command that starts a Python tool. A uv repository's tools live in the environment uv manages, so that is asked first. */
function pyTool(cwd, tool) {
  const uv = existsSync(join(cwd, "uv.lock")) ? [["uv", "run", "--frozen", tool]] : [];
  for (const c of [...uv, [tool], ["python3", "-m", tool], ["python", "-m", tool]])
    if (probe(cwd, c)) return c;
  return null;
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
    if (!probe(cwd, ["cargo"])) return missing("cargo");
    const tool = {
      format: "fmt",
      lint: "clippy",
      ratchet: "clippy",
      test: "nextest",
      deps: "deny",
      mutation: "mutants",
    }[step];
    const gone = tool && !probe(cwd, ["cargo", tool]) ? missing(`cargo ${tool}`) : null;
    if (gone) return gone;
    if (T.channel) env.RUSTUP_TOOLCHAIN = T.channel;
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
    if (!git(cwd, "diff", ctx.mb, "--").stdout.trim())
      return { status: "skip", detail: "no changes against base" };
    env.BASE_REF = base;
  }
  const shell = keys.map((k) => ({ key: k, ...withTrustedScripts(text(k), ctx) }));
  const own = [...new Set(shell.flatMap((c) => c.own))];
  return {
    shell,
    env,
    note: own.length
      ? [T.versionsNote, `ran the repository's own ${own.join(", ")}: no pinned or base copy`]
          .filter(Boolean)
          .join("; ")
      : T.versionsNote,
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
      return { cmd: [...mypy, ...(/\[tool\.mypy\][^[]*\nfiles\s*=/.test(toml) ? [] : ["."])] };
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
        return { cmd: [...locked(py), wrapper, "--base", base, "--run"], skipOnExit3: true };
      return {
        cmd: [...m, "run"],
        note: "unscoped: no mutmut-diff.py wrapper found, so mutmut mutates everything",
      };
    }
  }

  return { status: "na", detail: "not defined" };
}

// ------------------------------------------------------------------ shipped UI

// Shipped UI is obfuscated by default. It is judged by what was built, whichever tool built it: an obfuscator hides the
// source's string literals, while a copy, a bundle or a minifier keeps them as they were written.
const UI_PACKAGES = [
  "react-dom",
  "next",
  "astro",
  "vue",
  "svelte",
  "solid-js",
  "preact",
  "@angular/core",
];
// Never first-party shipped code: dependencies and vendored copies, the repository's own tooling (its root scripts/ and
// standards/), tests, test harnesses, examples and docs.
const NOT_SHIPPED =
  /^(standards|scripts)\/|(^|\/)(node_modules|vendor|vendored|third[_-]party|tests?|__tests__|e2e|fixtures|examples?|docs|stories|benchmarks?|([\w.]+-)?harness)\/|(^|\/)(test_[^/]*\.py|[^/]*_test\.(py|go)|conftest\.py)$|\.(test|spec|stories|pw|config|d|min)\.[^/]+$/;
const UI_SOURCE = /\.([cm]?[jt]sx?|vue|svelte|astro)$/;
const SERVER_SOURCE = /\.([cm]?[jt]sx?|py|rb|go|rs|php)$/;
const PAGE = /\.(html?|hbs|handlebars|ejs|njk|j2|jinja2?|liquid|mustache)$/;
// A script tag in a page, and in the source of a server that writes one: there, one with its code in it.
// Tags are read attribute by attribute: data is told by the script's type alone, and neither a data-type nor a quoted
// value is one. A template's own tags may sit among the attributes. `<%` ends at its first `%>`, as ERB and EJS end it;
// `<?` ends at its first `?>` outside a string or comment. Each block can be read only one way: one that could run on
// into the next would take exponential time over a tag that never closes.
const PHP_BLOCK = [
  /"(?:\\[\s\S]|[^"\\])*"/,
  /'(?:\\[\s\S]|[^'\\])*'/,
  /`(?:\\[\s\S]|[^`\\])*`/,
  /\/\*(?:(?!\*\/)[\s\S])*\*\//,
  // A line comment ends with its line or its block.
  /(?:\/\/|#(?!\[))(?:(?!\?>)[^\n])*(?=\n|\?>)/,
  // A heredoc or nowdoc, up to the first line that starts with its label: its body's quotes pair with nothing.
  /<<<[ \t]*(?<mark>["']?)(?<label>[A-Za-z_]\w*)\k<mark>\r?\n(?:(?![ \t]*\k<label>(?!\w))[^\n]*\n)*[ \t]*\k<label>(?!\w)/,
  // Any other character. `<<<` is left to the line above, so that a block is read only one way.
  /(?!\?>|\/[/*]|#(?!\[)|<<<)[^"'`]/,
]
  .map((part) => part.source)
  .join("|");
const SCRIPT_TAG = new RegExp(
  String.raw`<script(?=[\s/>])((?:"[^"]*"|'[^']*'|<%(?:(?!%>)[\s\S])*%>|<\?(?:${PHP_BLOCK})*\?>|[^"'<>])*)>`,
  "gi",
);
const ATTRIBUTE = /([^\s"'=/<>]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g;
// HTML ignores a repeated attribute: the first one counts, so the entries go in last first.
const attributes = (tag) =>
  new Map(
    [...tag.replace(/\\(["'])/g, "$1").matchAll(ATTRIBUTE)]
      .map(([, name, value = ""]) => [name.toLowerCase(), value])
      .reverse(),
  );
const isData = (attrs) => /json|speculationrules/i.test(attrs.get("type") ?? "");
const hasPageScript = (html) =>
  [...html.matchAll(SCRIPT_TAG)].some(([, tag]) => !isData(attributes(tag)));
// Nothing between the tags, or a tag name a source only quotes.
const NO_CODE = /^(\s*<\/script|["'`]\s*[),\]}])/i;
const writesScript = (code) =>
  [...code.matchAll(SCRIPT_TAG)].some((m) => {
    const attrs = attributes(m[1]);
    return !isData(attrs) && (attrs.has("src") || !NO_CODE.test(code.slice(m.index + m[0].length)));
  });
// What makes such a source a page's and not a sanitiser's or a parser's, which name the tag too.
const PAGE_SHELL = /<!doctype html|<html[\s>]|<\/head>|<body[\s>]|<\/body>/i;
// A block comment that closes before the code on its line hides none of it.
const LEADING_COMMENT = /^[ \t]*(?:(?:\/\*.*?)?\*\/[ \t]*)+/gm;
const COMMENT_LINE = /^\s*(\/\/|\/?\*|#).*$/gm;
const uncommented = (code) => code.replace(LEADING_COMMENT, "").replace(COMMENT_LINE, "");
const BUILT_SCRIPT = /\.[cm]?js$/;
// Every quoted string, whatever its length, so that quotes stay paired and the code between two is never taken for one.
const LITERAL = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
// Comment lines, and the module paths of imports and re-exports, which a bundler removes: only the declaration goes,
// not what follows it on its line.
const COMMENT_ONLY = /^\s*(\/\/|\/?\*)/;
const MODULE_DECLARATION =
  /^\s*(?:(?:import\b(?!\s*[(.])[^"';]*|export\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\b\s*|\}\s*from\s*)(?:"[^"]*"|'[^']*')|import\b(?!\s*[(.])[^"';]*$)[ \t]*\)?;?/;
// Strings and line comments are matched so that a `/*` inside one opens nothing, and so is a block comment only where
// one is written: at a line's start or after a space or punctuation, never inside a regex such as /\/*/ or [/*].
const STRING_OR_COMMENT =
  /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|(?<![^\s;,(){}=])\/\*[\s\S]*?(?:\*\/|$)/g;
// A comment that never closes is left as it is.
const withoutBlockComments = (code) =>
  code.replace(STRING_OR_COMMENT, (part) =>
    part.startsWith("/*") && part.length >= 4 && part.endsWith("*/")
      ? ` ${part.replace(/[^\n]/g, "")}`
      : part,
  );
// An obfuscator may leave a few literals as they were, so one file is
// readable only when nearly all of a handful are there. Files too small to judge alone are judged together.
const READABLE_SHARE = 0.8;
const FILE_SAMPLE = 5;
const POOLED_SAMPLE = 8;
const WHOLE_SAMPLE = 40;

const readText = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};
const readJson = (file) => {
  try {
    return JSON.parse(readText(file)) ?? {};
  } catch {
    return {};
  }
};

/** The repository's own shipped-code candidates: a package it publishes (a library, a design system) is exempt. */
function firstParty(cwd, files) {
  // Each package's directory, and whether it is published. A bare marker such as {"type":"module"} is not a package.
  const packages = files
    .filter((f) => basename(f) === "package.json")
    .flatMap((f) => {
      const pkg = readJson(join(cwd, f));
      const peers = UI_PACKAGES.some((p) => pkg.peerDependencies?.[p]);
      const published = pkg.private !== true && Boolean(pkg.publishConfig || peers);
      const own =
        published ||
        ["name", "private", "scripts", "dependencies", "devDependencies"].some((k) => k in pkg);
      return own ? [{ dir: f.slice(0, -"package.json".length), published }] : [];
    })
    .sort((a, b) => b.dir.length - a.dir.length);
  // A file belongs to the nearest package: a published root does not exempt a private workspace under it.
  const exempt = (f) => packages.find((p) => f.startsWith(p.dir))?.published;
  return files.filter((f) => !NOT_SHIPPED.test(f) && !exempt(f));
}

/** Why this repository ships a browser UI, or null. */
export function findUi(cwd, files) {
  for (const f of firstParty(cwd, files)) {
    const name = basename(f);
    const text = () => readText(join(cwd, f));
    if (name === "index.html") return f;
    if (PAGE.test(name) && hasPageScript(text())) return `${f} is a page with a script`;
    if (name === "manifest.json" && /"manifest_version"/.test(text())) return f;
    if (SERVER_SOURCE.test(name)) {
      const code = uncommented(text());
      if (writesScript(code) && PAGE_SHELL.test(code)) return `${f} writes a page with a script`;
    }
    if (name !== "package.json") continue;
    const pkg = readJson(join(cwd, f));
    const found = UI_PACKAGES.find((p) => pkg.dependencies?.[p] || pkg.devDependencies?.[p]);
    if (found) return `${f} depends on ${found}`;
  }
  return null;
}

const SCRIPT_ELEMENT = new RegExp(`${SCRIPT_TAG.source}(?<body>[\\s\\S]*?)</script\\s*>`, "gi");
const inlineScripts = (html) =>
  [...html.matchAll(SCRIPT_ELEMENT)]
    .filter((m) => m.groups.body.trim() && !isData(attributes(m[1])))
    .map((m) => m.groups.body);

/** The scripts a browser would be sent from a built directory, inline ones included. */
function shippedScripts(dir) {
  let entries;
  try {
    // Paths, not Dirents: Dirent.parentPath is missing before Node 20.12, and a repository may pin an older one.
    entries = readdirSync(dir, { recursive: true });
  } catch {
    return null;
  }
  const out = { pages: 0, scripts: [], mapped: [] };
  for (const name of entries) {
    const file = join(dir, name);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    if (BUILT_SCRIPT.test(name)) {
      const script = readText(file);
      out.scripts.push(script);
      out.mapped.push(...inlineMapped(script));
    } else if (/\.html?$/i.test(name)) {
      const page = readText(file);
      out.pages++;
      out.scripts.push(...inlineScripts(page));
      out.mapped.push(...inlineMapped(page));
    } else if (name.endsWith(".map")) out.mapped.push(...mappedSources(readText(file)));
  }
  return out;
}

// A map written into the script itself, as base64 or percent-encoded. The payload is only looked ahead at, so one
// that runs on into minified code does not hide the next.
const INLINE_MAP =
  /sourceMappingURL=data:application\/json((?:;[^;,\s"'`]*)*),(?=((?:[^\s"`<\\]|\\')+))/g;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}/;
// One percent-encoded character: its bytes are decoded together, and whatever is no character is left as it is.
const ENCODED = /%[0-7][\da-f]|%[c-f][\da-f](?:%[89ab][\da-f]){1,3}/gi;
const decoded = (text) =>
  text.replace(ENCODED, (bytes) => {
    try {
      return decodeURIComponent(bytes);
    } catch {
      return bytes;
    }
  });
/** The JSON object the text starts with, up to its closing brace, or "". Read once, whatever follows it. */
function leadingObject(text) {
  if (!text.trimStart().startsWith("{")) return "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(0, i + 1);
  }
  return "";
}
// In a block comment or a quoted string, code may follow the payload with no space between: base64 ends at its own
// alphabet, and percent-encoded JSON at the brace that closes it. In a single-quoted string an apostrophe is \'.
const inlineMapped = (text) =>
  [...text.matchAll(INLINE_MAP)].flatMap(([, params, data]) =>
    mappedSources(
      params.includes(";base64")
        ? Buffer.from(data.match(BASE64)[0], "base64").toString()
        : leadingObject(decoded(data.replaceAll("\\'", "'"))),
    ),
  );

/** The sources a source map carries: shipped beside a script, they are what the obfuscator was to hide. */
function mappedSources(text) {
  const contents = (map) => [
    ...(map?.sourcesContent ?? []),
    ...(map?.sections ?? []).flatMap((section) => contents(section.map)),
  ];
  try {
    return contents(JSON.parse(text)).filter((c) => typeof c === "string");
  } catch {
    return [];
  }
}

function literalsOf(text) {
  const found = new Set();
  for (let line of withoutBlockComments(text).split("\n")) {
    if (COMMENT_ONLY.test(line)) continue;
    while (MODULE_DECLARATION.test(line)) line = line.replace(MODULE_DECLARATION, "");
    for (const [, double, single, template] of line.matchAll(LITERAL)) {
      const s = double ?? single ?? template;
      // Short, escaped and interpolated strings are not evidence: a build may write them differently.
      if (s.length >= 10 && !s.includes("\\") && !s.includes("${")) found.add(s);
    }
  }
  return [...found];
}

/** The source files whose literals are still readable in the shipped scripts, and how many literals there were. */
export function readableSources(sources, shipped) {
  const readable = [];
  const small = { files: [], total: 0, seen: 0 };
  let total = 0;
  for (const { path, text } of sources) {
    const literals = literalsOf(text);
    const whole = text.trim();
    // Copied as it is, however few literals it has.
    if (whole.length >= WHOLE_SAMPLE && shipped.some((s) => s.includes(whole))) {
      readable.push(path);
      continue;
    }
    const seen = literals.filter((l) => shipped.some((s) => s.includes(l))).length;
    total += literals.length;
    if (literals.length >= FILE_SAMPLE) {
      if (seen >= literals.length * READABLE_SHARE) readable.push(path);
    } else {
      // Every small file counts, or the few literals an obfuscator left would be the whole pool.
      if (seen) small.files.push(path);
      small.total += literals.length;
      small.seen += seen;
    }
  }
  if (small.seen >= POOLED_SAMPLE && small.seen >= small.total * READABLE_SHARE)
    readable.push(...small.files);
  return { readable: [...new Set(readable)], total };
}

/** The verdict on a UI repository: it builds it, then reads what the build left in quality.json's shipped_ui. */
function judgeShippedUi({ cwd, files, shipped, why, build }) {
  if (!shipped)
    return {
      status: "missing",
      detail: `this repository ships a UI (${why}) but quality.json names no "shipped_ui" directory`,
    };
  const built = build();
  if (built && built.status !== "pass")
    return { status: "fail", detail: `the build script: ${built.detail}` };
  const dirs = shipped.map((d) => d.replace(/\/+$/, ""));
  const below = (f) => dirs.some((d) => f.startsWith(`${d}/`));
  const own = firstParty(cwd, files.all);
  // The scripts a file sends inside a page: a template's, or those of a server's source that writes one.
  const inline = (path) => {
    if (PAGE.test(path)) return inlineScripts(readText(join(cwd, path)));
    if (!SERVER_SOURCE.test(path) || UI_SOURCE.test(path)) return [];
    const code = uncommented(readText(join(cwd, path)));
    return PAGE_SHELL.test(code) ? inlineScripts(code) : [];
  };
  const tracked = new Set(files.tracked);
  const committed = own.find(
    (f) => below(f) && tracked.has(f) && (UI_SOURCE.test(f) || inline(f).length),
  );
  if (committed)
    return {
      status: "fail",
      detail: `${committed} is shipped as it was written: build into another directory`,
    };
  const scripts = [];
  const mapped = [];
  for (const d of dirs) {
    const found = shippedScripts(join(cwd, d));
    if (!found || (!found.pages && !found.scripts.length))
      return { status: "missing", detail: `"${d}" holds no built script or page` };
    scripts.push(...found.scripts);
    mapped.push(...found.mapped);
  }
  if (!scripts.length && !mapped.length) return { status: "pass", detail: "no script is shipped" };
  const sources = own
    .filter((f) => !below(f))
    .flatMap((path) =>
      UI_SOURCE.test(path)
        ? [{ path, text: readText(join(cwd, path)) }]
        : inline(path).map((text) => ({ path, text })),
    );
  const { readable, total } = readableSources(sources, [...scripts, ...mapped]);
  if (readable.length)
    return {
      status: "fail",
      detail: `shipped readable: ${readable.slice(0, 5).join(", ")}${readable.length > 5 ? ` and ${readable.length - 5} more` : ""}`,
    };
  if (total < FILE_SAMPLE)
    return {
      status: "missing",
      detail: "too few string literals in the source to judge the build",
    };
  return { status: "pass", detail: `${scripts.length} shipped script(s) do not show the source` };
}

/** Whether the base names shipped directories: removing them is the ratchet's to report, UI detected or not. */
function baseNamesShippedUi(cwd, base) {
  if (!base) return false;
  let file = baseFile(cwd, base, ".github/quality.json");
  const was = file.absent ? movedFrom(cwd, base) : null;
  if (was !== null) file = baseFile(repoTop(cwd), base, join(was, ".github/quality.json"));
  try {
    return Boolean(JSON.parse(file.text)?.shipped_ui);
  } catch {
    return false;
  }
}

/** The build, run by what installed the dependencies: Yarn's Plug'n'Play has no node_modules for npm to find. */
function buildCommand(cwd) {
  if (existsSync(join(cwd, "pnpm-lock.yaml"))) return ["pnpm", "run", "build"];
  if (existsSync(join(cwd, "yarn.lock"))) return ["yarn", "run", "build"];
  return ["npm", "run", "--silent", "build"];
}

/**
 * A package manager's config naming a variable nobody set stops Yarn before the build (.npmrc for Classic, .yarnrc.yml
 * for later releases). The check passes no token on, so each such name is given an empty value.
 */
function blankPlaceholders(cwd, env) {
  const files = [cwd, env.HOME ?? ""].flatMap((dir) => [
    join(dir, ".npmrc"),
    join(dir, ".yarnrc.yml"),
  ]);
  const names = files.flatMap((f) => [...readText(f).matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]));
  return { ...Object.fromEntries(names.map((n) => [n, ""])), ...env };
}

/** The obfuscation row, or null for a repository with no UI. A skipped one builds nothing. */
function shippedUiRow({ cwd, shipped, skip, built, env, toStderr }) {
  const list = (...args) => names(git(cwd, "ls-files", "-z", ...args));
  const tracked = list("--cached");
  const all = list("--cached", "--others", "--exclude-standard");
  const row = { language: "repo", step: "obfuscation" };
  if (!tracked || !all)
    return { ...row, status: "missing", detail: "git could not list the files" };
  const why = shipped ? "shipped_ui" : findUi(cwd, all);
  if (!why) return null;
  if (skip) return { ...row, status: "skip", detail: "skipped in quality.json" };
  // --built judges what an earlier step left, so that a second build cannot replace what is about to be shipped.
  const build = () =>
    !built && readJson(join(cwd, "package.json")).scripts?.build
      ? runCmd(buildCommand(cwd), cwd, blankPlaceholders(cwd, env), toStderr)
      : null;
  return { ...row, ...judgeShippedUi({ cwd, files: { tracked, all }, shipped, why, build }) };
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
 * working tree, so a pull request that raises a number or deletes the file would set its own bar.
 * { fail } the bar was loosened, { unknown } it cannot be compared, { note }, { behind } the tip of the base has since
 * lowered it, or {}; with each, { file, text }: its name and the contents that were judged (null when there is none).
 */
function baselineCheck(cwd, ref, command, from = null, tip = null, commit = null) {
  const file = (/--baseline ([\w./-]+)/.exec(command || "") || [])[1] || "ratchet-baseline.json";
  const parse = (text) => {
    try {
      const j = JSON.parse(text);
      return j &&
        typeof j === "object" &&
        !Array.isArray(j) &&
        Object.values(j).every((v) => Number.isInteger(v) && v >= 0)
        ? j
        : null;
    } catch {
      return null;
    }
  };
  // From the commit under review where CI names one, else from the working tree.
  const held = commit ? baseFile(cwd, commit, file) : null;
  const there = held ? !held.absent : existsSync(join(cwd, file));
  let text = held?.text ?? null;
  try {
    if (!held) text = readFileSync(join(cwd, file), "utf8");
  } catch {
    /* absent, or reported below */
  }
  const judged = (verdict) => ({ ...verdict, file, text });
  const at = from === null ? [cwd, file] : [repoTop(cwd), join(from, file)];
  const was = ref ? baseFile(at[0], ref, at[1]) : { error: true };
  if (was.error) return judged({ unknown: `${file} could not be read at the base commit` });
  if (was.absent)
    return judged(
      there
        ? { note: `${file} is not at the base commit: this change sets its numbers, review them` }
        : {},
    );
  if (!there) return judged({ fail: `${file} was deleted (the base commit has it)` });
  const base = parse(was.text);
  if (!base)
    return judged({ unknown: `${file} at the base commit is not an object of rule to count` });
  const head = text === null ? null : parse(text);
  if (!head) return judged({ fail: `${file} is not an object of rule to count` });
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
  const latest = now?.text === undefined ? null : parse(now.text);
  const lowered = latest ? above(latest) : [];
  return judged(
    lowered.length
      ? {
          behind: `${tip} has since lowered ${file} (${list(lowered, (k) => `${head[k]} -> ${count(latest, k)}`)}): this run compared with where the branch left it, so merge ${tip} in`,
        }
      : {},
  );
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
      cur = [];
      byPath.set(ln === "+++ /dev/null" ? old : patchName(ln.slice(4)), cur);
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

/**
 * The commit under review and, for a pull request or merge queue, the base it is compared with. CI names both from its
 * own context (CHECK_COMMIT, CHECK_BASE), so commands run earlier in the job cannot change which policy is judged by
 * editing files or moving refs. Only under --enforce; null when unnamed, { error } when either cannot be read.
 */
function reviewedCommit(cwd, o, env) {
  const commit = o.enforce ? env.CHECK_COMMIT : "";
  if (!commit) return null;
  const read = (id) => {
    const object = /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(id)
      ? git(cwd, "cat-file", "commit", id)
      : null;
    return object?.status === 0 ? object.stdout : null;
  };
  const gone = (what, id) => ({
    error: `the ${what} (${id.slice(0, 64)}) is not in this checkout`,
  });
  const text = read(commit);
  if (text === null) return gone("commit under review", commit);
  if (o.base) return { commit, base: null };
  // A merge queue names its base: with the rebase method the commit's parent is the pull request's own earlier commit.
  if (env.GITHUB_EVENT_NAME === "merge_group" && env.CHECK_BASE)
    return read(env.CHECK_BASE) === null
      ? gone("merge queue's base", env.CHECK_BASE)
      : { commit, base: env.CHECK_BASE };
  // A pull request's merge commit records the base as its first parent of two.
  const parents = [...text.split("\n\n")[0].matchAll(/^parent (\w+)$/gm)].map(([, id]) => id);
  const merge = env.GITHUB_EVENT_NAME === "pull_request" && parents.length >= 2;
  return { commit, base: merge ? parents[0] : null };
}

/** quality.json as `commit` holds it, else as it is on disk. */
function loadConfig(cwd, commit = null) {
  const p = join(cwd, ".github/quality.json");
  const held = commit ? baseFile(cwd, commit, ".github/quality.json") : null;
  if (held ? held.absent : !existsSync(p)) return { present: false, raw: {}, errors: [] };
  if (held?.error)
    return { present: true, raw: {}, errors: ["cannot be read at the commit under review"] };
  let raw;
  try {
    raw = JSON.parse(held ? held.text : readFileSync(p, "utf8"));
  } catch (e) {
    return { present: true, raw: {}, errors: [`not valid JSON (${e.message.split("\n")[0]})`] };
  }
  return { present: true, raw, errors: validateQuality(raw) };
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
    } else if (!ask(() => probe(cwd, ["cargo"]))) lacks("rust cargo", "cargo");
    else {
      ok.push("cargo");
      const R = loadLang(dirname(fileURLToPath(import.meta.url)), "rust");
      if (R.error) out.push(`MISSING rust standards/rust/commands.toml ${R.error}`);
      for (const t of ["fmt", "clippy", "nextest", "deny"]) {
        if (ask(() => probe(cwd, ["cargo", t]))) ok.push(t);
        else lacks(`rust cargo ${t}`, `cargo ${t}`);
      }
      if (!probe(cwd, ["cargo", "mutants"]))
        optional.push(`rust cargo mutants (${HINT["cargo mutants"]})`);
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
  (default)     --full plus knip (TypeScript), deps (Rust) and the shipped-UI build (obfuscation); coverage runs the suite once instead of test   (CI)
  --only STEPS  run just these steps (comma-separated; STEPS or lint:typed), whatever the mode
  --mutation    also run the diff-scoped mutation step (opt-in, advisory unless quality.json says otherwise)
  --preflight   branch fresh? tools present? quality.json and limits; always exits 0
  --size-alarm  one line: running diff against the PR size limit; always exits 0
  --stop-hook   for an agent's Stop hook: --fast over what the session changed; exit 2 (once) while it fails
  --edit-hook   for an agent's PostToolUse hook: lint and type-check the edited file's language, exit 2 on failure;
                runs only where quality.json sets "edit_hook": true

options
  --base REF       branch to judge against (default: GITHUB_BASE_REF, else origin/HEAD, main, master)
  --built          obfuscation: judge what is already built instead of running "npm run build"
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
    built: false,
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
    else if (a === "--built") o.built = true;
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
  const reviewed = reviewedCommit(cwd, o, env);
  if (reviewed?.error) {
    console.error(`check: ${reviewed.error}: nothing could be judged`);
    return 2;
  }
  const cfgFile = loadConfig(cwd, reviewed?.commit);
  // Asked for alone, a repository with no UI is left alone entirely: no quality.json or base can fail it.
  const uiOnly = o.only?.length === 1 && o.only[0] === "obfuscation";
  if (uiOnly && !cfgFile.raw?.shipped_ui && isRepo(cwd)) {
    const all = names(git(cwd, "ls-files", "-z", "--cached", "--others", "--exclude-standard"));
    const at = reviewed?.base ?? resolveBase(cwd, o.base, env);
    if (all && !findUi(cwd, all) && !baseNamesShippedUi(cwd, at)) {
      // --json promises a document whatever the answer.
      console.log(
        o.json
          ? JSON.stringify({ result: "pass", mode, steps: [], violations: [] })
          : "check: no browser UI here",
      );
      return 0;
    }
  }
  if (cfgFile.errors.length) {
    console.error(`check: .github/quality.json is invalid: ${cfgFile.errors.join("; ")}`);
    return 2;
  }

  const repo = isRepo(cwd);
  const base = reviewed?.base ?? resolveBase(cwd, o.base, env);
  // The base CI names is where the commit under review left it, wherever HEAD is by now.
  const mb = reviewed?.base ?? (base ? mergeBase(cwd, base) : null);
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
  if (o.mutation && mb) {
    const dir = mkdtempSync(join(tmpdir(), "check-changed-"));
    cleanups.push(dir);
    changedFile = join(dir, "changed-files.txt");
    writeFileSync(changedFile, `${(changedSince(cwd, mb) || []).join("\n")}\n`);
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
      // Judged once for the repository, after the languages.
      if (step === "obfuscation") continue;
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
      if (step === "mutation" && changedSince(cwd, mb)?.length === 0 && lang !== "rust") {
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
      let baseline = {};
      if (step === "ratchet") {
        baseline = baselineCheck(
          cwd,
          mb || base,
          ctx.toml?.commands?.ratchet,
          was,
          base,
          reviewed?.commit,
        );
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

  if (stepsWanted.includes("obfuscation") && repo) {
    const skip = cfg.skip.includes("obfuscation");
    const row = shippedUiRow({
      cwd,
      shipped: cfgFile.raw.shipped_ui,
      skip,
      built: o.built,
      env: env2,
      toStderr,
    });
    if (row) {
      soften(row, row.step);
      if (row.status !== "missing" && !skip) executed++;
      rows.push(row);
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
    if (cfg.strict_missing && !uiOnly) problems.push("strict_missing: no language found");
  }
  // A change with no file for any step asked for (documents only, under lint_scope "diff") has nothing to run. The
  // change itself must be there: an empty one can be a base that is wrong.
  const outOfScope =
    scopeName === "changed" &&
    scope !== null &&
    rows.length > 0 &&
    rows.every((r) => nothingToDo.has(r)) &&
    Boolean(git(cwd, "diff", "--name-only", mb, "--").stdout.trim());
  if (o.enforce && !executed && !outOfScope && !uiOnly)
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
      ...problems.map((v) => `| FAIL | | ratchet | ${v.replace(/\|/g, "/")} |`),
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
