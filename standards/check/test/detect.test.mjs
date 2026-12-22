import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, makeTools, run, installCheck, TS_PKG } from './helpers.mjs';

const ALL = ['npm', 'ruff', 'mypy', 'pytest', 'mutmut', 'cargo', 'python3', 'python'];

test('typescript repo: runs the npm scripts in order, the suite once (coverage runs it), and passes', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  const npm = t.calls().filter((c) => c.startsWith('npm'));
  assert.deepEqual(npm.map((c) => c.split(' ').slice(0, 3).join(' ')), [
    'npm run --silent', 'npm run --silent', 'npm run --silent', 'npm run --silent',
  ]);
  assert.deepEqual(npm.map((c) => c.split(' ')[3]), ['format:check', 'lint', 'typecheck', 'test:coverage']);
  assert.match(r.out, /PASS\s+typescript\s+test\s+run by the coverage step.*passed/);
  assert.match(r.out, /PASS/);
});

test('typescript repo: a failing lint script fails the run with exit 1', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(ALL, { failOn: { npm: ['run --silent lint'] } });
  const r = run(dir, [], { bin: t.bin });
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL.*lint/);
  assert.match(r.out, /result: FAIL/);
});

test('typescript repo: an undefined script is MISSING, named, and not a crash', () => {
  const dir = makeRepo({ 'package.json': { name: 'x', scripts: { test: 'node --test' } } });
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /MISSING.*lint.*no "lint" script in package.json/);
  assert.match(r.out, /MISSING.*typecheck/);
});

test('typescript repo: npm not installed is MISSING with an install hint, not a crash', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = run(dir, [], { bin: makeTools([]).bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /MISSING.*npm/);
  assert.doesNotMatch(r.all, /TypeError|at .*check\.mjs/);
});

test('python repo (pyproject.toml): ruff, ruff format, mypy, pytest', () => {
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname="x"\n' });
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  const c = t.calls().join('\n');
  assert.match(c, /ruff format --check --force-exclude -- \./);
  assert.match(c, /ruff check --force-exclude -- \./);
  assert.match(c, /mypy \./);
  assert.match(c, /pytest/);
});

test('python repo: ruff and mypy absent is MISSING for each, tests still run', () => {
  const dir = makeRepo({ 'requirements.txt': 'pytest\n' });
  // python3/python exist but have no ruff or mypy module: their probes fail.
  const t = makeTools(['pytest', 'python3', 'python'], { broken: ['python3', 'python'] });
  const r = run(dir, [], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /MISSING.*ruff.*pip install ruff/);
  assert.match(r.out, /MISSING.*mypy/);
  assert.match(r.out, /PASS.*python.*coverage/);   // the suite runs once, through coverage
  assert.doesNotMatch(r.all, /TypeError/);
});

test('rust repo: the commands come from standards/rust/commands.toml, run through sh with its expansions', () => {
  const dir = makeRepo({ 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n' });
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 0, r.all);
  const c = t.calls().join('\n');
  assert.match(c, /^cargo fmt --all -- --check$/m);
  assert.match(c, /^cargo clippy --workspace --all-features --all-targets -- -D warnings$/m);   // ${CARGO_SCOPE---workspace --all-features} defaulted
  assert.match(c, /^cargo nextest run --workspace --all-features --profile ci$/m);
  assert.match(c, /^cargo test --workspace --all-features --doc$/m);
  assert.match(c, /^cargo deny check licenses bans sources$/m);
  assert.ok(c.indexOf('nextest run') < c.indexOf('--doc'), 'test, then test-doc');
});

test('rust repo: cargo-nextest not installed is MISSING with the install hint', () => {
  const dir = makeRepo({ 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n' });
  const t = makeTools([]);
  writeFileSync(join(t.bin, 'cargo'), '#!/bin/sh\ncase "$1" in nextest) exit 101;; esac\nexit 0\n');
  chmodSync(join(t.bin, 'cargo'), 0o755);
  const r = run(dir, [], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /MISSING.*test.*cargo nextest/);
  assert.match(r.out, /cargo install cargo-nextest/);
});

test('polyglot repo runs every language it finds', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n' });
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /typescript/);
  assert.match(r.out, /rust/);
});

test('no manifest: says so, exit 0; with strict_missing it fails', () => {
  const dir = makeRepo({ 'README.md': 'hi' });
  const r = run(dir, [], { bin: makeTools([]).bin });
  assert.equal(r.code, 0);
  assert.match(r.out, /no supported language found/);
  const dir2 = makeRepo({ 'README.md': 'hi', '.github/quality.json': { version: 1, strict_missing: true } });
  assert.equal(run(dir2, [], { bin: makeTools([]).bin }).code, 1);
});

test('strict_missing turns MISSING into a failure', () => {
  const dir = makeRepo({ 'package.json': { name: 'x', scripts: { test: 'x' } }, '.github/quality.json': { version: 1, strict_missing: true } });
  const r = run(dir, [], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 1, r.all);
});

test('--json prints one parseable document and nothing else on stdout', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const r = run(dir, ['--json'], { bin: makeTools(ALL).bin });
  const j = JSON.parse(r.out);
  assert.equal(j.result, 'pass');
  assert.ok(j.steps.some((s) => s.language === 'typescript' && s.step === 'lint' && s.status === 'pass'));
});
