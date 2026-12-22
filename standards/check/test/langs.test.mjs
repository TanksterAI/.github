// Python, Go and Rust steps run by name from standards/<language>/commands.toml next to check.mjs; --only; the delegated
// test row; the preflight of lint:typed and knip; the wrapper for the Python mutation step; temp files; env notes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, makeTools, run, git, write, installCheck, realPython, realGo, realRust, tempDir, TS_PKG } from './helpers.mjs';
import { fixtureCovers, landed, unreachable } from './helpers.mjs';
import { parseTomlStrings } from '../check.mjs';

const PY = { 'pyproject.toml': '[project]\nname = "x"\n', 'a.py': 'x = 1\n', '.ast-grep/python/sgconfig.yml': 'ruleDirs: []\n' };
const GO = { 'go.mod': 'module x\n', 'a.go': 'package x\n', '.ast-grep/go/sgconfig.yml': 'ruleDirs: []\n' };
const RS = { 'Cargo.toml': '[package]\nname="x"\nversion="0.1.0"\n', 'src/lib.rs': '//a', '.ast-grep/rust/sgconfig.yml': 'ruleDirs: []\n' };
const installAll = () => installCheck({ python: { commands: realPython().commands.text, versions: realPython().versions.text }, go: { commands: realGo().commands.text, versions: realGo().versions.text } });
const shim = (bin, name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
// ast-grep reports its version, like the real one
const astGrep = (t, version = '0.51.4') => shim(t.bin, 'ast-grep', `echo "ast-grep $*" >> "${join(t.bin, 'calls.log')}"\ncase "$*" in *--version*) echo "ast-grep ${version}";; esac\nexit 0`);
const names = (t) => t.calls().join('\n');
const PYTOOLS = ['python', 'python3', 'lint-imports', 'vulture', 'ruff', 'mypy', 'pytest', 'uv'];

// ---- Python

test('python with commands.toml: every step runs its named command, {run} is python -m in a pip repo', () => {
  const dir = makeRepo(PY);
  const t = makeTools(PYTOOLS); astGrep(t);
  const r = run(dir, ['--full'], { bin: t.bin, script: installAll() });
  const c = names(t);
  for (const want of ['python -m ruff format --check --diff .', 'python -m ruff check .', 'python -m mypy', 'lint-imports', 'vulture', 'ast-grep scan --config .ast-grep/python/sgconfig.yml .', 'python -m pytest']) assert.ok(c.includes(want), `${want}\n${c}\n${r.all}`);
  assert.match(r.out, /PASS\s+python\s+imports/);
  assert.match(r.out, /PASS\s+python\s+deadcode/);
  assert.match(r.out, /PASS\s+python\s+ast/);
});

test('python in a uv repo: {run} and {bin} are uv run --frozen', () => {
  const dir = makeRepo({ ...PY, 'uv.lock': '' });
  const t = makeTools(PYTOOLS); astGrep(t);
  run(dir, ['--full'], { bin: t.bin, script: installAll() });
  const c = names(t);
  assert.ok(c.includes('uv run --frozen ruff check .') || c.includes('uv run --frozen python -m ruff'), c);
  assert.ok(/uv run --frozen (vulture|ast-grep|lint-imports)/.test(c), c);
});

test('python without a commands.toml next to the script: the built-in steps run, the new steps are skipped, nothing fails', () => {
  const dir = makeRepo(PY);
  const t = makeTools(PYTOOLS);
  const r = run(dir, ['--full'], { bin: t.bin });   // bare copy: no siblings
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /SKIP\s+python\s+imports\s+no standards\/python\/commands.toml/);
  assert.match(r.out, /PASS\s+python\s+lint/);
});

test('the ast-grep version must be the pinned one: a mismatch is MISSING and names both', () => {
  const dir = makeRepo(PY);
  const t = makeTools(PYTOOLS); astGrep(t, '0.40.0');
  const r = run(dir, ['--full'], { bin: t.bin, script: installAll() });
  assert.match(r.out, /MISSING\s+python\s+ast\s+ast-grep 0\.40\.0 found, the pinned version is 0\.51\.4/);
  assert.ok(!names(t).includes('ast-grep scan'), 'an unpinned ast-grep never runs');
});

