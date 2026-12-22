// Scope of data-driven checks, Go mutation, timeouts, delegation order, scripts placeholder and fixture isolation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo, makeTools, run, git, write, installCheck, realPython, realGo, tempDir, TS_PKG } from './helpers.mjs';
import { runCmd, downgradeRatchet, classifyText, buildCommentTable } from '../check.mjs';

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = { 'pyproject.toml': '[project]\nname = "x"\n', 'a.py': 'x = 1\n', 'b.py': 'y = 1\n', '.ast-grep/python/sgconfig.yml': 'ruleDirs: []\n' };
const PYTOOLS = ['python', 'python3', 'ruff', 'mypy', 'pytest', 'uv', 'mutmut'];

test('lint_scope "diff" keeps data-driven Python format and lint on the changed files', () => {
  const dir = makeRepo({ ...PY, '.github/quality.json': { version: 1, lint_scope: 'diff' } });
  git(dir, 'checkout', '-q', '-b', 'topic'); write(dir, 'a.py', 'x = 2\n'); git(dir, 'commit', '-qam', 'c');
  const t = makeTools(PYTOOLS);
  run(dir, ['--only', 'format,lint', '--base', 'main'], { bin: t.bin, script: installCheck({ python: { commands: realPython().commands.text, versions: realPython().versions.text } }) });
  const calls = t.calls().filter((c) => /ruff (check|format --check)/.test(c) && !/--version/.test(c));
  assert.equal(calls.length, 2, t.calls().join('\n'));
  for (const c of calls) assert.ok(/-- a\.py$/.test(c), c);
});

test('Go: an explicit mutation request runs mutation-diff', () => {
  const dir = makeRepo({ 'go.mod': 'module x\n', 'a.go': 'package x\n' });
  git(dir, 'checkout', '-q', '-b', 'topic'); write(dir, 'a.go', 'package x\n// c\n'); git(dir, 'commit', '-qam', 'c');
  const t = makeTools(['gremlins', 'go']);
  const r = run(dir, ['--only', 'mutation', '--base', 'main'], { bin: t.bin, script: installCheck({ go: { commands: realGo().commands.text, versions: realGo().versions.text } }) });
  assert.ok(t.calls().some((c) => /^gremlins unleash --diff main/.test(c)), r.all);
  assert.match(r.out, /PASS\s+go\s+mutation/);
});

for (const [kind, files, want] of [['uv', { 'uv.lock': '' }, /^uv run --frozen python scripts\/x\.py$/], ['pip', {}, /^python scripts\/x\.py$/]]) {
  test(`{script} in a commands file is replaced in a ${kind} repo`, () => {
    const dir = makeRepo({ ...PY, ...files });
    const t = makeTools(PYTOOLS);
    const commands = '[commands]\ndeadcode = "{script} scripts/x.py"\n';
    const r = run(dir, ['--only', 'deadcode'], { bin: t.bin, script: installCheck({ python: { commands } }) });
    assert.ok(t.calls().some((c) => want.test(c)), `${t.calls().join('\n')}\n${r.all}`);
    assert.doesNotMatch(r.all, /\{script\}/);
  });
}

test('a step that ignores SIGTERM is still ended at the time limit', () => {
  const t0 = Date.now();
  const r = runCmd(['sh', '-c', 'trap "" TERM; exec sleep 20'], tempDir('to-'), process.env, false, 'x', 300);
  assert.equal(r.status, 'fail');
  assert.equal(r.detail, 'timed out');
  assert.ok(Date.now() - t0 < 10000);
});

test('only a real non-1 exit of a ratchet is downgraded: a timeout or a signal stays a failure', () => {
  const row = (detail) => ({ status: 'fail', detail });
  for (const detail of ['ratchet: timed out', 'ratchet: exit SIGKILL', 'ratchet: exit 1'])
    assert.equal(downgradeRatchet(row(detail), false).status, 'fail', detail);
  assert.equal(downgradeRatchet(row('ratchet: exit 2'), false).status, 'warn');
  assert.equal(downgradeRatchet(row('ratchet: exit 2'), true).status, 'missing');
});

test('--only coverage,test delegates like --only test,coverage, and a softened coverage failure is kept', () => {
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': { version: 1, advisory: ['coverage'] } });
  for (const only of ['coverage,test', 'test,coverage', 'coverage,coverage,test', 'test,coverage,test']) {
    const t = makeTools(['npm'], { failOn: { npm: ['test:coverage'] } });
    const r = run(dir, ['--only', only], { bin: t.bin });
    assert.equal(r.code, 1, `${only}\n${r.all}`);
    assert.match(r.out, /FAIL\s+typescript\s+coverage/);
    assert.equal(r.out.match(/typescript\s+coverage/g).length, 1, `${only}\n${r.all}`);
  }
});

test('deeply nested block comments are classified without rescanning the line', () => {
  const spec = buildCommentTable(JSON.parse(readFileSync(join(HERE, 'test/fixtures/limits.json'), 'utf8'))).get('.rs');
  const t0 = Date.now();
  classifyText('/* '.repeat(40000) + ' */'.repeat(40000), spec);
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
});

test('the hard-stop variant of the agent hook turns a failed check into exit 2', () => {
  assert.match(readFileSync(join(HERE, 'agent-hook.md'), 'utf8'), /--fast >&2 \|\| exit 2/);
});

test('fixture repositories do not sign commits, whatever the global configuration says', () => {
  const cfg = write(tempDir('gitcfg-'), 'config', '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n');
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = cfg;
  try { makeRepo({ 'a.txt': 'a' }); } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before;
  }
});
