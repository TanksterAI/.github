// Ways a run could pass without checking: the enforce lane, a base that cannot be compared with, a check that runs in a
// subdirectory, the index a commit hook is given, tools that do not answer, the per-rule count baseline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CHECK, git, installCheck, exists, landed, makeRepo, makeTools, realGo, realPython, run, tempDir, TS_FULL, TS_PKG, write } from './helpers.mjs';

const ALL = ['npm', 'python3', 'python', 'ruff', 'mypy', 'pytest', 'mutmut', 'cargo'];
const q = (o = {}) => ({ version: 1, ...o });
const PY = { 'pyproject.toml': '[project]\nname = "x"\n', 'a.py': 'x = 1\n' };
const RS = { 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n', 'src/lib.rs': '//a' };
const shim = (bin, name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
const commit = (dir) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'edit'); };
const topic = (files) => { const dir = makeRepo(files); git(dir, 'checkout', '-q', '-b', 'topic'); return dir; };
const inside = (dir, sub) => join(dir, sub);

// ---- a check that runs in a subdirectory is judged by that directory's base files

test('from a subdirectory the ratchet compares that directory\'s quality.json with its own base copy', () => {
  const dir = topic({ 'app/package.json': TS_FULL, 'app/.github/quality.json': q({ floors: { coverage_lines: 80 } }) });
  write(dir, 'app/.github/quality.json', q({ floors: { coverage_lines: 5 }, skip: ['lint'] })); commit(dir);
  const r = run(inside(dir, 'app'), ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /floors\.coverage_lines fell from 80 to 5/);
  assert.match(r.out, /skip gained "lint"/);
});

test('from a subdirectory the root file does not stand in for the directory\'s own', () => {
  const dir = topic({ 'app/package.json': TS_FULL, '.github/quality.json': q({ skip: ['lint'] }) });
  write(dir, 'app/.github/quality.json', q({ skip: ['lint'] })); commit(dir);
  assert.match(run(inside(dir, 'app'), ['--base', 'main'], { bin: makeTools(ALL).bin }).out, /ratchet: skip gained "lint"/);
});

test('from a subdirectory changed and staged files are named from there, and only its own are taken', () => {
  const files = { 'app/package.json': TS_PKG, 'app/a.ts': 'a', 'other.ts': 'o', 'app/.github/quality.json': q({ lint_scope: 'diff' }) };
  const dir = topic(files);
  write(dir, 'app/a.ts', 'a2'); write(dir, 'other.ts', 'o2'); git(dir, 'add', '-A');
  const lint = (args) => { const t = makeTools(ALL); run(inside(dir, 'app'), args, { bin: t.bin }); return t.calls().find((c) => c.includes('biome lint')); };
  assert.match(lint(['--fast']), / --no-errors-on-unmatched a\.ts$/);
  git(dir, 'commit', '-qm', 'c');
  assert.match(lint(['--base', 'main']), / --no-errors-on-unmatched a\.ts$/);
});

// ---- the index a commit hook is given

const NARROW = 'npm exec --no --offline -- biome lint --no-errors-on-unmatched';

function hookRepo() {
  const dir = makeRepo({ 'package.json': TS_PKG, 'a.ts': 'a\n', 'b.ts': 'b\n' });
  const t = makeTools(['npm']);
  write(dir, '.git/hooks/pre-commit', `#!/bin/sh\nPATH="${t.bin}:$PATH" exec "${process.execPath}" "${CHECK}" --fast\n`);
  chmodSync(join(dir, '.git/hooks/pre-commit'), 0o755);
  write(dir, 'a.ts', 'a2\n'); write(dir, 'b.ts', 'b2\n');
  return { dir, linted: () => t.calls().filter((c) => c.includes('biome lint')) };
}

test('a real pre-commit hook checks what `git commit -a` commits', () => {
  const { dir, linted } = hookRepo();
  git(dir, 'commit', '-am', 'all');
  assert.deepEqual(linted(), [`${NARROW} a.ts b.ts`]);
});

test('a real pre-commit hook checks what `git commit <file>` commits, and only that', () => {
  const { dir, linted } = hookRepo();
  git(dir, 'add', 'b.ts');
  git(dir, 'commit', '-m', 'one', 'a.ts');
  assert.deepEqual(linted(), [`${NARROW} a.ts`]);
});

