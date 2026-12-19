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
// Exit codes: 0 pass (or advisory), 1 a check failed or the quality.json
// ratchet was broken, 2 bad usage, an invalid quality.json, or (with --enforce)
// a ratchet that could not be verified.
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
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, mkdtempSync, writeFileSync, appendFileSync, statSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STEPS = ['format', 'lint', 'typecheck', 'knip', 'test', 'coverage', 'deps', 'mutation'];
export const QUALITY_KEYS = ['$schema', 'version', 'floors', 'advisory', 'skip', 'strict_missing', 'lint_scope', 'lint_profile', 'trunk'];
export const FLOOR_KEYS = ['coverage_lines', 'mutation_score_min'];
// fast = staged format and lint (pre-commit); full = the TypeScript `check` script's list (pre-push);
// all = its `check:full` list: knip and coverage on top, with the suite run once (coverage runs it).
// knip is TypeScript only and deps Rust only; other languages have no such row.
const MODES = { fast: ['format', 'lint'], full: ['format', 'lint', 'typecheck', 'test'], all: ['format', 'lint', 'typecheck', 'knip', 'test', 'coverage', 'deps'] };
const ONLY = { knip: 'typescript', deps: 'rust' };
// Built-in fallbacks for a repository that has no limits file (or an older one); a test pins them to the org file.
export const DEFAULT_SOURCE_LIMIT = 400;
export const DEFAULT_TOTAL_LIMIT = 2000;
const WARN_RATIO = 0.75;
const STEP_TIMEOUT_MS = 30 * 60 * 1000;
const PROBE_TIMEOUT_MS = 4000;

// ---------------------------------------------------------------- quality.json

export function validateQuality(q) {
  const errs = [];
  if (q === null || typeof q !== 'object' || Array.isArray(q)) return ['must be a JSON object'];
  for (const k of Object.keys(q)) if (!QUALITY_KEYS.includes(k)) errs.push(`unknown key "${k}"`);
  if (q.version !== 1) errs.push('"version" must be 1');
  if ('floors' in q) {
    if (q.floors === null || typeof q.floors !== 'object' || Array.isArray(q.floors)) errs.push('"floors" must be an object');
    else for (const [k, v] of Object.entries(q.floors)) {
      if (!FLOOR_KEYS.includes(k)) errs.push(`unknown floor "${k}"`);
      else if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) errs.push(`floors.${k} must be a number from 0 to 100`);
    }
  }
  for (const k of ['advisory', 'skip']) {
    if (!(k in q)) continue;
    if (!Array.isArray(q[k]) || q[k].some((s) => !STEPS.includes(s))) errs.push(`"${k}" must be a list of: ${STEPS.join(', ')}`);
  }
  if ('strict_missing' in q && typeof q.strict_missing !== 'boolean') errs.push('"strict_missing" must be true or false');
  if ('lint_scope' in q && !['diff', 'all'].includes(q.lint_scope)) errs.push('"lint_scope" must be "diff" or "all"');
  if ('lint_profile' in q && (typeof q.lint_profile !== 'string' || !q.lint_profile)) errs.push('"lint_profile" must be a non-empty string');
  if ('trunk' in q && typeof q.trunk !== 'boolean') errs.push('"trunk" must be true or false');
  return errs;
}

export function withDefaults(q = {}) {
  return {
    floors: { ...(q.floors || {}) },
    advisory: q.advisory ? [...q.advisory] : ['mutation'],
    skip: q.skip ? [...q.skip] : [],
    strict_missing: q.strict_missing === true,
    lint_scope: q.lint_scope || 'all',
  };
}

/** Floors only go up; nothing may be added to skip or advisory; strict only tightens. */
export function ratchet(base, head) {
  const b = withDefaults(base), h = withDefaults(head);
  // A head that omits "advisory" inherits the base's list rather than gaining the default.
  if (head.advisory === undefined) h.advisory = [...b.advisory];
  const violations = [];
  const eff = { floors: { ...h.floors }, advisory: h.advisory.filter((s) => b.advisory.includes(s)), skip: h.skip.filter((s) => b.skip.includes(s)), strict_missing: b.strict_missing || h.strict_missing, lint_scope: b.lint_scope === 'all' ? 'all' : h.lint_scope };
  for (const [k, v] of Object.entries(b.floors)) {
    const hv = h.floors[k];
    if (hv === undefined) violations.push(`ratchet: floors.${k} was removed (base ${v})`);
    else if (hv < v) violations.push(`ratchet: floors.${k} fell from ${v} to ${hv}`);
    eff.floors[k] = Math.max(v, hv ?? v);
  }
  for (const k of ['skip', 'advisory']) for (const s of h[k]) if (!b[k].includes(s)) violations.push(`ratchet: ${k} gained "${s}" (it loosens the bar; base has: ${b[k].join(', ') || 'none'})`);
  if (b.strict_missing && !h.strict_missing) violations.push('ratchet: strict_missing was turned off');
  if (b.lint_scope === 'all' && h.lint_scope !== 'all') violations.push('ratchet: lint_scope went from "all" back to "diff"');
  return { violations, effective: eff };
}

// ------------------------------------------------------------------------- git