test('ast-grep absent: MISSING with the install line, never installed from here', () => {
  const dir = makeRepo(PY);
  const t = makeTools(PYTOOLS);
  const r = run(dir, ['--full'], { bin: t.bin, script: installAll() });
  assert.match(r.out, /MISSING\s+python\s+ast\s+ast-grep is not installed \(pip install ast-grep-cli==0\.51\.4/);
});

test('no ast-grep config in the repository: MISSING, not a crash', () => {
  const { '.ast-grep/python/sgconfig.yml': _, ...bare } = PY;
  const dir = makeRepo(bare);
  const t = makeTools(PYTOOLS); astGrep(t);
  assert.match(run(dir, ['--full'], { bin: t.bin, script: installAll() }).out, /MISSING\s+python\s+ast\s+no ast-grep config at \.ast-grep\/python\/sgconfig\.yml/);
});

test('ratchet: exit 1 (a count rose) fails the run; any other failure (no baseline) is a loud warning that does not', () => {
  const dir = makeRepo(PY);
  const t = makeTools(PYTOOLS); astGrep(t);
  shim(t.bin, 'python', 'case "$*" in *ratchet.py*) exit 1;; esac');
  const rose = run(dir, ['--full'], { bin: t.bin, script: installAll() });
  assert.equal(rose.code, 1, rose.all);
  assert.match(rose.out, /FAIL\s+python\s+ratchet\s+ratchet: exit 1/);
  shim(t.bin, 'python', 'case "$*" in *ratchet.py*) exit 2;; esac');
  const nobase = run(dir, ['--full'], { bin: t.bin, script: installAll() });
  assert.equal(nobase.code, 0, nobase.all);
  assert.match(nobase.out, /WARN\s+python\s+ratchet.*baseline is created once with --init in a reviewed commit/);
});

test('a command that is not installed (exit 127) is MISSING, named, not a failure', () => {
  const dir = makeRepo(PY);
  const t = makeTools(PYTOOLS.filter((n) => n !== 'vulture')); astGrep(t);
  const r = run(dir, ['--full'], { bin: t.bin, script: installAll() });
  assert.match(r.out, /MISSING\s+python\s+deadcode\s+deadcode: vulture: command not found \(exit 127\)/);
  assert.equal(r.code, 0, r.all);
});

test('an installed command that itself exits 127 is a failure, whatever its message says', () => {
  const dir = makeRepo(PY);
  const t = makeTools(PYTOOLS); astGrep(t);
  shim(t.bin, 'python', 'case "$*" in "-m pytest") echo "sh: 1: pytest: not found" >&2; exit 127;; esac\nexit 0');
  const r = run(dir, ['--full'], { bin: t.bin, script: installAll() });
  assert.match(r.out, /FAIL\s+python\s+test\s+test: exit 127/);
  assert.equal(r.code, 1, r.all);
});

test('every command string of the real files: a tool it needs is named when it is absent, and not blamed when it is there', () => {
  // go's ratchet is a compound string: golangci-lint is there and exits 127, then the reverse.
  const dir = makeRepo(GO);
  const script = installAll();
  const t = makeTools(['go', 'python3', 'golangci-lint']);
  shim(t.bin, 'golangci-lint', 'case "$*" in *--version*) exit 0;; esac\nexit 127');
  assert.match(run(dir, ['--only', 'ratchet'], { bin: t.bin, script }).out, /FAIL\s+go\s+ratchet\s+ratchet: exit 127/);
  const none = makeTools(['go', 'python3']);
  assert.match(run(dir, ['--only', 'ratchet'], { bin: none.bin, script }).out, /MISSING\s+go\s+ratchet\s+ratchet: golangci-lint: command not found/);
});

// ---- Go

test('go: fmt, lint, vet, test, ast and ratchet run by name; arch only with a .go-arch-lint.yml', () => {
  const tools = ['golangci-lint', 'go', 'python3', 'go-arch-lint'];
  const dir = makeRepo(GO);
  const t = makeTools(tools); astGrep(t);
  const r = run(dir, ['--full'], { bin: t.bin, script: installAll() });
  const c = names(t);
  for (const want of ['golangci-lint fmt --diff', 'golangci-lint run ./...', 'go vet ./...', 'go test -shuffle=on ./...', 'ast-grep scan --config .ast-grep/go/sgconfig.yml .']) assert.ok(c.includes(want), `${want}\n${c}\n${r.all}`);
  assert.ok(!c.includes('go-arch-lint'), 'no layer file, no arch step');
  assert.match(r.out, /SKIP\s+go\s+arch\s+no \.go-arch-lint\.yml/);
  const dir2 = makeRepo({ ...GO, '.go-arch-lint.yml': 'version: 3\n' });
  const t2 = makeTools(tools); astGrep(t2);
  run(dir2, ['--full'], { bin: t2.bin, script: installAll() });
  assert.ok(names(t2).includes('go-arch-lint check --project-path .'), names(t2));
});

test('go without commands.toml: every step is MISSING with the reason, and nothing crashes', () => {
  const dir = makeRepo(GO);
  const t = makeTools(['golangci-lint', 'go']);
  const r = run(dir, ['--full'], { bin: t.bin });
  assert.match(r.out, /MISSING\s+go\s+lint\s+standards\/go\/commands\.toml not found next to check\.mjs/);
  assert.equal(r.code, 0, r.all);
});

test('go is detected from go.mod and takes no knip or coverage step', () => {
  const dir = makeRepo(GO);
  const r = run(dir, ['--full'], { bin: makeTools(['golangci-lint', 'go']).bin, script: installAll() });
  assert.doesNotMatch(r.out, /go\s+(knip|coverage)/);
});

// ---- Rust

test('rust: ast, unsafe-allowlist and ratchet run from commands.toml, with the pinned toolchain', () => {
  const dir = makeRepo(RS);
  const t = makeTools(['cargo', 'python3']); astGrep(t);
  const r = run(dir, [], { bin: t.bin, script: installCheck() });
  const c = names(t);
  assert.ok(c.includes('ast-grep scan --config .ast-grep/rust/sgconfig.yml .'), c + r.all);
  assert.ok(c.includes('--filter ^unsafe-code$'), c);
  assert.ok(c.includes('cargo clippy') && c.includes('-W clippy::cognitive_complexity'), c);
  assert.match(r.out, /PASS\s+rust\s+unsafe-allowlist/);
});

// ---- --only, the lint:typed row, and the delegated test row

const pkg = (extra = {}) => ({ ...TS_PKG, scripts: { ...TS_PKG.scripts, ...extra } });

test('--only lint:typed runs that script alone, and its failure is not advisory when lint is not', () => {
  const dir = makeRepo({ 'package.json': pkg({ 'lint:typed': 'eslint typed' }) });
  const t = makeTools(['npm']);
  assert.equal(run(dir, ['--only', 'lint:typed'], { bin: t.bin }).code, 0);
  assert.deepEqual(t.calls().map((c) => c.split(' ')[3]), ['lint:typed']);
  const f = makeTools(['npm'], { failOn: { npm: ['lint:typed'] } });
  assert.equal(run(dir, ['--only', 'lint:typed'], { bin: f.bin }).code, 1);
});

test('--only takes several steps, rejects an unknown one (exit 2) and shows in --help', () => {
  const dir = makeRepo({ 'package.json': pkg() });
  const t = makeTools(['npm']);
  run(dir, ['--only', 'typecheck,test'], { bin: t.bin });
  assert.deepEqual(t.calls().map((c) => c.split(' ')[3]), ['typecheck', 'test']);
  const bad = run(dir, ['--only', 'nope'], { bin: t.bin });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--only: unknown step nope/);
  assert.match(run(dir, ['--help']).out, /--only STEPS/);
});