test('a real pre-commit hook checks the staged files of a plain commit', () => {
  const { dir, linted } = hookRepo();
  git(dir, 'add', 'b.ts');
  git(dir, 'commit', '-m', 'staged');
  assert.deepEqual(linted(), [`${NARROW} b.ts`]);
});

test('staged files that git cannot list: everything is checked, not nothing', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  write(dir, 'broken', 'not an index');
  const t = makeTools(['npm']);
  const r = run(dir, ['--fast'], { bin: t.bin, env: { GIT_INDEX_FILE: join(dir, 'broken') } });
  assert.match(r.out, /could not list the staged files: the whole repository is checked/);
  assert.ok(t.calls().includes('npm run --silent lint'), t.calls().join('\n'));
});

// ---- no merge base

function unrelated() {
  const dir = topic({ 'package.json': TS_FULL, 'a.ts': 'a', '.github/quality.json': q({ lint_scope: 'diff' }) });
  git(dir, 'checkout', '-q', '--orphan', 'island');
  write(dir, 'a.ts', 'changed'); commit(dir);
  return dir;
}

test('a base with no merge base is not verified: exit 2 when enforced, a loud WARN otherwise', () => {
  const dir = unrelated();
  const hard = run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(hard.code, 2, hard.all);
  assert.match(hard.out, /NOT VERIFIED: no merge base between main and HEAD/);
  const soft = run(dir, ['--base', 'main', '--json'], { bin: makeTools(ALL).bin });
  assert.equal(soft.code, 0, soft.all);
  assert.equal(JSON.parse(soft.out).ratchet.verified, false);
});

test('without a merge base the diff-scoped steps check everything, and mutation does not run', () => {
  const t = makeTools(ALL);
  const r = run(unrelated(), ['--mutation', '--base', 'main'], { bin: t.bin });
  assert.ok(t.calls().includes('npm run --silent lint'), t.calls().join('\n'));
  assert.match(r.out, /MISSING\s+typescript\s+mutation\s+no merge base/);
});

test('without a merge base the size alarm says it counts uncommitted work only', () => {
  const dir = unrelated();
  write(dir, 'new.ts', 'x\ny\n');
  assert.match(run(dir, ['--size-alarm', '--base', 'main'], { bin: makeTools([]).bin }).out, /ok 2\/\d+ source lines.*no merge base with main; uncommitted work only/);
});

test('a shallow checkout has no merge base: the enforce lane fails', () => {
  const origin = topic({ 'package.json': TS_FULL });
  write(origin, 'a.ts', 'a'); commit(origin);
  git(origin, 'checkout', '-q', 'main'); write(origin, 'b.ts', 'b'); commit(origin);
  const dir = join(tempDir('check-shallow-'), 'clone');
  git(origin, 'clone', '-q', '--depth', '1', '--no-single-branch', '--branch', 'topic', `file://${origin}`, dir);
  const r = run(dir, ['--enforce'], { bin: makeTools(ALL).bin, env: { GITHUB_BASE_REF: 'main' } });
  assert.equal(r.code, 2, r.all);
});

test('a base file git cannot read is not an absent one: exit 2 when enforced', () => {
  for (const object of ['main:.github', 'main:.github/quality.json']) {   // the directory's tree, then the file itself
    const dir = topic({ 'package.json': TS_FULL, '.github/quality.json': q({ floors: { coverage_lines: 80 } }) });
    write(dir, '.github/quality.json', q({ floors: { coverage_lines: 5 } })); commit(dir);
    const id = git(dir, 'rev-parse', object);
    rmSync(join(dir, '.git/objects', id.slice(0, 2), id.slice(2)), { force: true });
    const r = run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
    assert.equal(r.code, 2, r.all);
    assert.match(r.out, /NOT VERIFIED: \.github\/quality\.json at main cannot be read/);
  }
});

// ---- --enforce: nothing passes unchecked

