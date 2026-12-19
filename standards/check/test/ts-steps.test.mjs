import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, makeTools, run, git, write, TS_PKG } from './helpers.mjs';

const ALL = ['npm', 'ruff', 'mypy', 'pytest', 'mutmut', 'cargo', 'python3', 'python'];
const names = (t) => t.calls().filter((c) => c.startsWith('npm')).map((c) => c.split(' ')[3]);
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
  assert.match(r.out, /SKIP\s+typescript\s+test\s+.*test:coverage/);
});

test('the default run with --mutation ends with the diff mutation, as check:full does', () => {
  const dir = changed({ 'package.json': pkg({ knip: 'knip' }) });
  const t = makeTools(ALL);
  run(dir, ['--mutation', '--base', 'main'], { bin: t.bin });
  assert.deepEqual(names(t), ['format:check', 'lint', 'typecheck', 'knip', 'test:coverage', 'test:mutation:diff']);
});

test('no knip script: the step is skipped with a printed reason, not silently', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = run(dir, [], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /SKIP\s+typescript\s+knip\s+.*no "knip" script/);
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
  assert.deepEqual(names(t), ['format:check', 'lint:fast']);
  assert.match(r.out, /lint:typed.*--full and CI/);
});

test('--fast falls back to the lint script when there is no lint:fast', () => {
  const dir = makeRepo({ 'package.json': pkg({ 'lint:typed': 'eslint typed' }), 'src/a.ts': 'a' });
  write(dir, 'src/a.ts', 'a2'); git(dir, 'add', 'src/a.ts');
  const t = makeTools(ALL);
  run(dir, ['--fast'], { bin: t.bin });
  assert.deepEqual(names(t), ['format:check', 'lint']);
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

test('no lint:typed script: skipped with a printed reason in --full, never silently', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = run(dir, ['--full'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /SKIP\s+typescript\s+lint:typed\s+.*no "lint:typed" script/);
});
