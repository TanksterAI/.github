// The helpers make a great many directories: a run that leaves them behind fills a shared disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './helpers.mjs';

const HELPERS = JSON.stringify(join(import.meta.dirname, 'helpers.mjs'));
/** Makes one directory of each kind in a TMPDIR of its own, ends the way `ending` says, and returns what is left. */
async function leftBehind(ending, signal = null) {
  const tmp = tempDir('check-cleanup-');
  const code = `const h = await import(${HELPERS}); h.makeRepo({ a: 'a' }); h.makeTools(['npm']); h.installCheck(); console.log((await import('node:fs')).readdirSync(process.env.TMPDIR).length); ${ending}`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TMPDIR: tmp }, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  const ended = new Promise((resolve) => { child.on('close', (status, by) => resolve({ status, by })); });
  child.stdout.on('data', (d) => { out += d; if (signal) child.kill(signal); });
  const end = await ended;
  return { made: Number(out), left: readdirSync(tmp), ...end };
}

test('the fixture directories are gone when the process ends, passes, throws or is interrupted', async () => {
  const cases = [['', null], ["throw new Error('a failing test')", null], ['setInterval(() => {}, 1000)', 'SIGINT'], ['setInterval(() => {}, 1000)', 'SIGTERM']];
  for (const [ending, signal] of cases) {
    const r = await leftBehind(ending, signal);
    assert.equal(r.made, 3, 'the directories were made');
    assert.deepEqual(r.left, [], signal ?? ending);
    assert.equal(r.by, signal, 'a signal still ends the process as that signal');
  }
});