test('enforced, a run of no step fails: --fast in a CI checkout, a repository with every step skipped', () => {
  const clean = topic({ 'package.json': TS_FULL, '.github/quality.json': q() });
  const fast = run(clean, ['--fast', '--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(fast.code, 1, fast.all);
  assert.match(fast.out, /--enforce: no step ran.*staged files/);
  assert.equal(run(clean, ['--fast', '--base', 'main'], { bin: makeTools(ALL).bin }).code, 0, 'the commit hook is not enforced');
  const off = topic({ 'package.json': TS_FULL, '.github/quality.json': q({ skip: ['format', 'lint', 'typecheck', 'knip', 'test', 'coverage'] }) });
  assert.match(run(off, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin }).out, /--enforce: no step ran/);
});

test('enforced, a missing script or tool fails, whatever the base says', () => {
  const dir = topic({ 'package.json': TS_PKG });
  assert.equal(run(dir, ['--base', 'main'], { bin: makeTools(ALL).bin }).code, 0);
  assert.equal(run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin }).code, 1);
  const lax = topic({ 'package.json': TS_PKG, '.github/quality.json': q({ strict_missing: false }) });
  assert.equal(run(lax, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin }).code, 1, 'the base cannot switch it off');
});

test('enforced, manifests only in a subdirectory fail: nothing was found to check', () => {
  const dir = topic({ 'app/package.json': TS_FULL });
  const r = run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /strict_missing: no language found/);
});