function sh(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: gitEnv() });
  return r.error ? { status: null, stdout: '', stderr: String(r.error.code || r.error.message) } : { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function gitEnv() {
  const e = {};
  for (const k of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'LANG', 'SystemRoot']) if (process.env[k] !== undefined) e[k] = process.env[k];
  e.GIT_OPTIONAL_LOCKS = '0';
  return e;
}
const git = (cwd, ...a) => sh('git', a, cwd);
const isRepo = (cwd) => git(cwd, 'rev-parse', '--is-inside-work-tree').stdout.trim() === 'true';
const hasRef = (cwd, ref) => git(cwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`).status === 0;

/** The branch work is judged against: --base, then the PR's base branch, then the usual names. */
// A base ref ends up in a git argument and, for Rust, in the environment of a shell command string:
// refuse anything option-like or with shell metacharacters before either happens.
const SAFE_REF = /^[A-Za-z0-9_][A-Za-z0-9._\/@~^{}-]*$/;
export function resolveBase(cwd, explicit, env = process.env) {
  if (!isRepo(cwd)) return null;
  const want = explicit || env.GITHUB_BASE_REF || '';
  if (want && !SAFE_REF.test(want)) return null;
  if (want) {
    for (const c of [`origin/${want}`, want]) if (hasRef(cwd, c)) return c;
    return null;
  }
  for (const c of ['origin/HEAD', 'origin/main', 'main', 'origin/master', 'master']) if (hasRef(cwd, c)) return c;
  return null;
}
const mergeBase = (cwd, ref) => (ref && git(cwd, 'merge-base', ref, 'HEAD').stdout.trim()) || 'HEAD';
const stagedFiles = (cwd) => git(cwd, 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z', '--').stdout.split('\0').filter(Boolean);
const changedSince = (cwd, mb) => git(cwd, 'diff', '--name-only', '--no-renames', '--diff-filter=ACMR', '-z', mb, '--').stdout.split('\0').filter(Boolean);

function readFromRef(cwd, ref, path) {
  const r = git(cwd, 'show', `${ref}:${path}`);
  return r.status === 0 ? r.stdout : null;
}

// ------------------------------------------------------------------ environment

// HOME stays: cargo, rustup, npm's cache and git all resolve their state from it, and
// without it the uniform commands cannot run. It makes ~/.npmrc and ~/.netrc reachable
// by the repository's own scripts, which is why those scripts are treated as fully trusted code.
// NODE_OPTIONS and the other NODE_* variables are not passed: they change what node loads.
const ENV_EXACT = new Set(['PATH', 'HOME', 'NODE_ENV', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'CI', 'NO_COLOR', 'FORCE_COLOR', 'SystemRoot', 'PATHEXT', 'COMSPEC', 'VIRTUAL_ENV', 'CONDA_PREFIX']);
const ENV_PREFIX = ['LC_', 'XDG_', 'NPM_CONFIG_', 'npm_config_', 'CARGO_', 'RUST', 'PYTHON', 'UV_', 'VOLTA_', 'NVM_', 'FNM_', 'PNPM_', 'COREPACK_'];
const SECRETISH = /(TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|PRIVATE|KEY|COOKIE|SESSION)/i;
const NEVER = new Set(['PYTHONSTARTUP', 'NODE_OPTIONS']);
// A URL with user[:password]@ in it carries a credential whatever the variable is called.
const URL_CREDENTIALS = /:\/\/[^/\s@]*@/;

/** What a command gets: a short allow-list, never anything that looks like a secret. */
export function childEnv(source, extra = {}) {
  const out = {};
  const named = new Set((source.CHECK_PASS_ENV || '').split(',').map((s) => s.trim()).filter(Boolean));
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || SECRETISH.test(k) || NEVER.has(k) || URL_CREDENTIALS.test(String(v))) continue;
    if (ENV_EXACT.has(k) || ENV_PREFIX.some((p) => k.startsWith(p)) || named.has(k)) out[k] = v;
  }
  return { ...out, ...extra };
}

// -------------------------------------------------------------------- languages

export function detectLanguages(cwd) {
  const has = (f) => existsSync(join(cwd, f));
  const langs = [];
  if (has('package.json')) langs.push('typescript');
  if (['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt'].some(has)) langs.push('python');
  if (has('Cargo.toml')) langs.push('rust');
  return langs;
}

const EXT = { typescript: /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|json|jsonc|css)$/, python: /\.pyi?$/, rust: /\.rs$/ };
const HINT = {
  npm: 'install Node.js (it ships npm)',
  ruff: 'pip install ruff, or uv tool install ruff',
  mypy: 'pip install mypy',
  pytest: 'pip install pytest',
  mutmut: 'pip install mutmut',
  'pytest-cov': 'pip install pytest-cov',
  cargo: 'install Rust with rustup',
  'cargo fmt': 'rustup component add rustfmt',
  'cargo clippy': 'rustup component add clippy',
  'cargo nextest': 'cargo install cargo-nextest --locked',
  'cargo mutants': 'cargo install cargo-mutants --locked',
  'cargo deny': 'cargo install cargo-deny --locked',
};
/** A file name that starts with "-" must never be read as an option by the tool it is handed to. */
const safeNames = (files) => files.map((f) => (f.startsWith('-') ? `./${f}` : f));
const missing = (tool, why) => ({ status: 'missing', detail: `${tool} ${why || 'is not installed'} (${HINT[tool] || 'install it'})` });

function probe(cwd, cmd, args = ['--version']) {
  const r = spawnSync(cmd[0], [...cmd.slice(1), ...args], { cwd, encoding: 'utf8', env: childEnv(process.env), timeout: PROBE_TIMEOUT_MS });
  return !r.error && r.status === 0 ? r : null;
}
function pyTool(cwd, tool) {
  for (const c of [[tool], ['python3', '-m', tool], ['python', '-m', tool]]) if (probe(cwd, c)) return c;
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
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    const fail = (why) => { throw new Error(`line ${i + 1}: ${why}`); };
    if (!line || line.startsWith('#')) continue;
    const head = /^\[([A-Za-z0-9_.-]+)\]\s*(#.*)?$/.exec(line);
    if (head) { table = head[1]; out[table] ??= {}; continue; }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv || table === null) fail('not a table header or key = value');
    const [, key, rest] = kv;
    if (!rest.startsWith('"')) {
      if (/^(\[|\d|true\b|false\b)/.test(rest)) continue;   // an array, number or boolean: not read
      fail('unsupported value');
    }
    let value = '', j = 1, closed = false;
    for (; j < rest.length; j++) {
      const c = rest[j];
      if (c === '\\') {
        const n = rest[++j];
        if (n !== '"' && n !== '\\') fail(`unsupported escape \\${n ?? ''}`);
        value += n;
      } else if (c === '"') { closed = true; j++; break; }
      else value += c;
    }
    if (!closed) fail('unterminated string');
    const tail = rest.slice(j).trim();
    if (tail && !tail.startsWith('#')) fail('text after the string');
    if (key in out[table]) fail(`duplicate key ${key}`);
    out[table][key] = value;
  }
  return out;
}

/** Reads standards/rust/ NEXT TO this file, never from the repository being checked (that copy can be a pull request's own). */
function loadRust(scriptDir) {
  const dir = join(scriptDir, '..', 'rust');
  const res = { commands: null, channel: null, error: null, versionsNote: null };
  const readTable = (name, table) => {
    const p = join(dir, name);
    if (!existsSync(p)) return { missing: true };
    try { return { t: parseTomlStrings(readFileSync(p, 'utf8'))[table] || {} }; } catch (e) { return { bad: String(e.message).slice(0, 80) }; }
  };
  const c = readTable('commands.toml', 'commands');
  if (c.missing) res.error = 'not found next to check.mjs';
  else if (c.bad) res.error = `unreadable (${c.bad})`;
  else res.commands = c.t;
  const v = readTable('versions.toml', 'toolchain');
  if (v.t && v.t.channel && /^[A-Za-z0-9._-]+$/.test(v.t.channel)) res.channel = v.t.channel;
  else res.versionsNote = 'standards/rust/versions.toml has no usable toolchain channel: the toolchain is left to the environment';
  return res;
}

/** Plans one step for one language: a command to run, or a reason not to. */
function plan(lang, step, ctx) {
  const { cwd, scope, base } = ctx;
  const files = scope ? scope.filter((f) => EXT[lang].test(f)) : null;
  const scoped = step === 'format' || step === 'lint';
  if (scoped && files && files.length === 0) return { status: 'skip', detail: `no ${ctx.scopeName} ${lang} files` };

  if (lang === 'typescript') {
    const scripts = ctx.pkg.scripts || {};
    // pre-commit lints with the untyped tier when the repository has one; the typed ESLint rules run as their own row.
    const lintName = ctx.mode === 'fast' && typeof scripts['lint:fast'] === 'string' ? 'lint:fast' : 'lint';
    const name = { format: 'format:check', lint: lintName, typecheck: 'typecheck', knip: 'knip', test: 'test', coverage: 'test:coverage', mutation: 'test:mutation:diff' }[step];
    if (!probe(cwd, [process.platform === 'win32' ? 'npm.cmd' : 'npm'])) return missing('npm');
    if (typeof scripts[name] !== 'string') return { status: 'missing', detail: `no "${name}" script in package.json` };
    // The repository's own mutation script is diff-scoped; the base goes in through its --base option.
    if (step === 'mutation') return { cmd: ['npm', 'run', '--silent', name, '--', '--base', base] };
    return { cmd: ['npm', 'run', '--silent', name, ...(scoped && files ? ['--', ...safeNames(files)] : [])] };
  }

  if (lang === 'python') {
    const need = (t) => pyTool(cwd, t);
    const tgt = scoped && files ? safeNames(files) : ['.'];
    if (step === 'format' || step === 'lint') {
      const ruff = need('ruff');
      if (!ruff) return missing('ruff');
      return { cmd: step === 'lint' ? [...ruff, 'check', '--', ...tgt] : [...ruff, 'format', '--check', '--', ...tgt] };
    }
    if (step === 'typecheck') {
      const mypy = need('mypy');
      if (!mypy) return missing('mypy');
      const toml = existsSync(join(cwd, 'pyproject.toml')) ? readFileSync(join(cwd, 'pyproject.toml'), 'utf8') : '';
      return { cmd: [...mypy, ...(/\[tool\.mypy\][^[]*\nfiles\s*=/.test(toml) ? [] : ['.'])] };
    }
    if (step === 'test' || step === 'coverage') {
      const py = need('pytest');
      if (!py) return missing('pytest');
      if (step === 'test') return { cmd: [...py, '-q'] };
      const help = probe(cwd, py, ['--help']);
      if (!help || !/--cov\b/.test(help.stdout)) return missing('pytest-cov', 'plugin is not installed');
      const f = ctx.cfg.floors.coverage_lines;
      return { cmd: [...py, '-q', '--cov', '--cov-branch', ...(f !== undefined ? [`--cov-fail-under=${f}`] : [])] };
    }
    if (step === 'mutation') {
      const m = need('mutmut');
      if (!m) return missing('mutmut');
      // Diff-scoped through the repository's mutmut-diff.py wrapper when it has one; mutmut
      // alone has no changed-files option, so without the wrapper the run is NOT scoped.
      const wrapper = ['scripts/mutmut-diff.py', 'standards/python/mutmut-diff.py'].find((f) => existsSync(join(cwd, f)));
      const py = wrapper && ['python3', 'python'].find((c) => probe(cwd, [c]));
      if (wrapper && py && base) return { cmd: [py, wrapper, '--base', base, '--run'], skipOnExit3: true };
      return { cmd: [...m, 'run'], note: 'unscoped: no mutmut-diff.py wrapper found, so mutmut mutates everything' };
    }
  }

  if (lang === 'rust') {
    if (!probe(cwd, ['cargo'])) return missing('cargo');
    const sub = (s) => (probe(cwd, ['cargo', s]) ? null : missing(`cargo ${s}`));
    if (step === 'typecheck') return { status: 'na', detail: 'covered by clippy' };
    if (step === 'coverage') return { status: 'na', detail: 'not in the uniform command set' };
    const R = ctx.rust;
    if (R.error) return { status: 'missing', detail: `standards/rust/commands.toml ${R.error}` };
    const keys = { format: ['fmt'], lint: ['lint'], test: ['test', 'test-doc'], deps: ['deps'], mutation: ['mutation-diff'] }[step];
    const tool = { format: 'fmt', lint: 'clippy', test: 'nextest', deps: 'deny', mutation: 'mutants' }[step];
    const absent = keys.find((k) => typeof R.commands[k] !== 'string');
    if (absent) return { status: 'missing', detail: `no "${absent}" command in standards/rust/commands.toml` };
    const s = sub(tool);
    if (s) return s;
    const env = {};
    if (R.channel) env.RUSTUP_TOOLCHAIN = R.channel;
    if (step === 'mutation') {
      if (!base) return { status: 'missing', detail: 'no base ref to scope the mutation run against (use --base)' };
      if (!git(cwd, 'diff', ctx.mb, '--').stdout.trim()) return { status: 'skip', detail: 'no changes against base' };
      env.BASE_REF = base;
    }
    // sh -c runs ONLY these repo-owned command strings; nothing from the pull request or an agent is put into them
    // (a base ref reaches them as the BASE_REF variable, after the safe-name check in resolveBase).
    return { shell: keys.map((k) => ({ key: k, text: R.commands[k] })), env, note: R.versionsNote };
  }
  return { status: 'na', detail: 'not defined' };
}

// ---------------------------------------------------------------------- running

function runCmd(cmd, cwd, env, toStderr, shown = cmd.join(' ')) {
  const t0 = Date.now();
  (toStderr ? console.error : console.log)(`$ ${shown}`);
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd, env, stdio: ['ignore', toStderr ? 2 : 1, 2], timeout: STEP_TIMEOUT_MS });
  const ms = Date.now() - t0;
  if (r.error) return r.error.code === 'ENOENT' ? { status: 'missing', detail: `${cmd[0]} not found`, ms } : { status: 'fail', detail: r.error.code === 'ETIMEDOUT' ? 'timed out' : String(r.error.message), ms };
  return r.status === 0 ? { status: 'pass', ms } : { status: 'fail', detail: `exit ${r.status ?? r.signal}`, ms };
}

// ---------------------------------------------------------------------- limits

// Built-in fallback for a repository that has no org limits file next to it. It is a
// copy of the org file's exclude groups, flattened; a test pins it to that file.
export const DEFAULT_EXCLUDE = [
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'Cargo.lock', 'uv.lock', 'poetry.lock', 'Pipfile.lock', 'go.sum', 'Gemfile.lock', 'composer.lock', '*.lock',
  '/dist/', '/build/', 'coverage/', '.next/', '.astro/', '__snapshots__/',
  '*.min.js', '*.min.css', '*.map', '*.snap', '*.generated.*', '*.pb.go', '*_pb2.py', 'worker-configuration.d.ts',
  'vendor/', 'node_modules/', 'third_party/',
];
// Built-in fallback for the org file's non_source groups, flattened: files that count toward the total only.
export const DEFAULT_NON_SOURCE = [
  "tests/", "test/", "__tests__/", "spec/", "specs/", "e2e/", "cypress/", "*.test.*", "*.spec.*", "*.e2e-spec.*", "*.cy.*", "test_*.py", "*_test.py", "*_test.go", "*_test.rs", "conftest.py", "fixtures/", "__fixtures__/", "testdata/", "test-data/", "*.fixture.*", "*.fixtures.*", "__snapshots__/", "*.snap", "*.snapshot", "docs/", "*.md", "*.mdx", "*.rst", "*.txt", "*.adoc", "*.generated.*", "*.gen.*", "*.pb.go", "*_pb2.py", "worker-configuration.d.ts", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "uv.lock", "poetry.lock", "Pipfile.lock", "go.sum", "Gemfile.lock", "composer.lock", "*.lock"
];
const REPO_POLICY = '.github/pr-policy.json';
const LIMITS_FILE = 'standards/pr-policy/limits.json';

/** The same small gitignore-style glob as the pull request policy: `dir/` matches a directory anywhere,
 * a pattern with a slash (or a leading one) is anchored at the root, `*` stays in one segment, `**` crosses them. */
export function globToRe(pattern) {
  const isDir = pattern.endsWith('/');
  const body = pattern.replace(/\/+$/, '').replace(/^\/+/, '');
  const anchored = body.includes('/') || pattern.startsWith('/');
  let out = '';
  for (let i = 0; i < body.length;) {
    if (body.startsWith('**', i)) { out += '.*'; i += 2; if (body[i] === '/') i++; }
    else if (body[i] === '*') { out += '[^/]*'; i++; }
    else if (body[i] === '?') { out += '[^/]'; i++; }
    else { out += body[i].replace(/[.+^${}()|[\]\\]/g, '\\$&'); i++; }
  }
  return new RegExp(`${anchored ? '^' : '(?:^|.*/)'}${out}${isDir ? '(?:/.*)?$' : '$'}`);
}
const excluded = (path, res) => res.some((re) => re.test(path));
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/**
 * The size limits and globs, the way the pull request policy reads them: the org file
 * (`max_source_lines`, `max_changed_lines` as the TOTAL ceiling, `exclude` and `non_source` as objects of glob
 * lists; a missing key falls back to the built-in default, an explicit null means no limit), then the repository's
 * .github/pr-policy.json read from the BASE commit so a pull request cannot loosen the bar it is judged by
 * (the working tree when there is no base). The org file is read from next to the script, else from the base commit. The override may only tighten the two limits; `extra_exclude` adds globs.
 */
export function loadLimits(cwd, scriptDir = dirname(fileURLToPath(import.meta.url)), base = null) {
  let sourceLimit = DEFAULT_SOURCE_LIMIT, totalLimit = DEFAULT_TOTAL_LIMIT, exclude = [...DEFAULT_EXCLUDE], nonSource = [...DEFAULT_NON_SOURCE], source = 'default';
  const limitOf = (v) => (Number.isInteger(v) && v > 0 ? v : null);
  const globs = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.values(v).flatMap(strings) : strings(v));
  // The org file comes from next to this script (the managed copy), else from the repository's BASE commit: never from
  // the working tree, which a pull request can edit to loosen the bar it is judged by.
  const adjacent = join(scriptDir, '..', 'pr-policy', 'limits.json');
  const limitsText = existsSync(adjacent) ? readFileSync(adjacent, 'utf8') : base ? readFromRef(cwd, base, LIMITS_FILE) : null;
  if (limitsText !== null) {
    try {
      const j = JSON.parse(limitsText);
      if (j === null || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object');
      for (const k of ['max_source_lines', 'max_changed_lines']) if (k in j && j[k] !== null && !(Number.isInteger(j[k]) && j[k] > 0)) throw new Error(`bad ${k}`);
      if ('max_source_lines' in j) sourceLimit = limitOf(j.max_source_lines);
      if ('max_changed_lines' in j) totalLimit = limitOf(j.max_changed_lines);
      if ('exclude' in j) exclude = globs(j.exclude);
      if ('non_source' in j) nonSource = globs(j.non_source);
      source = 'file';
    } catch { sourceLimit = DEFAULT_SOURCE_LIMIT; totalLimit = DEFAULT_TOTAL_LIMIT; exclude = [...DEFAULT_EXCLUDE]; nonSource = [...DEFAULT_NON_SOURCE]; source = 'unreadable'; }
  }
  let override = null;
  try {
    let text = null;
    if (base) text = readFromRef(cwd, base, REPO_POLICY);
    else if (existsSync(join(cwd, REPO_POLICY))) text = readFileSync(join(cwd, REPO_POLICY), 'utf8');
    if (text !== null) {
      const r = JSON.parse(text);
      if (r === null || typeof r !== 'object' || Array.isArray(r)) throw new Error('not an object');
      for (const k of ['max_source_lines', 'max_changed_lines']) if (k in r && !(Number.isInteger(r[k]) && r[k] > 0)) throw new Error(`bad ${k}`);
      if ('extra_exclude' in r && !Array.isArray(r.extra_exclude)) throw new Error('bad extra_exclude');
      const tighten = (cur, v) => (v === undefined ? cur : cur === null || v < cur ? v : cur);
      sourceLimit = tighten(sourceLimit, r.max_source_lines);
      totalLimit = tighten(totalLimit, r.max_changed_lines);
      exclude = [...exclude, ...strings(r.extra_exclude)];
      override = 'applied';
    }
  } catch { override = 'unreadable'; }
  return { sourceLimit, totalLimit, exclude: exclude.map(globToRe), nonSource: nonSource.map(globToRe), source, override };
}

export function sizeAlarm(cwd, baseArg, env = process.env) {
  try {
    if (!isRepo(cwd)) return 'size-alarm: skipped (not a git repository)';
    const base = resolveBase(cwd, baseArg, env);
    const lim = loadLimits(cwd, undefined, base);
    const mb = mergeBase(cwd, base);
    // Source lines are those of files no non_source glob matches (an unknown file counts as source); the total is every
    // line outside `exclude`.
    let source = 0, total = 0;
    const add = (path, n) => {
      if (excluded(path, lim.exclude)) return;
      total += n;
      if (!excluded(path, lim.nonSource)) source += n;
    };
    for (const line of git(cwd, 'diff', '--numstat', '--no-renames', mb, '--').stdout.split('\n')) {
      const m = /^(\d+)\t(\d+)\t(.+)$/.exec(line);
      if (m) add(m[3], Number(m[1]) + Number(m[2]));
    }
    for (const f of git(cwd, 'ls-files', '--others', '--exclude-standard', '-z').stdout.split('\0').filter(Boolean)) {
      if (excluded(f, lim.exclude)) continue;
      try {
        const p = join(cwd, f);
        if (statSync(p).size > 2 * 1024 * 1024) continue;
        const buf = readFileSync(p);
        if (buf.includes(0)) continue;
        add(f, buf.toString('utf8').split('\n').length - (buf.length && buf[buf.length - 1] === 10 ? 1 : 0));
      } catch { /* unreadable file: not counted */ }
    }
    const notes = [lim.source === 'unreadable' ? 'limits.json unreadable; default limits' : '', lim.override === 'unreadable' ? `${REPO_POLICY} unreadable; ignored` : '', base ? '' : 'no base ref; uncommitted work only'].filter(Boolean);
    const note = notes.length ? ` (${notes.join('; ')})` : '';
    if (lim.sourceLimit === null && lim.totalLimit === null) return `size-alarm: no limit configured, ${source} source lines, ${total} total changed lines${note}`;
    const pct = (n, l) => Math.round((n / l) * 100);
    const src = lim.sourceLimit === null ? `${source} source lines (no source limit)` : `${source}/${lim.sourceLimit} source lines (${pct(source, lim.sourceLimit)}%)`;
    const tot = lim.totalLimit === null ? `${total} total (no total limit)` : `${total}/${lim.totalLimit} total (${pct(total, lim.totalLimit)}%)`;
    const pairs = [[source, lim.sourceLimit], [total, lim.totalLimit]].filter(([, l]) => l !== null);
    if (pairs.some(([n, l]) => n > l)) return `size-alarm: OVER ${src}, ${tot} - split the pull request${note}`;
    if (pairs.some(([n, l]) => n >= l * WARN_RATIO)) return `size-alarm: WARN ${src}, ${tot} - commit and open a pull request soon${note}`;
    return `size-alarm: ok ${src}, ${tot}${note}`;
  } catch (e) {
    return `size-alarm: skipped (${String(e.message || e).split('\n')[0].slice(0, 80)})`;
  }
}

// -------------------------------------------------------------------- config io

function loadConfig(cwd) {
  const p = join(cwd, '.github/quality.json');
  if (!existsSync(p)) return { present: false, raw: {}, errors: [] };
  let raw;
  try { raw = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return { present: true, raw: {}, errors: [`not valid JSON (${e.message.split('\n')[0]})`] }; }
  return { present: true, raw, errors: validateQuality(raw) };
}

// -------------------------------------------------------------------- preflight

/** What an agent needs at the start of a session: problems, plus one line each of what is fine. Never throws. */
export function preflight(cwd, baseArg, env = process.env) {
  try {
    return preflightReport(cwd, baseArg, env);
  } catch (e) {
    return `preflight: skipped (${String(e && e.message || e).split('\n')[0].slice(0, 80)})`;
  }
}

function preflightReport(cwd, baseArg, env) {
  const out = [];
  const cfg = loadConfig(cwd);
  let base = null;
  if (!isRepo(cwd)) out.push('git: not a git repository (no branch or base checks)');
  else {
    let branch = git(cwd, 'symbolic-ref', '--short', '-q', 'HEAD').stdout.trim();
    base = resolveBase(cwd, baseArg, env);
    const short = base ? base.replace(/^origin\//, '') : 'main';
    // A jj colocated repository keeps git on a detached HEAD by design; that is its normal state, not a mistake.
    // It is still work on the default branch when HEAD sits exactly at the base.
    if (!branch && existsSync(join(cwd, '.jj'))) {
      const same = base && git(cwd, 'rev-parse', 'HEAD').stdout.trim() === git(cwd, 'rev-parse', `${base}^{commit}`).stdout.trim();
      branch = same ? short : 'jj working copy (detached HEAD is normal here)';
    }
    if (!branch || branch === short || branch === 'main' || branch === 'master') out.push(`WARN default branch: work on a feature branch, not ${branch || 'a detached HEAD'}`);
    else if (!base) out.push(`branch: ${branch}; base: none found (cannot tell if the branch is fresh)`);
    else {
      const behind = Number(git(cwd, 'rev-list', '--count', `HEAD..${base}`).stdout.trim() || 0);
      const ahead = Number(git(cwd, 'rev-list', '--count', `${base}..HEAD`).stdout.trim() || 0);
      out.push(behind ? `WARN stale: ${behind} commit${behind === 1 ? '' : 's'} behind ${base}; rebase before more work` : `branch: ${branch}, fresh (0 behind ${base}, ${ahead} ahead)`);
    }
  }
  const langs = detectLanguages(cwd);
  if (!langs.length) out.push('languages: none found');
  const okTools = [], optional = [];
  let pkg = {};
  for (const lang of langs) {
    const ok = [];
    if (lang === 'typescript') {
      try { pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')); } catch { /* reported as missing scripts */ }
      if (probe(cwd, [process.platform === 'win32' ? 'npm.cmd' : 'npm'])) {
        ok.push('npm');
        const has = (n) => typeof (pkg.scripts || {})[n] === 'string';
        const absent = ['format:check', 'lint', 'typecheck', 'test', 'test:coverage'].filter((n) => !has(n));
        if (absent.length) out.push(`MISSING typescript package.json scripts: ${absent.join(', ')}`);
        if (!has('test:mutation:diff')) optional.push('typescript script "test:mutation:diff"');
      } else out.push(`MISSING typescript npm: ${HINT.npm}`);
    } else if (lang === 'python') {
      for (const t of ['ruff', 'mypy', 'pytest']) { if (pyTool(cwd, t)) ok.push(t); else out.push(`MISSING python ${t}: ${HINT[t]}`); }
      if (!pyTool(cwd, 'mutmut')) optional.push(`python mutmut (${HINT.mutmut})`);
    } else if (!probe(cwd, ['cargo'])) out.push(`MISSING rust cargo: ${HINT.cargo}`);
    else {
      ok.push('cargo');
      const R = loadRust(dirname(fileURLToPath(import.meta.url)));
      if (R.error) out.push(`MISSING rust standards/rust/commands.toml ${R.error}`);
      for (const t of ['fmt', 'clippy', 'nextest', 'deny']) { if (probe(cwd, ['cargo', t])) ok.push(t); else out.push(`MISSING rust cargo ${t}: ${HINT[`cargo ${t}`]}`); }
      if (!probe(cwd, ['cargo', 'mutants'])) optional.push(`rust cargo mutants (${HINT['cargo mutants']})`);
    }
    if (ok.length) okTools.push(`${lang}: ${ok.join(', ')}`);
  }
  if (okTools.length) out.push(`tools ok: ${okTools.join('; ')}`);
  if (optional.length) out.push(`optional, not needed unless you run --mutation: ${optional.join('; ')}`);
  if (!cfg.present) out.push('quality.json: none (defaults apply; see standards/check/quality.example.json)');
  else if (cfg.errors.length) out.push(`quality.json: INVALID - ${cfg.errors.join('; ')}`);
  else {
    const floors = Object.entries(withDefaults(cfg.raw).floors).map(([k, v]) => `${k}=${v}`);
    if (floors.length) out.push(`floors: ${floors.join(' ')}`);
  }
  const lim = loadLimits(cwd, undefined, base);
  const lims = [lim.sourceLimit === null ? null : `${lim.sourceLimit} source lines`, lim.totalLimit === null ? null : `${lim.totalLimit} total changed lines`].filter(Boolean);
  out.push(!lims.length ? 'size limit: none configured' : `size limit: ${lims.join(', ')} per pull request${lim.source === 'default' ? ' (default)' : lim.source === 'unreadable' ? ' (limits.json unreadable; default)' : ''}`);
  return out.join('\n');
}

// ------------------------------------------------------------------------- main

const HELP = `usage: node check.mjs [mode] [options]

modes (default: everything except mutation)
  --fast        format + lint on staged files; untyped lint tier only   (pre-commit)
  --full        format, lint (typed rules too), typecheck, test          (pre-push)
  (default)     --full plus knip (TypeScript) and deps (Rust); coverage runs the suite once instead of test   (CI)
  --mutation    also run the diff-scoped mutation step (opt-in, advisory unless quality.json says otherwise)
  --preflight   branch fresh? tools present? quality.json and limits; always exits 0
  --size-alarm  one line: running diff against the PR size limit; always exits 0

options
  --base REF       branch to judge against (default: GITHUB_BASE_REF, else origin/HEAD, main, master)
  --advisory       report failures but exit 0
  --enforce        the ratchet must be verifiable: a base ref or base quality.json that cannot be used exits 2
                   (the CI enforce lane; without it the same problem is a loud WARN)
  --json           machine-readable summary on stdout (command output goes to stderr)
  --summary-file F append a markdown summary (use $GITHUB_STEP_SUMMARY in CI)
  --help

exit: 0 pass, 1 check failed or ratchet broken, 2 usage error, invalid .github/quality.json, or (--enforce) an unverifiable ratchet`;

function parseArgs(argv) {
  const o = { mode: null, mutation: false, json: false, advisory: false, enforce: false, base: '', summaryFile: '', preflight: false, sizeAlarm: false, help: false };
  const bad = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fast' || a === '--full') { if (o.mode && o.mode !== a.slice(2)) bad.push('--fast and --full are exclusive'); o.mode = a.slice(2); }
    else if (a === '--mutation') o.mutation = true;
    else if (a === '--json') o.json = true;
    else if (a === '--advisory') o.advisory = true;
    else if (a === '--enforce') o.enforce = true;
    else if (a === '--preflight') o.preflight = true;
    else if (a === '--size-alarm') o.sizeAlarm = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--base' || a === '--summary-file') { if (!argv[i + 1]) bad.push(`${a} needs a value`); else o[a === '--base' ? 'base' : 'summaryFile'] = argv[++i]; }
    else bad.push(`unknown option ${a}`);
  }
  return { o, bad };
}

export function main(argv, cwd = process.cwd(), env = process.env) {
  const { o, bad } = parseArgs(argv);
  if (bad.length) { console.error(`check: ${bad.join('; ')}\n\n${HELP}`); return 2; }
  if (o.help) { console.log(HELP); return 0; }
  if (o.sizeAlarm) { try { console.log(sizeAlarm(cwd, o.base, env)); } catch { /* a hook must never fail */ } return 0; }
  if (o.preflight) { try { console.log(preflight(cwd, o.base, env)); } catch { /* a hook must never fail */ } return 0; }

  const mode = o.mode || 'all';
  const cfgFile = loadConfig(cwd);
  if (cfgFile.errors.length) { console.error(`check: .github/quality.json is invalid: ${cfgFile.errors.join('; ')}`); return 2; }

  const repo = isRepo(cwd);
  const base = resolveBase(cwd, o.base, env);
  const mb = base ? mergeBase(cwd, base) : null;
  // The ratchet needs the base's quality.json. If the base cannot be resolved, or its file is
  // unusable, nothing is checked against it; that is said loudly, never passed over.
  let baseRaw = null, unverified = null;
  const wanted = o.base || env.GITHUB_BASE_REF || '';
  if (!repo) unverified = 'not a git repository';
  else if (!base) unverified = `base ref ${wanted ? `"${wanted.slice(0, 60)}" ` : ''}cannot be resolved (CI needs a checkout with full history, fetch-depth 0)`;
  else {
    const txt = readFromRef(cwd, base, '.github/quality.json');
    if (txt !== null) {
      try {
        const j = JSON.parse(txt);
        const errs = validateQuality(j);
        if (errs.length) unverified = `.github/quality.json at ${base} is invalid (${errs.slice(0, 3).join('; ')})`;
        else baseRaw = j;
      } catch { unverified = `.github/quality.json at ${base} is not valid JSON`; }
    }
  }
  const ratcheted = baseRaw ? ratchet(baseRaw, cfgFile.raw) : { violations: [], effective: withDefaults(cfgFile.raw) };
  const cfg = ratcheted.effective;

  const stepsWanted = [...MODES[mode], ...(o.mutation ? ['mutation'] : [])];
  const langs = detectLanguages(cwd);
  const rows = [];
  const toStderr = o.json;
  const say = (s) => (toStderr ? console.error(s) : console.log(s));

  let scope = null, scopeName = '';
  if (mode === 'fast' && repo) { scope = stagedFiles(cwd); scopeName = 'staged'; }
  else if (cfg.lint_scope === 'diff' && repo && mb) { scope = changedSince(cwd, mb); scopeName = 'changed'; }

  let changedFile = '';
  const extra = {};
  if (cfg.floors.coverage_lines !== undefined) extra.QUALITY_COVERAGE_LINES = String(cfg.floors.coverage_lines);
  if (cfg.floors.mutation_score_min !== undefined) extra.QUALITY_MUTATION_SCORE_MIN = String(cfg.floors.mutation_score_min);
  if (o.mutation && mb) {
    changedFile = join(mkdtempSync(join(tmpdir(), 'check-changed-')), 'changed-files.txt');
    writeFileSync(changedFile, changedSince(cwd, mb).join('\n') + '\n');
    extra.QUALITY_BASE_REF = base;
    extra.QUALITY_CHANGED_FILES_FILE = changedFile;
  }
  const env2 = childEnv(env, extra);

  // A floor only counts where something enforces it. check.mjs enforces coverage_lines for
  // Python (pytest --cov-fail-under) and nothing else; the rest reach the repository's script as
  // an environment variable, which may ignore it. Say so rather than let a passing step imply it.
  const floorNote = (lang, step) => {
    const key = step === 'coverage' ? 'coverage_lines' : step === 'mutation' ? 'mutation_score_min' : null;
    if (!key || cfg.floors[key] === undefined || (key === 'coverage_lines' && lang === 'python')) return;
    const v = key === 'coverage_lines' ? 'QUALITY_COVERAGE_LINES' : 'QUALITY_MUTATION_SCORE_MIN';
    rows.push({ language: lang, step: 'floor', status: 'warn', detail: `floor set but not enforced for ${lang}: ${key}=${cfg.floors[key]} is only passed to the repository's script as ${v}` });
  };

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const rust = langs.includes('rust') ? loadRust(scriptDir) : null;
  const wantsCoverage = stepsWanted.includes('coverage') && !cfg.skip.includes('coverage');
  const delegated = new Set();   // languages whose test step is run by their coverage step

  for (const lang of langs) {
    let pkg = {};
    if (lang === 'typescript') { try { pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')); } catch { pkg = {}; } }
    const ctx = { cwd, pkg, cfg, scope, scopeName, base, mb, mode, rust };
    for (const step of stepsWanted) {
      if (ONLY[step] && ONLY[step] !== lang) continue;
      const row = { language: lang, step, status: 'skip', detail: '' };
      rows.push(row);
      if (cfg.skip.includes(step)) { row.detail = 'skipped in quality.json'; continue; }
      if (step === 'mutation' && !mb) { row.status = 'missing'; row.detail = 'no base ref to scope the mutation run against (use --base)'; continue; }
      if (step === 'mutation' && !changedSince(cwd, mb).length && lang !== 'rust') { row.detail = 'no changes against base'; continue; }
      // The coverage step runs the suite itself, so with it in the run the test step must not run it a second time.
      if (step === 'test' && wantsCoverage && (lang === 'typescript' || lang === 'python') && plan(lang, 'coverage', ctx).cmd) {
        row.detail = `run by the coverage step (${lang === 'typescript' ? 'test:coverage' : 'pytest --cov'}); the suite runs once`;
        delegated.add(lang);
        continue;
      }
      const p = plan(lang, step, ctx);
      if (!p.cmd && !p.shell) { row.status = p.status; row.detail = p.detail || ''; if (p.status === 'na') floorNote(lang, step); continue; }
      let r;
      if (p.shell) {
        // sh -c runs only the repo-owned command strings from standards/rust/commands.toml (see plan).
        const shellEnv = { ...env2, ...p.env };
        r = { status: 'pass', ms: 0 };
        for (const c of p.shell) {
          const one = runCmd(['sh', '-c', c.text], cwd, shellEnv, toStderr, c.text);
          r = { ...one, ms: r.ms + one.ms };
          if (one.status !== 'pass') { r.detail = `${c.key}: ${one.detail}`; break; }
        }
      } else r = runCmd(p.cmd, cwd, env2, toStderr);
      Object.assign(row, r);
      if (p.skipOnExit3 && row.status === 'fail' && row.detail === 'exit 3') { row.status = 'skip'; row.detail = 'no changed source file to mutate'; }
      if (p.note) row.detail = `${row.detail ? `${row.detail}; ` : ''}${p.note}`;
      // When coverage ran the suite for the test step, its failure is a failure of the tests: it is advisory only if `test` is.
      const counted = step === 'coverage' && delegated.has(lang) ? 'test' : step;
      if (counted !== step && row.status === 'fail') row.detail += ' (the suite ran here: counted as the test step)';
      if (row.status === 'fail' && cfg.advisory.includes(counted)) { row.status = 'warn'; row.detail += ' (advisory step)'; }
      if (row.status !== 'missing') floorNote(lang, step);

      // The typed ESLint rules (type information, slow) are their own row: with the full run and CI, not at commit.
      if (lang === 'typescript' && step === 'lint') {
        const typed = { language: lang, step: 'lint:typed', status: 'skip', detail: '' };
        const has = typeof (pkg.scripts || {})['lint:typed'] === 'string';
        if (mode === 'fast') { if (has) { typed.detail = 'typed ESLint rules run in --full and CI, not at commit'; rows.push(typed); } }
        else {
          rows.push(typed);
          if (!has) { typed.status = 'missing'; typed.detail = 'no "lint:typed" script in package.json: typed ESLint rules not run'; }
          else {
            Object.assign(typed, runCmd(['npm', 'run', '--silent', 'lint:typed'], cwd, env2, toStderr));
            if (typed.status === 'fail' && cfg.advisory.includes('lint')) { typed.status = 'warn'; typed.detail += ' (advisory step)'; }
          }
        }
      }
    }
  }

  // ---- summary
  const label = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', missing: 'MISSING', skip: 'SKIP', na: 'N/A' };
  const failing = rows.filter((r) => r.status === 'fail' || (r.status === 'missing' && cfg.strict_missing));
  const problems = [...ratcheted.violations];
  if (!langs.length) { say('check: no supported language found (looked for package.json, pyproject.toml/setup.py/setup.cfg/requirements.txt, Cargo.toml)'); if (cfg.strict_missing) problems.push('strict_missing: no language found'); }
  say('');
  say(`check (${mode}${o.mutation ? ' + mutation' : ''}) base: ${base || 'none'}`);
  for (const r of rows) say(`${label[r.status].padEnd(8)} ${r.language.padEnd(11)} ${r.step.padEnd(10)} ${r.detail || ''}`.trimEnd());
  for (const v of problems) say(`FAIL     ${v}`);
  if (unverified) say(`WARN     ratchet NOT VERIFIED: ${unverified}; floors, skip, advisory and strict_missing were not checked against the base${o.enforce && !o.advisory ? ' (--enforce: failing)' : ''}`);
  else if (!baseRaw && base) say('note: no .github/quality.json at the base commit, so no ratchet to apply');
  const failed = failing.length > 0 || problems.length > 0;
  const unusable = Boolean(unverified) && o.enforce && !o.advisory;
  const exit = unusable ? 2 : failed && !o.advisory ? 1 : 0;
  say(`result: ${failed || unusable ? 'FAIL' : 'PASS'}${failed && o.advisory ? ' (advisory run: not enforced, exit 0)' : ''}`);

  if (o.json) console.log(JSON.stringify({ result: failed || unusable ? 'fail' : 'pass', mode, base, ratchet: { verified: !unverified, reason: unverified }, steps: rows, violations: problems, effective: cfg }, null, 2));
  if (o.summaryFile) {
    const md = [`### Quality check (${mode}${o.mutation ? ' + mutation' : ''})`, '', '| | language | step | detail |', '|---|---|---|---|', ...rows.map((r) => `| ${label[r.status]} | ${r.language} | ${r.step} | ${(r.detail || '').replace(/\|/g, '/')} |`), ...problems.map((v) => `| FAIL | | ratchet | ${v.replace(/\|/g, '/')} |`), ...(unverified ? [`| WARN | | ratchet | not verified: ${unverified.replace(/\|/g, '/')} |`] : []), '', `**${failed || unusable ? 'FAIL' : 'PASS'}**${failed && o.advisory ? ' (advisory: not enforced)' : ''}`, ''].join('\n');
    try { appendFileSync(o.summaryFile, md); } catch { /* summary is a courtesy */ }
  }
  return exit;
}

const invoked = process.argv[1] && (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (invoked) process.exitCode = main(process.argv.slice(2));
