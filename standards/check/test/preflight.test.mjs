import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRepo, makeTools, run, git, write, TS_PKG } from './helpers.mjs';

const ALL = ['npm', 'python3', 'python', 'cargo'];

test('--preflight on a fresh branch: branch, base, tools, quality.json, limits', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': { version: 1, floors: { coverage_lines: 75 } } });
  git(dir, 'checkout', '-q', '-b', 'feature/x');
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /branch: feature\/x/);
  assert.match(r.out, /fresh/);
  assert.match(r.out, /typescript\s+npm\s+ok/);
  assert.match(r.out, /quality\.json: loaded/);
  assert.match(r.out, /coverage_lines.*75/);
  assert.match(r.out, /size limit: 400/);
});

test('--preflight flags a stale branch, the default branch, missing tools and no quality.json, and still exits 0', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  git(dir, 'checkout', '-q', '-b', 'old');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'x.txt', '1'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'main moves');
  git(dir, 'checkout', '-q', 'old');
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools([]).bin });
  assert.equal(r.code, 0);
  assert.match(r.out, /stale: 1 commit.* behind main/);
  assert.match(r.out, /MISSING.*npm/);
  assert.match(r.out, /quality\.json: none/);
  git(dir, 'checkout', '-q', 'main');
  assert.match(run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin }).out, /default branch/);
});

test('--preflight with an invalid quality.json reports it and exits 0', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': '{ bad' });
  const r = run(dir, ['--preflight'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0);
  assert.match(r.out, /quality\.json: INVALID/);
});

test('--preflight runs no repo command', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(ALL);
  run(dir, ['--preflight'], { bin: t.bin });
  assert.ok(!t.calls().some((c) => c.startsWith('npm run')));
});

test('--preflight outside a git repo does not crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nogit-'));
  const r = run(dir, ['--preflight'], { bin: makeTools([]).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /not a git repository/);
});
