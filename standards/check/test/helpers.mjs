// Test helpers: throw-away git repos in temp dirs, and fake tools on PATH.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CHECK = join(dirname(fileURLToPath(import.meta.url)), '..', 'check.mjs');

export function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

export function write(dir, rel, content) {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return p;
}

/** A repo on branch main with the given files committed. */
export function makeRepo(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-fixture-'));
  git(dir, 'init', '-q', '-b', 'main');
  for (const [rel, content] of Object.entries(files)) write(dir, rel, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init', '--allow-empty');
  return dir;
}

/**
 * Fake tools. Each shim appends "name args" to the log, then exits 1 when the
 * arguments contain one of `failOn` (substring), otherwise 0. `--version`
 * probes always succeed unless `broken` is set. Returns { bin, log(), calls() }.
 */
export function makeTools(names, { failOn = {}, broken = [] } = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'check-bin-'));
  const logFile = join(bin, 'calls.log');
  writeFileSync(logFile, '');
  for (const name of names) {
    const pats = (failOn[name] || []).map((p) => `*"${p}"*) exit 1;;`).join('\n');
    const body = broken.includes(name)
      ? 'exit 127'
      : `#!/bin/sh
echo "${name} $*" >> "${logFile}"
case "$*" in
--version|*" --version") exit 0;;
*"pytest --help"*|"--help") echo "--cov  --cov-fail-under"; exit 0;;
${pats}
esac
exit 0
`;
    const p = join(bin, name);
    writeFileSync(p, body.startsWith('#!') ? body : `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
  }
  const calls = () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean).filter((l) => !/--version/.test(l));
  return { bin, calls };
}

// A copy of check.mjs with no standards/<language> or pr-policy files next to it, so a test does not change when
// those branches merge and put real siblings beside the script. Tests that want siblings pass `script: installCheck(...)`.
let bare = null;
const bareCheck = () => (bare ??= installCheck({ commands: null, versions: null }));

/** Run check.mjs in `cwd`. PATH is the shim dir plus the system dirs (git lives there). */
export function run(cwd, args = [], { bin, env = {}, script = bareCheck() } = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: `${bin || '/nonexistent'}:/usr/bin:/bin`, HOME: cwd, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
}

export const TS_PKG = {
  name: 'x',
  scripts: { lint: 'biome lint .', 'format:check': 'biome format .', typecheck: 'tsc --noEmit', test: 'node --test', 'test:coverage': 'c8 node --test', 'test:mutation': 'stryker run', 'test:mutation:diff': 'node standards/typescript/mutate-diff.mjs --base origin/main' },
};
export const exists = existsSync;

/**
 * check.mjs reads the Rust commands from standards/rust/ NEXT TO ITSELF (never from the repository
 * being checked: that copy can be a pull request's own). So a Rust test installs a copy of check.mjs
 * into a throw-away standards/ tree that holds the given commands.toml and versions.toml, and runs that.
 */
export function installCheck({ commands = realRust().commands.text, versions = realRust().versions.text, limits = null, python = null, go = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'check-install-'));
  mkdirSync(join(root, 'standards/check'), { recursive: true });
  mkdirSync(join(root, 'standards/rust'), { recursive: true });
  const script = join(root, 'standards/check/check.mjs');
  writeFileSync(script, readFileSync(CHECK, 'utf8'));
  if (commands !== null) writeFileSync(join(root, 'standards/rust/commands.toml'), commands);
  if (versions !== null) writeFileSync(join(root, 'standards/rust/versions.toml'), versions);
  for (const [lang, v] of [['python', python], ['go', go]]) {
    if (!v) continue;
    mkdirSync(join(root, `standards/${lang}`), { recursive: true });
    if (v.commands != null) writeFileSync(join(root, `standards/${lang}/commands.toml`), v.commands);
    if (v.versions != null) writeFileSync(join(root, `standards/${lang}/versions.toml`), v.versions);
  }
  if (limits !== null) { mkdirSync(join(root, 'standards/pr-policy'), { recursive: true }); writeFileSync(join(root, 'standards/pr-policy/limits.json'), limits); }
  return script;
}

// The real org limits file and the real repository-template seed. Each is read from the
// tree if it is there, else from git (the branch that owns it), else from the copy in
// fixtures/, which a test pins to the real one whenever the real one can be read.
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
function fromGit(ref, path) {
  for (const r of [`origin/${ref}`, ref]) {
    const p = spawnSync('git', ['show', `${r}:${path}`], { cwd: REPO_ROOT, encoding: 'utf8' });
    if (p.status === 0) return p.stdout;
  }
  return null;
}
function realOrFixture(treePath, ref, gitPath, fixture) {
  const tree = join(REPO_ROOT, treePath);
  const real = existsSync(tree) ? readFileSync(tree, 'utf8') : ref && fromGit(ref, gitPath);
  return { real, text: real ?? readFileSync(join(HERE, 'fixtures', fixture), 'utf8') };
}
export const realLimits = () => realOrFixture('standards/pr-policy/limits.json', 'standards/trunk-xp', 'standards/pr-policy/limits.json', 'limits.json');
export const realPolicy = () => {
  const tree = join(REPO_ROOT, 'standards/pr-policy/pr_policy.py');
  return existsSync(tree) ? readFileSync(tree, 'utf8') : fromGit('standards/trunk-xp', 'standards/pr-policy/pr_policy.py');
};
/** A file another slice owns cannot be read: a skip on a partial checkout, a failure where CI sets REQUIRE_REAL. */
export function unreachable(t, what) {
  if (process.env.REQUIRE_REAL) throw new Error(`REQUIRE_REAL is set but ${what} cannot be read: fetch the standards/* branches`);
  t.skip(`${what} is not reachable from this checkout`);
}
/**
 * Every value the real command or version file holds is in the fixture, unchanged. The fixture may hold more: a
 * language lands in slices, and its later commands come from a branch that is not merged yet.
 */
export function fixtureCovers(fixture, real, parse) {
  const copy = parse(fixture);
  for (const [table, values] of Object.entries(parse(real))) {
    for (const [key, value] of Object.entries(values)) if (copy[table]?.[key] !== value) return `[${table}] ${key}`;
  }
  return null;
}
export const realSeed = () => realOrFixture('standards/template/common/quality.json', 'standards/sync-and-template', 'standards/template/common/quality.json', 'seed-quality.json');

// The tests run a language on its fixtures, which may hold more than the tree does: a language lands in slices,
// and its later commands arrive with a later one. `real` is the tree's own file (null until the first slice
// merges), and the drift tests hold the fixtures to it. A sibling branch is never read: it moves under this one,
// and a push to it would turn an untouched head red.
const realLang = (lang) => {
  const one = (kind) => {
    const fixture = `${lang}-${kind}.toml`;
    const { real } = realOrFixture(`standards/${lang}/${kind}.toml`, null, null, fixture);
    return { real, text: readFileSync(join(HERE, 'fixtures', fixture), 'utf8') };
  };
  return { commands: one('commands'), versions: one('versions') };
};
export const realRust = () => realLang('rust');
export const realPython = () => realLang('python');
export const realGo = () => realLang('go');