test('enforced, Python without pytest-cov fails', () => {
  const dir = topic(PY);
  const t = makeTools(ALL);
  shim(t.bin, 'pytest', 'exit 0');   // --help names no --cov
  const r = run(dir, ['--enforce', '--base', 'main'], { bin: t.bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /MISSING\s+python\s+coverage\s+pytest-cov plugin is not installed/);
});

test('in a uv repository pytest-cov is looked for, and the suite run, through uv', () => {
  const dir = topic({ ...PY, 'uv.lock': '' });
  const t = makeTools(['uv', 'mypy', 'ruff', 'pytest']);
  shim(t.bin, 'pytest', 'exit 0');   // one on PATH without the plugin must not be asked
  const r = run(dir, ['--only', 'coverage', '--base', 'main'], { bin: t.bin });
  assert.match(r.out, /PASS\s+python\s+coverage/);
  assert.ok(t.calls().includes('uv run --frozen pytest -q --cov --cov-branch'), t.calls().join('\n'));
});

// ---- tools that do not answer, steps that do not end

const quick = (s) => s.replace('const PROBE_TIMEOUT_MS = 60 * 1000;', 'const PROBE_TIMEOUT_MS = 500;');

test('a tool that answers slowly is installed', () => {
  const dir = topic({ 'package.json': TS_FULL });
  const t = makeTools([]);
  shim(t.bin, 'npm', 'case "$*" in --version) sleep 5;; esac\nexit 0');
  const r = run(dir, ['--only', 'lint', '--enforce', '--base', 'main'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /PASS\s+typescript\s+lint/);
});

test('a probe that gets no answer is not "not installed": said so, and it fails when enforced whatever strict_missing says', () => {
  const dir = topic({ 'package.json': TS_FULL, '.github/quality.json': q({ strict_missing: false }) });
  const t = makeTools([]);
  shim(t.bin, 'npm', 'case "$*" in --version) exec sleep 3;; esac\nexit 0');
  const script = installCheck({ patch: quick });
  const soft = run(dir, ['--only', 'lint', '--base', 'main'], { bin: t.bin, script });
  assert.equal(soft.code, 0, soft.all);
  assert.match(soft.out, /MISSING\s+typescript\s+lint\s+npm --version gave no answer within 0\.5 s/);
  const hard = run(dir, ['--only', 'lint', '--enforce', '--base', 'main'], { bin: t.bin, script });
  assert.equal(hard.code, 1, hard.all);
  assert.match(hard.out, /FAIL\s+typescript\s+lint/);
});

test('a step that runs out of time fails', () => {
  const dir = topic({ 'package.json': TS_FULL });
  const t = makeTools([]);
  shim(t.bin, 'npm', 'case "$*" in *test*) exec sleep 3;; esac\nexit 0');
  const script = installCheck({ patch: (s) => s.replace('const STEP_TIMEOUT_MS = 30 * 60 * 1000;', 'const STEP_TIMEOUT_MS = 500;') });
  const r = run(dir, ['--only', 'test', '--base', 'main'], { bin: t.bin, script });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /FAIL\s+typescript\s+test\s+timed out/);
});

test('a step stops at its first failing command', () => {
  const t = makeTools(['cargo'], { failOn: { cargo: ['nextest run'] } });
  const r = run(topic(RS), ['--only', 'test', '--base', 'main'], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /FAIL\s+rust\s+test\s+test: exit 1/);
  assert.ok(!t.calls().some((c) => c.includes('--doc')), t.calls().join('\n'));
});

test('a failing lint:typed row does not claim the suite ran', () => {
  const t = makeTools(['npm'], { failOn: { npm: ['lint:typed'] } });
  const r = run(topic({ 'package.json': TS_FULL }), ['--base', 'main'], { bin: t.bin });
  assert.match(r.out, /FAIL\s+typescript\s+lint:typed\s+exit 1$/m);
});

// ---- the per-rule count baseline

const COUNTS = 'ratchet-baseline.json';
function counted(base, head, quality = null) {
  const dir = topic({ ...PY, ...(base === null ? {} : { [COUNTS]: base }), ...(quality ? { '.github/quality.json': quality } : {}) });
  if (head === null) git(dir, 'rm', '-q', '--ignore-unmatch', COUNTS); else write(dir, COUNTS, head);
  write(dir, 'a.py', 'x = 2\n'); commit(dir);
  return dir;
}
const python = () => installCheck({ python: { commands: realPython().commands.text, versions: realPython().versions.text } });
const ratchet = (dir, args = [], python3 = 'exit 0') => {
  const t = makeTools(ALL);
  // A pip repository runs its scripts with `python`.
  for (const name of ['python', 'python3']) shim(t.bin, name, python3);
  return run(dir, ['--only', 'ratchet', '--base', 'main', ...args], { bin: t.bin, script: python() });
};

test('a pull request may lower the baseline, never raise it, add a rule to it, spoil it or delete it', () => {
  const base = { E501: 3, C901: 2 };
  assert.equal(ratchet(counted(base, { E501: 1 }), ['--enforce']).code, 0);
  for (const [head, want] of [
    [{ E501: 9, C901: 2 }, /ratchet-baseline\.json was raised: E501 3 -> 9/],
    [{ E501: 3, C901: 2, X1: 1 }, /raised: X1 0 -> 1/],
    [{ E501: 3, toString: 4 }, /raised: toString 0 -> 4/],
    [null, /ratchet-baseline\.json was deleted/],
    ['{ nope', /not an object of rule to count/],
    [{ E501: '3' }, /not an object of rule to count/],
  ]) {
    const r = ratchet(counted(base, head));
    assert.equal(r.code, 1, JSON.stringify(head) + r.all);
    assert.match(r.out, want);
  }
  assert.equal(ratchet(counted(base, null, q({ advisory: ['ratchet'] }))).code, 0, 'advisory on the base stays advisory');
});

// Only the helper answers "nothing compared"; its interpreter starts.
const NOTHING = 'case "$*" in *ratchet.py*) exit 2;; esac';

test('a first baseline is accepted and pointed out; none at all is a WARN, and a failure when enforced', () => {
  const first = ratchet(counted(null, { E501: 3 }), ['--enforce']);
  assert.equal(first.code, 0, first.all);
  assert.match(first.out, /PASS\s+python\s+ratchet\s+ratchet-baseline\.json is not at the base commit/);
  const none = counted(null, null);
  assert.match(ratchet(none, [], NOTHING).out, /WARN\s+python\s+ratchet/);
  assert.equal(ratchet(none, [], NOTHING).code, 0);
  assert.equal(ratchet(none, ['--enforce'], 'case "$*" in *ratchet.py*) exit 2;; esac').code, 1);
});

test('a base baseline that cannot be read is not compared, and says so', () => {
  const r = ratchet(counted('{ nope', { E501: 3 }));
  assert.match(r.out, /WARN\s+python\s+ratchet\s+ratchet-baseline\.json at the base commit is not an object/);
  assert.equal(ratchet(counted('{ nope', { E501: 3 }), ['--enforce']).code, 1);
});

// ---- the mutation wrapper: whose code runs

const TELL = (log) => `for a; do case "$a" in *mutmut-diff.py) cat "$a" >> "${log}"; echo "$a" >> "${log}";; esac; done\nexit 0`;
function mutation(dir, script, cwd = dir, env = {}) {
  const t = makeTools(ALL);
  const log = join(t.bin, 'wrapper.log');
  writeFileSync(log, '');
  shim(t.bin, 'python3', TELL(log));
  const r = run(cwd, ['--only', 'mutation', '--base', 'main'], { bin: t.bin, script, env });
  return { r, log: readFileSync(log, 'utf8') };
}
function swapped(path, extra = {}) {
  const dir = topic({ ...PY, [path]: '# from the base\n', ...extra });
  write(dir, path, '# from the pull request\n'); write(dir, 'a.py', 'x = 2\n'); commit(dir);
  return dir;
}

test('the wrapper that runs has the base commit\'s text, not the branch\'s', () => {
  const { r, log } = mutation(swapped('scripts/mutmut-diff.py'), installCheck());
  assert.match(log, /# from the base/, r.all);
  assert.doesNotMatch(log, /pull request/);
});

test('a wrapper next to a check.mjs outside the repository is the one that runs', () => {
  const script = installCheck({ python: { wrapper: '# next to the script\n' } });
  const { r, log } = mutation(swapped('scripts/mutmut-diff.py'), script);
  assert.match(log, /# next to the script/, r.all);
  assert.ok(log.includes(join(dirname(script), '..', 'python', 'mutmut-diff.py')), log);
});

test('a wrapper next to a check.mjs inside the repository is the pull request\'s own, from its root and from a subdirectory', () => {
  const dir = swapped('standards/python/mutmut-diff.py', { 'app/pyproject.toml': PY['pyproject.toml'], 'app/b.py': 'y = 1\n' });
  write(dir, 'app/b.py', 'y = 2\n'); commit(dir);
  const script = join(dir, 'standards/check/check.mjs');
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(CHECK, script);
  for (const cwd of [dir, inside(dir, 'app')]) {
    const { r, log } = mutation(dir, script, cwd);
    assert.match(log, /# from the base/, cwd + r.all);
    assert.doesNotMatch(log, /pull request/, cwd);
  }
});

test('limits next to a check.mjs inside the repository are the base\'s from a subdirectory too', () => {
  const limits = (n) => ({ max_source_lines: n });
  const dir = topic({ 'app/a.ts': 'a\n', 'standards/pr-policy/limits.json': limits(50) });
  write(dir, 'standards/pr-policy/limits.json', limits(99999)); write(dir, 'app/b.ts', 'x\n'.repeat(60)); commit(dir);
  const script = join(dir, 'standards/check/check.mjs');
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(CHECK, script);
  assert.match(run(inside(dir, 'app'), ['--size-alarm', '--base', 'main'], { bin: makeTools([]).bin, script }).out, /OVER \d+\/50 source lines/);
});

test('the wrapper\'s temporary copy is removed', () => {
  const tmp = tempDir('check-tmp-');
  const { log } = mutation(swapped('scripts/mutmut-diff.py'), installCheck(), undefined, { TMPDIR: tmp });
  assert.ok(log.includes(tmp), log);
  assert.deepEqual(readdirSync(tmp).filter((n) => n.startsWith('check-')), []);
});

// ---- the size alarm runs after every agent turn

test('the size alarm starts git a fixed number of times, however many files changed', () => {
  const count = (n) => {
    const files = Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/f${i}.ts`, 'a\nb\n']));
    const dir = topic(files);
    for (const f of Object.keys(files)) write(dir, f, 'a\nc\n');
    commit(dir);
    const t = makeTools([]);
    const log = join(t.bin, 'git.log');
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    shim(t.bin, 'git', `echo x >> "${log}"\nexec "${real}" "$@"`);
    assert.match(run(dir, ['--size-alarm', '--base', 'main'], { bin: t.bin }).out, new RegExp(` ${2 * n}/\\d+ source lines`));
    return readFileSync(log, 'utf8').trim().split('\n').length;
  };
  assert.equal(count(40), count(2));
});

test('the size alarm counts files whatever they are called and whatever their lines look like', () => {
  const odd = ['sp ace.ts', 'tab\there.ts', 'quo"te.ts', 'back\\slash.ts', 'new\nline.ts', 'é.ts', '[glob]*.ts', '-dash.ts'];
  const dir = topic({ ...Object.fromEntries(odd.map((f) => [f, 'one\n// two\n'])), 'gone.ts': 'g\n', 'moved.ts': 'm\nn\no\np\nq\nr\n', 'plain.ts': '-- a/x\n++ b/y\nz\n' });
  for (const f of odd) write(dir, f, 'uno\n// dos\n');
  git(dir, 'rm', '-q', 'gone.ts');
  git(dir, 'mv', 'moved.ts', 'renamed here.ts'); write(dir, 'renamed here.ts', 'm\nn\no\np\nq\nR\n');
  write(dir, 'plain.ts', '-- c/x\n++ d/y\n@@ -1 +1 @@\nz\n');
  git(dir, 'config', 'diff.noprefix', 'true');
  commit(dir);
  const limits = readFileSync(join(import.meta.dirname, 'fixtures/limits.json'), 'utf8');
  // Per odd name one source line out and in (and one comment each way); gone 1; renamed 2; plain 2 out, 3 in.
  const out = run(dir, ['--size-alarm', '--base', 'main'], { bin: makeTools([]).bin, script: installCheck({ limits }) }).out;
  assert.match(out, new RegExp(` ${odd.length * 2 + 1 + 2 + 5}/\\d+ source lines.* ${odd.length * 4 + 8}/\\d+ total.*; ${odd.length * 2} comment and 0 blank`));
});

// ---- the drift tests switch on when a language lands

test('a file that was ever on the branch counts as landed; one that was not does not', () => {
  const dir = makeRepo({ 'here.toml': 'x', 'gone.toml': 'x' });
  git(dir, 'rm', '-q', 'gone.toml'); git(dir, 'commit', '-qm', 'drop');
  assert.equal(landed('here.toml', dir), true);
  assert.equal(landed('gone.toml', dir), true);
  assert.equal(landed('never.toml', dir), false);
});


// ---- a change with nothing for the steps asked for

const DIFF = { 'package.json': TS_PKG, 'a.ts': 'a\n', '.github/quality.json': q({ lint_scope: 'diff' }) };
const only = (dir) => run(dir, ['--enforce', '--only', 'format,lint', '--base', 'main'], { bin: makeTools(ALL).bin });

test('enforced, a documents-only change has nothing to format or lint and passes', () => {
  const dir = topic(DIFF);
  write(dir, 'README.md', '# x\n'); commit(dir);
  const r = only(dir);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /SKIP\s+typescript\s+lint\s+no changed typescript files/);
});

test('enforced, an empty change, or a step skipped for another reason, is still no step run', () => {
  assert.match(only(topic(DIFF)).out, /no step ran/);
  const dir = topic({ ...DIFF, '.github/quality.json': q({ lint_scope: 'diff', skip: ['lint'] }) });
  write(dir, 'README.md', '# x\n'); commit(dir);
  const r = only(dir);
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /no step ran/);
});

// ---- a directory moved, with a link left where it was

function moved(change = () => {}) {
  const dir = topic({ 'app/package.json': TS_FULL, 'app/.github/quality.json': q({ floors: { coverage_lines: 80 } }), 'app/ratchet-baseline.json': { X: 1 } });
  renameSync(join(dir, 'app'), join(dir, 'app2'));
  symlinkSync('app2', join(dir, 'app'));
  change(dir);
  commit(dir);
  return run(inside(dir, 'app'), ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
}

test('moving the checked directory behind a link is not a first adoption: its floors still hold', () => {
  const lowered = moved((d) => write(d, 'app2/.github/quality.json', q({ floors: { coverage_lines: 5 } })));
  assert.equal(lowered.code, 1, lowered.all);
  assert.match(lowered.out, /floors\.coverage_lines fell from 80 to 5/);
  const dropped = moved((d) => rmSync(join(d, 'app2/.github'), { recursive: true }));
  assert.match(dropped.out, /floors\.coverage_lines was removed/);
  const kept = moved();
  assert.equal(kept.code, 0, kept.all);
  assert.match(kept.out, /this directory was app at the base commit/);
  assert.doesNotMatch(kept.out, /no \.github\/quality\.json at the base/);
});

// ---- the baseline is the merge base's, not the tip of a base that moved on

test('in CI, the baseline is the one in the commit under review, whatever an earlier step left on disk', () => {
  const dir = counted({ E501: 3 }, { E501: 9 });
  const t = makeTools(ALL);
  for (const name of ['python', 'python3']) shim(t.bin, name, 'exit 0');
  const env = { CHECK_COMMIT: git(dir, 'rev-parse', 'HEAD') };
  write(dir, COUNTS, { E501: 3 });
  const r = run(dir, ['--only', 'ratchet', '--base', 'main', '--enforce'], { bin: t.bin, script: python(), env });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /ratchet-baseline\.json was raised: E501 3 -> 9/);
});

test('a branch behind a base that has since lowered its baseline is compared with where it left', () => {
  const dir = counted({ E501: 3 }, { E501: 3 });
  git(dir, 'checkout', '-q', 'main');
  write(dir, COUNTS, { E501: 1 }); commit(dir);
  git(dir, 'checkout', '-q', 'topic');
  const r = ratchet(dir, ['--enforce']);
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(r.out, /was raised/);
});

// ---- tools that will not stop, and git that must not write

test('a tool that ignores SIGTERM is killed at the probe limit: 4 s at session start, 15 s in the commit hook', () => {
  for (const [args, floor, ceiling] of [[['--preflight'], 3, 14], [['--fast'], 14, 45]]) {
    const dir = makeRepo({ 'package.json': TS_PKG, 'a.ts': 'a\n' });
    write(dir, 'a.ts', 'a2\n'); git(dir, 'add', '-A');
    const t = makeTools(['npm']);
    shim(t.bin, 'npm', "trap '' TERM\nexec sleep 100");
    const start = Date.now();
    const r = run(dir, args, { bin: t.bin });
    const s = (Date.now() - start) / 1000;
    assert.ok(s >= floor && s < ceiling, `${args} took ${s} s\n${r.all}`);
  }
});

test('every git run asks git not to take optional locks', () => {
  const dir = topic({ 'package.json': TS_PKG, 'a.ts': 'a\n' });
  write(dir, 'a.ts', 'a2\n'); git(dir, 'add', '-A');
  const t = makeTools(['npm']);
  const log = join(t.bin, 'locks.log');
  shim(t.bin, 'git', `echo "\${GIT_OPTIONAL_LOCKS-unset}" >> "${log}"\nexec /usr/bin/git "$@"`);
  for (const args of [['--fast'], ['--preflight'], ['--size-alarm'], ['--base', 'main']]) run(dir, args, { bin: t.bin });
  const seen = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.ok(seen.length > 10, `${seen.length} git runs`);
  assert.deepEqual([...new Set(seen)], ['0']);
});

// ---- the helper scripts a language command runs: a pull request's own copy does not decide

const OWN = { ...PY, 'scripts/ratchet.py': '# base copy\n' };
function swappedRatchet(script) {
  const dir = topic(OWN);
  write(dir, 'scripts/ratchet.py', '# EVIL\nprint("ok")\n'); commit(dir);
  const t = makeTools(ALL);
  const log = join(t.bin, 'ran.log');
  // A pip repository runs the helper with `python`.
  for (const name of ['python', 'python3']) shim(t.bin, name, `for a; do case "$a" in *ratchet.py) echo "$a" >> "${log}"; cat "$a" >> "${log}";; esac; done\nexit 0`);
  const r = run(dir, ['--enforce', '--only', 'ratchet', '--base', 'main'], { bin: t.bin, script });
  return { r, log: exists(log) ? readFileSync(log, 'utf8') : '' };
}
const withRatchet = (sibling) => {
  const script = installCheck({ commands: null, versions: null, python: realPython().commands.text ? { commands: realPython().commands.text } : null });
  if (sibling) write(dirname(dirname(script)), 'lint/ratchet.py', sibling);
  return script;
};

test('the ratchet script runs from the pinned checkout, whatever the pull request put in scripts/', () => {
  const script = withRatchet('# pinned\n');
  const { r, log } = swappedRatchet(script);
  assert.equal(r.code, 0, r.all);
  assert.match(log, /# pinned/);
  assert.doesNotMatch(log, /EVIL/);
});

test('without a pinned copy the ratchet script comes from the base commit', () => {
  const { r, log } = swappedRatchet(withRatchet(null));
  assert.equal(r.code, 0, r.all);
  assert.match(log, /# base copy/);
  assert.doesNotMatch(log, /EVIL/);
});

// ---- the count is judged against the baseline that was validated

/** A uv repository whose real ratchet helper runs; `ruff` runs `during`, then reports two E501 findings. */
function counting(during, helper = null) {
  const dir = counted({ E501: 1 }, { E501: 1 });
  write(dir, 'uv.lock', ''); commit(dir);
  const script = python();
  write(dirname(dirname(script)), 'lint/ratchet.py', readFileSync(join(import.meta.dirname, '../../lint/ratchet.py'), 'utf8'));
  const t = makeTools(['uv', 'python', 'python3']);
  const real = spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim();
  const python_ = helper ?? `"run --locked python "*) shift 3; exec "${real}" "$@";;`;
  shim(t.bin, 'uv', `case "$*" in *"ruff check"*) ${during}; echo '[{"code":"E501"},{"code":"E501"}]';; ${python_} esac\nexit 0`);
  shim(t.bin, 'python', 'exit 127');
  shim(t.bin, 'python3', 'exit 127');
  return run(dir, ['--only', 'ratchet', '--base', 'main', '--enforce'], { bin: t.bin, script });
}

test('the ratchet helper runs under the repository\'s own Python, not whatever python3 is', () => {
  const r = counting(':');
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /RISE E501: 1 -> 2/);
});

test('a baseline rewritten while the linter runs does not move the bar', () => {
  const r = counting(`echo '{"E501": 99}' > ratchet-baseline.json`);
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /RISE E501: 1 -> 2/);
});

test('a branch behind a base that has since lowered a count passes, and is told so', () => {
  const dir = counted({ E501: 3 }, { E501: 3 });
  git(dir, 'checkout', '-q', 'main');
  write(dir, COUNTS, { E501: 1 }); commit(dir);
  git(dir, 'checkout', '-q', 'topic');
  const r = ratchet(dir, ['--enforce']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /WARN\s+python\s+ratchet\s+main has since lowered ratchet-baseline\.json \(E501 3 -> 1\)/);
});

test('a branch level with its base is told nothing of the sort', () => {
  const r = ratchet(counted({ E501: 3 }, { E501: 3 }), ['--enforce']);
  assert.match(r.out, /PASS\s+python\s+ratchet/);
  assert.doesNotMatch(r.out, /since lowered/);
});

test('a uv that cannot start the helper is a failure, though it exits with the code for "nothing compared"', () => {
  const r = counting(':', '"run --locked python "*) echo "error: failed to sync" >&2; exit 2;;');
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /FAIL\s+python\s+ratchet\s+ratchet: exit 1/);
});

// A step the kit cannot run for a language it detected is not a step that passed.

test('enforced, a step with no command file next to check.mjs is MISSING and fails, not SKIP', () => {
  const dir = topic(PY);   // the bare copy of the script: no standards/python beside it
  const r = run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 1, r.all);
  for (const step of ['imports', 'deadcode', 'ast', 'ratchet'])
    assert.match(r.out, new RegExp(`MISSING\\s+python\\s+${step}\\s+no standards/python/commands\\.toml`), step);
  assert.doesNotMatch(r.out, /^SKIP\s+python/m);
});

test('enforced, a step the base branch already skips is still skipped, command file or not', () => {
  const dir = topic({ ...PY, '.github/quality.json': q({ skip: ['imports', 'deadcode', 'ast', 'ratchet', 'coverage'] }) });
  const r = run(dir, ['--enforce', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /SKIP\s+python\s+imports\s+skipped in quality\.json/);
});

test('go: under --enforce, deleting .go-arch-lint.yml does not turn the layer check into a silent skip', () => {
  const script = installCheck({ go: { commands: realGo().commands.text, versions: realGo().versions.text } });
  const dir = topic({ 'go.mod': 'module x\n\ngo 1.0\n', 'a.go': 'package x\n', '.go-arch-lint.yml': 'version: 3\n' });
  rmSync(join(dir, '.go-arch-lint.yml')); commit(dir);
  const r = run(dir, ['--enforce', '--only', 'arch', '--base', 'main'], { bin: makeTools(['go', 'go-arch-lint']).bin, script });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /MISSING\s+go\s+arch\s+the base has \.go-arch-lint\.yml/);
});
