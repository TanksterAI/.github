import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, makeTools, run, git, write, TS_PKG } from './helpers.mjs';

const ALL = ['npm', 'ruff', 'mypy', 'pytest', 'mutmut', 'cargo', 'python3', 'python'];
// The script npm ran, or "exec <command>" where a narrowed run calls Biome itself.
const names = (t) => t.calls().filter((c) => c.startsWith('npm')).map((c) => (c.startsWith('npm exec') ? `exec ${c.split(' ')[6]}` : c.split(' ')[3]));
const pkg = (extra = {}) => ({ ...TS_PKG, scripts: { ...TS_PKG.scripts, ...extra } });

function changed(files) {
  const dir = makeRepo({ 'src/a.ts': 'a', ...files });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'src/a.ts', 'changed'); git(dir, 'commit', '-qam', 'change');
  return dir;
}

// ---- mutation

test('mutation calls the repo\'s test:mutation:diff script and passes the base through --base', () => {
  const dir = changed({ 'package.json': TS_PKG });
  const t = makeTools(ALL);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.ok(t.calls().includes('npm run --silent test:mutation:diff -- --base main'), t.calls().join('\n'));
  assert.ok(!names(t).includes('test:mutation'), 'the unscoped script is never the fallback');
});

test('without a test:mutation:diff script the step is MISSING and nothing unscoped runs', () => {
  const { 'test:mutation:diff': _drop, ...rest } = TS_PKG.scripts;
  const dir = changed({ 'package.json': { ...TS_PKG, scripts: rest } });
  const t = makeTools(ALL);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin });
  assert.match(r.out, /MISSING\s+typescript\s+mutation\s+.*test:mutation:diff/);
  assert.ok(!names(t).includes('test:mutation'));
});

// ---- the step lists

test('--full is the check script: format:check, lint, typecheck, test, and the suite runs once', () => {
  const dir = makeRepo({ 'package.json': pkg({ knip: 'knip' }) });
  const t = makeTools(ALL);
  assert.equal(run(dir, ['--full'], { bin: t.bin }).code, 0);
  assert.deepEqual(names(t), ['format:check', 'lint', 'typecheck', 'test']);
});

test('the default run is the check:full script: adds knip and coverage, and the suite still runs once', () => {
  const dir = makeRepo({ 'package.json': pkg({ knip: 'knip' }) });
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(names(t), ['format:check', 'lint', 'typecheck', 'knip', 'test:coverage']);
  assert.match(r.out, /PASS\s+typescript\s+test\s+run by the coverage step/);
});

test('the default run with --mutation ends with the diff mutation, as check:full does', () => {
  const dir = changed({ 'package.json': pkg({ knip: 'knip' }) });
  const t = makeTools(ALL);
  run(dir, ['--mutation', '--base', 'main'], { bin: t.bin });
  assert.deepEqual(names(t), ['format:check', 'lint', 'typecheck', 'knip', 'test:coverage', 'test:mutation:diff']);
});

test('no knip script: reported as MISSING, distinctly, and a failure under strict_missing', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = run(dir, [], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /MISSING\s+typescript\s+knip\s+.*no "knip" script/);
  const strict = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': { version: 1, strict_missing: true } });
  assert.equal(run(strict, [], { bin: makeTools(ALL).bin }).code, 1);
});

// ---- a delegated coverage failure is a test failure

const advisoryCoverage = { version: 1, advisory: ['coverage'] };

test('a failing suite run by the coverage step still fails when only coverage is advisory', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': advisoryCoverage });
  const t = makeTools(ALL, { failOn: { npm: ['test:coverage'] } });
  const r = run(dir, [], { bin: t.bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.out, /FAIL\s+typescript\s+coverage\s+.*counted as the test step/);
  assert.doesNotMatch(r.out, /WARN\s+typescript\s+coverage/);
  assert.equal(names(t).filter((n) => n.startsWith('test')).length, 1, 'the suite still runs once');
});

test('the same failure is advisory when the test step is advisory', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': { version: 1, advisory: ['test'] } });
  const r = run(dir, [], { bin: makeTools(ALL, { failOn: { npm: ['test:coverage'] } }).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /WARN\s+typescript\s+coverage/);
});

