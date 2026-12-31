import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { makeRepo, makeTools, run, git, write, installCheck, TS_PKG } from './helpers.mjs';

const ALL = ['npm', 'ruff', 'mypy', 'pytest', 'mutmut', 'cargo', 'python3', 'python'];
// The script npm ran, or "exec <command>" where a narrowed run calls Biome itself.
const names = (t) => t.calls().filter((c) => c.startsWith('npm')).map((c) => (c.startsWith('npm exec') ? `exec ${c.split(' ')[6]}` : c.split(' ')[3]));

test('--fast: only format and lint, scoped to staged files', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, 'src/a.ts': 'a', 'src/b.ts': 'b' });
  write(dir, 'src/a.ts', 'a2'); write(dir, 'src/b.ts', 'b2');
  git(dir, 'add', 'src/a.ts');
  const t = makeTools(ALL);
  const r = run(dir, ['--fast'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(names(t), ['exec format', 'exec lint']);
  const lint = t.calls().find((c) => c.includes('biome lint'));
  assert.match(lint, / --no-errors-on-unmatched src\/a\.ts$/);
  assert.doesNotMatch(lint, /b\.ts/);
});

test('--fast: nothing staged for a language is skipped, not run on everything', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(ALL);
  const r = run(dir, ['--fast'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(names(t), []);
  assert.match(r.out, /SKIP.*no staged/);
});

test('--fast: a staged python file runs ruff on that file only', () => {
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname="x"\n', 'm.py': 'x=1' });
  write(dir, 'm.py', 'x = 2'); git(dir, 'add', 'm.py');
  const t = makeTools(ALL);
  const r = run(dir, ['--fast'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  const c = t.calls().join('\n');
  assert.match(c, /ruff check --force-exclude -- m\.py/);
  assert.match(c, /ruff format --check --force-exclude -- m\.py/);
  assert.doesNotMatch(c, /pytest|mypy/);
});

test('--full: adds typecheck and tests, no coverage, no mutation', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(ALL);
  assert.equal(run(dir, ['--full'], { bin: t.bin }).code, 0);
  assert.deepEqual(names(t), ['format:check', 'lint', 'typecheck', 'test']);
});

test('--mutation is opt-in, diff-scoped, and advisory unless enforced', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, 'src/a.ts': 'a' });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'src/a.ts', 'changed'); git(dir, 'commit', '-qam', 'change');
  const t = makeTools(ALL, { failOn: { npm: ['test:mutation:diff'] } });
  const plain = run(dir, [], { bin: t.bin, env: { GITHUB_BASE_REF: 'main' } });
  assert.ok(!names(t).includes('test:mutation:diff'), 'not run without --mutation');
  assert.equal(plain.code, 0);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin });
  assert.ok(names(t).includes('test:mutation:diff'));
  assert.equal(r.code, 0, 'advisory by default: a survivor does not fail');
  assert.match(r.out, /WARN.*mutation/);
  write(dir, '.github/quality.json', { version: 1, advisory: [] });
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'enforce');
  assert.equal(run(dir, ['--mutation', '--base', 'main'], { bin: t.bin }).code, 1);
});

test('--mutation without a resolvable base says so instead of mutating everything', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(ALL);
  const r = run(dir, ['--mutation', '--base', 'nope'], { bin: t.bin });
  assert.ok(!names(t).includes('test:mutation:diff'));
  assert.match(r.out, /MISSING.*mutation.*base/);
});

test('--mutation on rust passes cargo-mutants a diff file via --in-diff', () => {
  const dir = makeRepo({ 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n', 'src/lib.rs': '//a' });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'src/lib.rs', '//b'); git(dir, 'commit', '-qam', 'c');
  const t = makeTools(ALL);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin, script: installCheck() });
  assert.equal(r.code, 0, r.all);
  assert.match(t.calls().join('\n'), /cargo mutants --workspace --all-features --in-diff \S+mutants\.diff --no-shuffle -j 2/);
});

test('usage errors exit 2', () => {
  const dir = makeRepo({});
  assert.equal(run(dir, ['--nonsense']).code, 2);
  assert.equal(run(dir, ['--fast', '--full']).code, 2);
});

test('--advisory reports a failure but exits 0', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  const t = makeTools(ALL, { failOn: { npm: ['run --silent test'] } });
  const r = run(dir, ['--advisory'], { bin: t.bin });
  assert.equal(r.code, 0);
  assert.match(r.out, /FAIL/);
  assert.match(r.out, /advisory/i);
});

test('a skipped step in quality.json is not run and is shown as SKIP', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': { version: 1, skip: ['typecheck'] } });
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin });
  assert.ok(!names(t).includes('typecheck'));
  assert.match(r.out, /SKIP.*typecheck/);
});

test('coverage floor reaches pytest as --cov-fail-under and TS scripts as QUALITY_COVERAGE_LINES', () => {
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname="x"\n', '.github/quality.json': { version: 1, floors: { coverage_lines: 83 } } });
  const t = makeTools(ALL);
  run(dir, [], { bin: t.bin });
  assert.match(t.calls().join('\n'), /pytest .*--cov-fail-under=83/);
});

test('lint_scope "diff" lints only files changed against the base', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, 'src/a.ts': 'a', 'src/b.ts': 'b', '.github/quality.json': { version: 1, lint_scope: 'diff' } });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'src/a.ts', 'a2'); git(dir, 'commit', '-qam', 'a');
  const t = makeTools(ALL);
  const r = run(dir, ['--base', 'main'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  const lint = t.calls().find((c) => c.includes('biome lint'));
  assert.match(lint, / --no-errors-on-unmatched src\/a\.ts$/);
});

