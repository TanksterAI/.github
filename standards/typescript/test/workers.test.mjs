import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeAdoptedWorkerProject, run, std } from './helpers.mjs';

const script = (dir, name) =>
  run('npm', ['run', '--silent', name], { cwd: dir, timeout: 5 * 60_000 });

test('a Worker repository passes lint, format, typecheck and test through the plugin', () => {
  const dir = makeAdoptedWorkerProject();
  for (const name of ['lint', 'format:check', 'typecheck', 'test']) {
    const result = script(dir, name);
    assert.equal(result.status, 0, `${name}\n${result.out}`);
  }
});

test('typed lint generates the runtime types first, so it never judges code without them', () => {
  const dir = makeAdoptedWorkerProject();
  const types = join(dir, 'worker-configuration.d.ts');
  assert.ok(!existsSync(types), 'a fresh clone has none');
  const result = script(dir, 'lint:typed');
  assert.equal(result.status, 0, result.out);
  assert.ok(existsSync(types));
});

test('test:coverage runs under workerd and enforces the thresholds', () => {
  const dir = makeAdoptedWorkerProject();
  const passing = script(dir, 'test:coverage');
  assert.equal(passing.status, 0, passing.out);
  assert.match(passing.out, /Statements|Coverage/i);

  const untested = makeAdoptedWorkerProject({
    'src/untested.ts': 'export const double = (n: number): number => n * 2;\n',
  });
  const failing = script(untested, 'test:coverage');
  assert.notEqual(failing.status, 0, 'an untested file must trip the threshold');
});

test('the deprecated pool package is not in the Workers profile', () => {
  const text = readFileSync(join(std, 'package-scripts.md'), 'utf8');
  assert.doesNotMatch(text, /vitest-pool-workers/);
});
