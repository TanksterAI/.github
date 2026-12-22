import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bin, copy, makeAdoptedNodeProject, run, std } from './helpers.mjs';

const vitest = (dir, ...args) => run(bin('vitest'), args, { cwd: dir });

function withFastCheck(subject) {
  return makeAdoptedNodeProject({
    'src/fast-check.example-subject.ts': subject ?? copy('fast-check.example-subject.ts'),
    'src/fast-check.example.test.ts': copy('fast-check.example.test.ts'),
  });
}

test('the Vitest example config runs the suite and enforces coverage', () => {
  const dir = makeAdoptedNodeProject();
  const plain = vitest(dir, 'run');
  assert.equal(plain.status, 0, plain.out);
  const covered = vitest(dir, 'run', '--coverage');
  assert.equal(covered.status, 0, covered.out);
  assert.match(covered.out, /Coverage report|% Stmts|Statements/i);
});

test('a coverage drop below the thresholds fails the run', () => {
  const dir = makeAdoptedNodeProject({
    'src/untested.ts':
      'export function untested(value: number): number {\n  return value * 2;\n}\n',
    'src/index.ts':
      'export { clamp } from "./clamp.ts";\nexport { untested } from "./untested.ts";\n',
  });
  const result = vitest(dir, 'run', '--coverage');
  assert.notEqual(result.status, 0, 'threshold must trip');
  assert.match(result.out, /threshold/i);
});

test('the fast-check example passes against its subject', () => {
  const dir = withFastCheck();
  const result = vitest(dir, 'run', 'src/fast-check.example.test.ts');
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /passed/);
});

test('the property in the example fails against a broken subject', () => {
  const original = readFileSync(join(std, 'fast-check.example-subject.ts'), 'utf8');
  assert.ok(original.includes('Math.max'), 'subject still has the code the mutation targets');
  const broken = original.replace('Math.max', 'Math.min');
  const dir = withFastCheck(broken);
  const result = vitest(dir, 'run', 'src/fast-check.example.test.ts');
  assert.notEqual(result.status, 0, 'a broken subject must fail the properties');
  assert.match(result.out, /Property failed|counterexample/i);
});

test('the example prints how to reproduce a failure (seed and path)', () => {
  const original = readFileSync(join(std, 'fast-check.example-subject.ts'), 'utf8');
  const dir = withFastCheck(original.replace('Math.max', 'Math.min'));
  const result = vitest(dir, 'run', 'src/fast-check.example.test.ts');
  assert.match(result.out, /seed/i);
});
