// Scope of data-driven checks, Go mutation, timeouts, delegation order, scripts placeholder and fixture isolation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { makeRepo, makeTools, run, git, write, installCheck, realPython, realGo, tempDir, TS_PKG } from './helpers.mjs';
import { runCmd, downgradeRatchet, classifyText, buildCommentTable, parseTomlStrings } from '../check.mjs';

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
  for (const c of calls) assert.ok(/ --force-exclude -- a\.py$/.test(c), c);
});

test('lint_scope "diff" lints a changed notebook along with the changed Python files', () => {
  const dir = makeRepo({ ...PY, 'n.ipynb': '{}\n', '.github/quality.json': { version: 1, lint_scope: 'diff' } });
  git(dir, 'checkout', '-q', '-b', 'topic'); write(dir, 'a.py', 'x = 2\n'); write(dir, 'n.ipynb', '{ }\n'); git(dir, 'commit', '-qam', 'c');
  const t = makeTools(PYTOOLS);
  run(dir, ['--only', 'format,lint', '--base', 'main'], { bin: t.bin });
  const calls = t.calls().filter((c) => /ruff (check|format --check)/.test(c) && !/--version/.test(c));
  assert.equal(calls.length, 2, t.calls().join('\n'));
  for (const c of calls) assert.ok(/ -- a\.py n\.ipynb$/.test(c), c);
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

const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  // A zombie has ended; it is only waiting to be reaped.
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return true; }
};
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const gone = async (pid) => {
  for (let i = 0; i < 100 && alive(pid); i++) await pause(50);
  return !alive(pid);
};
// The shell waits on a real grandchild, as `uv run` does.
const PARENT = 'sleep 30 & echo $! > "$0"; wait';

for (const [name, script, grace] of [
  ['stops on SIGTERM', PARENT, 20000],
  ['ignores SIGTERM', `trap "" TERM; ${PARENT}`, 300],
]) {
  test(`at the time limit a grandchild that ${name} is ended too`, async () => {
    const pidFile = join(tempDir('to-'), 'pid');
    const t0 = Date.now();
    const r = runCmd(['sh', '-c', script, pidFile], tempDir('to-'), process.env, false, 'x', 500, grace);
    assert.deepEqual([r.status, r.detail], ['fail', 'timed out']);
    assert.ok(Date.now() - t0 < 10000);
    assert.ok(await gone(Number(readFileSync(pidFile, 'utf8'))), 'the grandchild is still running');
  });
}

test('an interrupt of the check reaches the step it is running', async () => {
  const pidFile = join(tempDir('int-'), 'pid');
  const code = `import { runCmd } from ${JSON.stringify(pathToFileURL(join(HERE, 'check.mjs')).href)};
    runCmd(['sh', '-c', 'sleep 30 & echo $! > "$0"; wait', ${JSON.stringify(pidFile)}], '.', process.env, false, 'x');`;
  const check = spawn(process.execPath, ['--input-type=module', '-e', code], { detached: true, stdio: 'ignore' });
  for (let i = 0; i < 200 && !(existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim()); i++) await pause(50);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  // What a terminal does on Ctrl-C: the signal goes to the whole foreground group. SIGTERM, since a background sleep ignores SIGINT.
  process.kill(-check.pid, 'SIGTERM');
  assert.ok(await gone(pid), 'the step outlived the interrupted check');
});

test('Ctrl-C (SIGINT) is passed to the step, which runs in a process group of its own', { skip: process.platform === 'win32' }, async () => {
  const dir = tempDir('sigint-');
  const pidFile = join(dir, 'pid');
  const gotFile = join(dir, 'got');
  // A node step, not a shell background job: those ignore SIGINT. It ends by itself if nothing reaches it.
  const step = `const fs = require('node:fs'); process.on('SIGINT', () => { fs.writeFileSync(${JSON.stringify(gotFile)}, 'SIGINT'); process.exit(0); });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 20000);`;
  const code = `import { runCmd } from ${JSON.stringify(pathToFileURL(join(HERE, 'check.mjs')).href)};
    runCmd([process.execPath, '-e', ${JSON.stringify(step)}], '.', process.env, false, 'x');`;
  const check = spawn(process.execPath, ['--input-type=module', '-e', code], { detached: true, stdio: 'ignore' });
  for (let i = 0; i < 200 && !(existsSync(pidFile) && readFileSync(pidFile, 'utf8')); i++) await pause(50);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  process.kill(-check.pid, 'SIGINT');
  const ended = await gone(pid);
  if (!ended) process.kill(pid, 'SIGKILL');
  assert.ok(ended, 'the step outlived the interrupted check');
  assert.equal(readFileSync(gotFile, 'utf8'), 'SIGINT');
});

test('a ratchet tool that itself fails is a failure, even with the exit code that means "nothing compared"', () => {
  for (const [name, real] of [['ruff', realPython()], ['golangci-lint', realGo()]]) {
    const command = parseTomlStrings(real.commands.text).commands.ratchet.replaceAll('{run} ', '').replaceAll('{script}', 'python3');
    const exit = (tool, python) => {
      const { bin } = makeTools([]);
      for (const [n, body] of [[name, `exit ${tool}`], ['python3', `case "$*" in *ratchet.py*) exit ${python};; esac`]]) chmodSync(write(bin, n, `#!/bin/sh\n${body}\n`), 0o755);
      return spawnSync('sh', ['-c', command], { cwd: bin, env: { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: bin } }).status;
    };
    assert.equal(exit(2, 0), 1, `${name}: its own exit 2 is a failure`);
    assert.equal(exit(3, 0), 3, `${name}: another code is kept`);
    assert.equal(exit(127, 0), 127, `${name}: "not found" is kept, so it can be told apart`);
    assert.equal(exit(0, 2), 2, `${name}: the ratchet's own exit 2 still reaches the check`);
    assert.equal(exit(0, 1), 1, `${name}: a count rise`);
    assert.equal(exit(0, 0), 0, name);
  }
});

test('a command that is not installed is still reported missing', () => {
  const r = runCmd(['no-such-tool-here'], tempDir('to-'), process.env, false);
  assert.deepEqual([r.status, r.detail], ['missing', 'no-such-tool-here not found']);
});

test('only exit 2 of a ratchet is downgraded: another code, a timeout or a signal stays a failure', () => {
  const row = (detail) => ({ status: 'fail', detail });
  for (const detail of ['ratchet: timed out', 'ratchet: exit SIGKILL', 'ratchet: exit 1', 'ratchet: exit 126', 'ratchet: exit 137'])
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