// ---- file names are never read as options

test('a staged file whose name looks like an option reaches ruff after -- and with a ./ prefix', () => {
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname="x"\n' });
  write(dir, '--select=ALL.py', 'x = 1'); git(dir, 'add', '--', '--select=ALL.py');
  const t = makeTools(ALL);
  const r = run(dir, ['--fast'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  const c = t.calls().join('\n');
  assert.match(c, /ruff check --force-exclude -- \.\/--select=ALL\.py/);
  assert.doesNotMatch(c, /ruff check --select/);
});

test('the same for the npm scripts: after -- and ./-prefixed', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  write(dir, '--fix.ts', 'x'); git(dir, 'add', '--', '--fix.ts');
  const t = makeTools(ALL);
  run(dir, ['--fast'], { bin: t.bin });
  assert.match(t.calls().find((c) => c.includes('biome lint')), / --no-errors-on-unmatched \.\/--fix\.ts$/);
});

// ---- floors nothing enforces are said, not passed over

const floorQ = (floors) => ({ version: 1, floors });

test('a TypeScript coverage floor is reported as set but not enforced, and the script gets the variable', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': floorQ({ coverage_lines: 83 }) });
  const t = makeTools(ALL);
  const r = run(dir, [], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /WARN\s+typescript\s+floor\s+floor set but not enforced for typescript: coverage_lines=83/);
});

test('the coverage script really receives QUALITY_COVERAGE_LINES', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': floorQ({ coverage_lines: 83 }) });
  const t = makeTools([]);
  const out = join(t.bin, 'seen.out');
  writeFileSync(join(t.bin, 'npm'), `#!/bin/sh\ncase "$*" in *test:coverage*) echo "$QUALITY_COVERAGE_LINES" >> "${out}";; esac\nexit 0\n`);
  chmodSync(join(t.bin, 'npm'), 0o755);
  run(dir, [], { bin: t.bin });
  assert.equal(readFileSync(out, 'utf8').trim(), '83');
});

test('a Python coverage floor is enforced by pytest, so it is not reported as unenforced', () => {
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname="x"\n', '.github/quality.json': floorQ({ coverage_lines: 83 }) });
  const r = run(dir, [], { bin: makeTools(ALL).bin });
  assert.doesNotMatch(r.out, /floor set but not enforced for python: coverage_lines/);
});

test('a Rust coverage floor has no tool at all: reported', () => {
  const dir = makeRepo({ 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n', '.github/quality.json': floorQ({ coverage_lines: 70 }) });
  const r = run(dir, [], { bin: makeTools(ALL).bin, script: installCheck() });
  assert.match(r.out, /floor set but not enforced for rust: coverage_lines=70/);
});

test('mutation_score_min is enforced for no language: reported for each one that runs mutation', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, 'pyproject.toml': '[project]\nname="x"\n', 'src/a.ts': 'a', '.github/quality.json': floorQ({ mutation_score_min: 60 }) });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'src/a.ts', 'b'); git(dir, 'commit', '-qam', 'c');
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: makeTools(ALL).bin });
  assert.match(r.out, /floor set but not enforced for typescript: mutation_score_min=60/);
  assert.match(r.out, /floor set but not enforced for python: mutation_score_min=60/);
});

test('no floor set, nothing reported', () => {
  const dir = makeRepo({ 'package.json': TS_PKG });
  assert.doesNotMatch(run(dir, [], { bin: makeTools(ALL).bin }).out, /not enforced/);
});

test('a floor of a step that is not run (full mode has no coverage) is not claimed either way', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': floorQ({ coverage_lines: 83 }) });
  assert.doesNotMatch(run(dir, ['--full'], { bin: makeTools(ALL).bin }).out, /not enforced/);
});

// ---- python mutation

function pyMutationRepo(files = {}) {
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname="x"\n', 'src/a.py': 'a = 1', ...files });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'src/a.py', 'a = 2'); git(dir, 'commit', '-qam', 'c');
  return dir;
}

test('python mutation goes through the mutmut-diff.py wrapper (the base commit\'s copy), scoped to the base, when it exists', () => {
  const dir = pyMutationRepo({ 'scripts/mutmut-diff.py': '# wrapper' });
  const t = makeTools(ALL);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.match(t.calls().join('\n'), /python3 \S*check-wrapper-\S*mutmut-diff\.py --base main --worktree --run/);
  assert.doesNotMatch(r.out, /unscoped/);
});

test('the wrapper exiting 3 (nothing to mutate) is a skip, not a failure', () => {
  const dir = pyMutationRepo({ 'scripts/mutmut-diff.py': '# wrapper' });
  const t = makeTools(ALL, { failOn: { python3: ['mutmut-diff.py'] } });
  writeFileSync(join(t.bin, 'python3'), `#!/bin/sh\ncase "$*" in *mutmut-diff.py*) exit 3;; esac\nexit 0\n`);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin });
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /SKIP.*python.*mutation/);
});

test('without the wrapper, python mutation runs mutmut unscoped and says so', () => {
  const dir = pyMutationRepo();
  const t = makeTools(ALL);
  const r = run(dir, ['--mutation', '--base', 'main'], { bin: t.bin });
  assert.match(t.calls().join('\n'), /mutmut run/);
  assert.match(r.out, /mutation\s+.*unscoped/);
});