test('the delegated test row says what happened in JSON: delegated_to, and the status of the run that executed the suite', () => {
  const dir = makeRepo({ 'package.json': pkg({ knip: 'knip', 'lint:typed': 'x' }) });
  const ok = JSON.parse(run(dir, ['--json'], { bin: makeTools(['npm']).bin }).out);
  const row = ok.steps.find((s) => s.step === 'test');
  assert.equal(row.status, 'pass');
  assert.equal(row.delegated_to, 'coverage');
  const bad = JSON.parse(run(dir, ['--json'], { bin: makeTools(['npm'], { failOn: { npm: ['test:coverage'] } }).bin }).out);
  assert.equal(bad.steps.find((s) => s.step === 'test').status, 'fail');
  assert.equal(bad.steps.find((s) => s.step === 'coverage').status, 'fail');
  assert.notEqual(row.status, 'skip');
});

test('preflight reports a missing lint:typed or knip script as MISSING', () => {
  const dir = makeRepo({ 'package.json': pkg() });
  git(dir, 'checkout', '-q', '-b', 'feature/x');
  const r = run(dir, ['--preflight', '--base', 'main'], { bin: makeTools(['npm']).bin });
  assert.match(r.out, /MISSING typescript package\.json scripts: lint:typed, knip/);
});

