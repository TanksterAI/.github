import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo, makeTools, run, git, write, installCheck, TS_PKG } from './helpers.mjs';

const check = await import(join(dirname(fileURLToPath(import.meta.url)), '..', 'check.mjs'));
const ALL = ['npm', 'python3', 'python', 'cargo'];

test('--preflight on a fresh branch: branch, base, tools, quality.json, limits', () => {
  const full = { ...TS_PKG, scripts: { ...TS_PKG.scripts, 'lint:typed': 'eslint typed', knip: 'knip' } };
  const dir = makeRepo({ 'package.json': full, '.github/quality.json': { version: 1, floors: { coverage_lines: 75 } } });
  git(dir, 'checkout', '-q', '-b', 'feature/x');
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /branch: feature\/x/);
  assert.match(r.out, /fresh/);
  assert.match(r.out, /tools ok: typescript: npm/);
  assert.match(r.out, /floors: coverage_lines=75/);
  assert.match(r.out, new RegExp(`size limit: ${check.DEFAULT_SOURCE_LIMIT} source lines, ${check.DEFAULT_TOTAL_LIMIT} total`));
  assert.doesNotMatch(r.out, /MISSING/);
});

test('--preflight flags a stale branch, the default branch, missing tools and no quality.json, and still exits 0', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  git(dir, 'checkout', '-q', '-b', 'old');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'x.txt', '1'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'main moves');
  git(dir, 'checkout', '-q', 'old');
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools([]).bin });
  assert.equal(r.code, 0);
  assert.match(r.out, /WARN stale: 1 commit.* behind main/);
  assert.match(r.out, /MISSING typescript npm/);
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

test('--preflight lists optional mutation tools as optional, never as MISSING', () => {
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname="x"\n' });
  git(dir, 'checkout', '-q', '-b', 'feature/y');
  const t = makeTools(['ruff', 'mypy', 'pytest']);
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(r.out, /MISSING.*mutmut|MISSING.*mutants/);
  assert.match(r.out, /optional.*mutmut/);
});

test('--preflight output is short: a healthy repo prints no more than a handful of lines', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, 'pyproject.toml': '[project]\nname="x"\n' });
  git(dir, 'checkout', '-q', '-b', 'feature/z');
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.ok(r.out.trim().split('\n').length <= 6, r.out);
});

test('--preflight never throws and always exits 0, whatever is wrong with the files', () => {
  for (const setup of [
    (d) => { write(d, '.github/quality.json/x', 'a'); },             // quality.json is a directory
    (d) => { write(d, 'package.json/x', 'a'); },                     // package.json is a directory
    (d) => { write(d, 'standards/pr-policy/limits.json/x', 'a'); },  // limits.json is a directory
  ]) {
    const dir = makeRepo({});
    setup(dir);
    const r = run(dir, ['--preflight'], { bin: makeTools(ALL).bin });
    assert.equal(r.code, 0, r.all);
    assert.ok(r.out.trim().length > 0);
  }
});

test('preflight() itself returns a line instead of throwing when its work throws', () => {
  const out = check.preflight({ not: 'a path' });
  assert.equal(typeof out, 'string');
  assert.match(out, /preflight: skipped|not a git repository|languages|size limit/);
});

test('a hung tool cannot hold --preflight for long: probes have a short timeout', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools([]);
  writeFileSync(join(t.bin, 'npm'), '#!/bin/sh\nsleep 30\n');
  chmodSync(join(t.bin, 'npm'), 0o755);
  const t0 = Date.now();
  const r = run(dir, ['--preflight'], { bin: t.bin });
  assert.equal(r.code, 0);
  assert.ok(Date.now() - t0 < 12000, 'preflight must not wait out a hung probe');
});

// ---- jj colocated repositories: a detached HEAD is the normal state there

function colocated() {
  const dir = makeRepo({ 'package.json': TS_PKG });
  git(dir, 'checkout', '-q', '-b', 'feature/jj');
  write(dir, 'a.txt', '1'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'work');
  git(dir, 'checkout', '-q', '--detach');
  mkdirSync(join(dir, '.jj'));   // no jj binary needed: the directory is the signal
  return dir;
}

test('--preflight in a jj colocated repo does not warn about a detached HEAD', () => {
  const dir = colocated();
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(r.out, /WARN default branch/);
  assert.doesNotMatch(r.out, /WARN/);
  assert.match(r.out, /branch: .*jj/);
});

test('--preflight in a jj colocated repo still reports staleness against the base', () => {
  const dir = colocated();
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'x.txt', '1'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'main moves');
  git(dir, 'checkout', '-q', 'feature/jj'); git(dir, 'checkout', '-q', '--detach');
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.match(r.out, /WARN stale: 1 commit.* behind main/);
  assert.doesNotMatch(r.out, /WARN default branch/);
});

test('--preflight in a jj colocated repo with HEAD detached at main warns about the default branch', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  git(dir, 'checkout', '-q', '--detach');
  mkdirSync(join(dir, '.jj'));
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.match(r.out, /WARN default branch: work on a feature branch, not main/);
});

test('--preflight on a plain detached HEAD (no .jj) still warns', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  git(dir, 'checkout', '-q', '--detach');
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.match(r.out, /WARN default branch: .*detached HEAD/);
});

test('--preflight in a jj repo sitting on the default branch still warns about the default branch', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  mkdirSync(join(dir, '.jj'));
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.match(r.out, /WARN default branch/);
});

test('--preflight for rust names a missing commands.toml next to check.mjs', () => {
  const dir = makeRepo({ 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n' });
  git(dir, 'checkout', '-q', '-b', 'feature/r');
  const bad = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin, script: installCheck({ commands: null }) });
  assert.match(bad.out, /MISSING rust standards\/rust\/commands\.toml/);
  const good = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(ALL).bin, script: installCheck() });
  assert.doesNotMatch(good.out, /commands\.toml/);
});