test('without delegation (--full runs test itself) coverage advisory changes nothing about test', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': advisoryCoverage });
  const r = run(dir, ['--full'], { bin: makeTools(ALL, { failOn: { npm: ['run --silent test'] } }).bin });
  assert.equal(r.code, 1, r.all);
});

test('a failing pytest --cov run is a test failure too when only coverage is advisory', () => {
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname="x"\n', '.github/quality.json': advisoryCoverage });
  const r = run(dir, [], { bin: makeTools(ALL, { failOn: { pytest: ['--cov'] } }).bin });
  assert.equal(r.code, 1, r.all);
});

test('no coverage script: the suite runs on its own, still once', () => {
  const { 'test:coverage': _drop, ...rest } = TS_PKG.scripts;
  const dir = makeRepo({ 'package.json': { ...TS_PKG, scripts: rest } });
  const t = makeTools(ALL);
  run(dir, [], { bin: t.bin });
  assert.equal(names(t).filter((n) => n === 'test').length, 1);
});

// ---- lint tiers: untyped at commit, typed at push and in CI

const TIERS = { 'lint:fast': 'eslint untyped + biome', 'lint:typed': 'eslint typed' };

test('--fast runs lint:fast (untyped ESLint + Biome), never the typed rules, and says they are deferred', () => {
  const dir = makeRepo({ 'package.json': pkg(TIERS), 'src/a.ts': 'a' });
  write(dir, 'src/a.ts', 'a2'); git(dir, 'add', 'src/a.ts');
  const t = makeTools(ALL);
  const r = run(dir, ['--fast'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(names(t), ['exec format', 'lint:fast']);
  assert.match(r.out, /lint:typed.*--full and CI/);
});

test('--fast falls back to the lint script when there is no lint:fast', () => {
  const dir = makeRepo({ 'package.json': pkg({ 'lint:typed': 'eslint typed' }), 'src/a.ts': 'a' });
  write(dir, 'src/a.ts', 'a2'); git(dir, 'add', 'src/a.ts');
  const t = makeTools(ALL);
  run(dir, ['--fast'], { bin: t.bin });
  assert.deepEqual(names(t), ['exec format', 'exec lint']);
});

test('--full runs lint, then the typed rules (lint:typed), over the whole program', () => {
  const dir = makeRepo({ 'package.json': pkg(TIERS) });
  const t = makeTools(ALL);
  const r = run(dir, ['--full'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(names(t), ['format:check', 'lint', 'lint:typed', 'typecheck', 'test']);
  assert.ok(!t.calls().some((c) => c.includes('lint:fast')));
});

test('the default (CI) run includes the typed rules too', () => {
  const dir = makeRepo({ 'package.json': pkg(TIERS) });
  const t = makeTools(ALL);
  run(dir, [], { bin: t.bin });
  assert.ok(names(t).includes('lint:typed'));
});

test('a failing lint:typed fails the run, and is advisory only if lint is', () => {
  const dir = makeRepo({ 'package.json': pkg(TIERS) });
  const t = makeTools(ALL, { failOn: { npm: ['lint:typed'] } });
  const r = run(dir, ['--full'], { bin: t.bin });
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL\s+typescript\s+lint:typed/);
});

test('no lint:typed script: MISSING with a printed reason in --full, and a failure under strict_missing', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = run(dir, ['--full'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /MISSING\s+typescript\s+lint:typed\s+.*no "lint:typed" script/);
  const strict = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': { version: 1, strict_missing: true } });
  assert.equal(run(strict, ['--full'], { bin: makeTools(ALL).bin }).code, 1);
});

test('--fast with strict_missing does not demand the typed tier it never runs', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, 'src/a.ts': 'a', '.github/quality.json': { version: 1, strict_missing: true } });
  write(dir, 'src/a.ts', 'a2'); git(dir, 'add', 'src/a.ts');
  assert.equal(run(dir, ['--fast'], { bin: makeTools(ALL).bin }).code, 0);
});