// ---- the Python mutation wrapper is never taken from the pull request's working tree

test('the mutmut-diff wrapper comes from the base commit, not from an edited working tree', () => {
  const dir = makeRepo({ ...PY, 'scripts/mutmut-diff.py': '# trusted\n' });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'scripts/mutmut-diff.py', '# EVIL\nimport os\n');   // the pull request replaces it
  write(dir, 'a.py', 'x = 2\n');
  git(dir, 'commit', '-qam', 'c');
  const t = makeTools(['python3', 'mutmut', 'python']);
  run(dir, ['--only', 'mutation', '--base', 'main'], { bin: t.bin });
  const call = t.calls().find((c) => /mutmut-diff\.py/.test(c));
  assert.ok(call, t.calls().join('\n'));
  assert.ok(!call.includes(`${dir}/scripts/mutmut-diff.py`) && !/ scripts\/mutmut-diff\.py/.test(call), call);
  assert.match(call, /check-wrapper-[^/]+\/mutmut-diff\.py/);
});

// ---- the review's findings

test('temp files made for a mutation run are removed when it ends', () => {
  const tmp = tempDir('check-tmp-');
  const dir = makeRepo({ 'package.json': pkg(), 'a.ts': 'a\n' });
  git(dir, 'checkout', '-q', '-b', 'topic'); write(dir, 'a.ts', 'b\n'); git(dir, 'commit', '-qam', 'c');
  run(dir, ['--mutation', '--base', 'main'], { bin: makeTools(['npm']).bin, env: { TMPDIR: tmp } });
  assert.deepEqual(readdirSync(tmp).filter((n) => n.startsWith('check-')), []);
});

test('CHECK_PASS_ENV naming a secret-looking variable prints a note naming it (never its value)', () => {
  const dir = makeRepo({ 'package.json': pkg() });
  const r = run(dir, ['--only', 'test'], { bin: makeTools(['npm']).bin, env: { CHECK_PASS_ENV: 'MY_API_KEY', MY_API_KEY: 'hunter2-value' } });
  assert.match(r.all, /CHECK_PASS_ENV names MY_API_KEY, which looks like a secret/);
  assert.doesNotMatch(r.all, /hunter2-value/);
});

test('an unreadable base with strict_missing in the head file fails the run', () => {
  const dir = makeRepo({ 'package.json': pkg(), '.github/quality.json': { version: 1, strict_missing: true } });
  const r = run(dir, ['--only', 'test', '--base', 'nonexistent'], { bin: makeTools(['npm']).bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /strict_missing: the ratchet could not be verified/);
});

test('the fixtures carry every value of the real files', (t) => {
  const unmerged = [];
  for (const [r, f] of [[realPython(), 'python'], [realGo(), 'go'], [realRust(), 'rust']]) {
    for (const k of ['commands', 'versions']) {
      const { real } = r[k];
      // A file that has been on this branch must still be here; one whose slice has not merged is compared once it has.
      if (real === null && landed(`standards/${f}/${k}.toml`)) return unreachable(t, `${f} ${k}`);
      if (real === null) { unmerged.push(`${f} ${k}`); continue; }
      assert.equal(fixtureCovers(readFileSync(join(import.meta.dirname, 'fixtures', `${f}-${k}.toml`), 'utf8'), real, parseTomlStrings), null, `${f}-${k}.toml drifted from the merged file`);
    }
  }
  if (unmerged.length) t.skip(`not in this tree yet: ${unmerged.join(', ')}`);
});
