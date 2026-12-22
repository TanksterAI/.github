// What a step leaves behind, what the session hook says when it cannot tell, and what the documents promise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, makeTools, run, write, tempDir } from './helpers.mjs';
import { runCmd, parseTomlStrings } from '../check.mjs';

const CHECK_DIR = join(import.meta.dirname, '..');
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return true; }
};
const shim = (bin, name, body) => { const p = write(bin, name, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); };

for (const [name, script] of [
  ['stops on SIGTERM', 'sleep 30 & echo $! > "$0"'],
  ['ignores SIGTERM', 'trap "" TERM; sleep 30 & echo $! > "$0"'],
]) {
  test(`a step that ends leaving a worker that ${name} does not return until the worker is gone`, () => {
    const pidFile = join(tempDir('left-'), 'pid');
    // The time limit passes while the worker is being ended: the step itself finished, so it has not timed out.
    const r = runCmd(['sh', '-c', script, pidFile], tempDir('left-'), process.env, false, 'x', 1500, 2000);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const left = alive(pid);
    if (left) process.kill(pid, 'SIGKILL');
    assert.equal(left, false, 'the worker is still running');
    assert.equal(r.status, 'pass', r.detail);
  });
}

test('a step that failed and left a worker is still reported by its own exit code', () => {
  const r = runCmd(['sh', '-c', 'sleep 30 & exit 3'], tempDir('left-'), process.env, false, 'x', 5000, 300);
  assert.deepEqual([r.status, r.detail], ['fail', 'exit 3']);
});

const command = (lang) => parseTomlStrings(readFileSync(join(CHECK_DIR, '..', lang, 'commands.toml'), 'utf8')).commands.ratchet;
for (const [lang, tool] of [['go', 'golangci-lint'], ['python', 'ruff']]) {
  test(`the ${lang} ratchet command removes its report file when the time limit ends it`, () => {
    const t = makeTools([]);
    shim(t.bin, tool, 'exec sleep 30');
    const tmp = tempDir('report-');
    const env = { PATH: `${t.bin}:/usr/bin:/bin`, TMPDIR: tmp };
    const r = runCmd(['sh', '-c', command(lang).replaceAll('{run} ', '')], tempDir('report-'), env, false, 'x', 500, 5000);
    assert.equal(r.detail, 'timed out');
    assert.deepEqual(readdirSync(tmp), []);
  });
}

test('preflight does not call a tool missing when its probe gave no answer', () => {
  const dir = makeRepo({ 'pyproject.toml': '[project]\nname = "x"\n', 'uv.lock': '' });
  const t = makeTools(['uv']);
  shim(t.bin, 'uv', 'case "$*" in *ruff*) exec sleep 30;; esac\nexit 0');
  const r = run(dir, ['--preflight'], { bin: t.bin });
  assert.match(r.out, /UNKNOWN python ruff: no answer within 4 s/, r.all);
  assert.doesNotMatch(r.out, /MISSING python ruff/);
});

test('preflight asks go for its version the way go answers', () => {
  const dir = makeRepo({ 'go.mod': 'module x\n' });
  const t = makeTools([]);
  shim(t.bin, 'go', '[ "$1" = version ] && exit 0\nexit 2');
  assert.doesNotMatch(run(dir, ['--preflight'], { bin: t.bin }).out, /MISSING go go:/);
});

const doc = (f) => readFileSync(join(CHECK_DIR, f), 'utf8').replace(/\s+/g, ' ');

test('the README says a signal reaches the running step only through the check\'s process group', () => {
  assert.match(doc('README.md'), /process group, not (only )?to its process id/);
});

test('the hook document does not promise that the probes stay off the network', () => {
  const text = doc('agent-hook.md');
  assert.doesNotMatch(text, /touches the network/);
  assert.match(text, /`uv run --frozen`[^.]*download/);
});