test('a lint:typed failure is never advisory unless lint is configured advisory', () => {
  const t = () => makeTools(ALL, { failOn: { npm: ['lint:typed'] } });
  const plain = run(makeRepo({ 'package.json': pkg(TIERS) }), ['--full'], { bin: t().bin });
  assert.equal(plain.code, 1);
  assert.match(plain.out, /FAIL\s+typescript\s+lint:typed/);
  const mutationOnly = run(makeRepo({ 'package.json': pkg(TIERS), '.github/quality.json': { version: 1, advisory: ['mutation', 'test'] } }), ['--full'], { bin: t().bin });
  assert.equal(mutationOnly.code, 1, 'advisory test/mutation do not soften lint:typed');
  const configured = run(makeRepo({ 'package.json': pkg(TIERS), '.github/quality.json': { version: 1, advisory: ['lint'] } }), ['--full'], { bin: t().bin });
  assert.equal(configured.code, 0, configured.all);
  assert.match(configured.out, /WARN\s+typescript\s+lint:typed/);
});

// ---- a narrowed run of a script that names the whole repository

function staged(scripts) {
  const dir = makeRepo({ 'package.json': pkg(scripts), 'src/a.ts': 'a' });
  write(dir, 'src/a.ts', 'a2'); git(dir, 'add', 'src/a.ts');
  const t = makeTools(ALL);
  const r = run(dir, ['--fast'], { bin: t.bin });
  return { r, calls: t.calls().filter((c) => c.startsWith('npm')) };
}

test('a script that ends in npm run gets no file names: they would reach only its last step', () => {
  const { r, calls } = staged({ lint: 'npm run lint:a && npm run knip', 'lint:a': 'biome lint .', knip: 'knip' });
  assert.ok(calls.includes('npm run --silent lint'), calls.join('\n'));
  assert.match(r.out, /PASS\s+typescript\s+lint\s+the "lint" script ends in "npm run": run as written, without file names/, r.all);
});

test('a Biome script that targets "." is run on the files instead, keeping its flags', () => {
  const { r, calls } = staged({ 'format:check': 'biome check --linter-enabled=false .', 'lint:fast': 'biome lint --error-on-warnings ./' });
  assert.deepEqual(calls, [
    'npm exec --no --offline -- biome check --linter-enabled=false --no-errors-on-unmatched src/a.ts',
    'npm exec --no --offline -- biome lint --error-on-warnings --no-errors-on-unmatched src/a.ts',
  ], r.all);
});

for (const [why, scripts] of [
  ['runs a second tool', { lint: 'eslint . && biome lint .' }],
  ['has a pre script', { lint: 'biome lint .', prelint: 'echo generate' }],
  ['is another tool', { lint: 'eslint .' }],
]) {
  test(`a script that targets "." and ${why} is run as written, and the row says it was not narrowed`, () => {
    const { r, calls } = staged(scripts);
    assert.ok(calls.includes('npm run --silent lint -- src/a.ts'), calls.join('\n'));
    assert.match(r.out, /PASS\s+typescript\s+lint\s+the "lint" script targets "\.": the whole repository was checked/, r.all);
  });
}

const DIFF = JSON.stringify({ version: 1, lint_scope: 'diff' });
for (const [mode, quality] of [['--fast', null], ['lint_scope "diff"', DIFF]]) {
  const changed = (scripts) => {
    const dir = makeRepo({ 'package.json': pkg(scripts), 'src/a.ts': 'a', ...(quality ? { '.github/quality.json': quality } : {}) });
    git(dir, 'checkout', '-q', '-b', 'topic');
    write(dir, 'scripts/x.ts', 'x'); git(dir, 'add', 'scripts/x.ts');
    if (quality) git(dir, 'commit', '-qm', 'x');
    const t = makeTools(ALL);
    const r = run(dir, ['--only', 'lint', ...(quality ? ['--base', 'main'] : ['--fast'])], { bin: t.bin });
    return { r, calls: t.calls().filter((c) => c.startsWith('npm run')) };
  };

  test(`${mode}: a script with npm run before its last command still gets the changed files`, () => {
    const { r, calls } = changed({ gen: 'true', lint: 'npm run gen && biome lint src' });
    assert.deepEqual(calls, ['npm run --silent lint -- scripts/x.ts'], r.all);
    assert.doesNotMatch(r.out, /whole repository/, r.all);
  });

  test(`${mode}: a script ending in npm run is run as written, with no claim about what it covers`, () => {
    const { r, calls } = changed({ 'lint:src': 'biome lint src', lint: 'echo generate; npm run lint:src' });
    assert.deepEqual(calls, ['npm run --silent lint'], r.all);
    assert.match(r.out, /the "lint" script ends in "npm run": run as written, without file names/, r.all);
    assert.doesNotMatch(r.out, /whole repository/, r.all);
  });
}
