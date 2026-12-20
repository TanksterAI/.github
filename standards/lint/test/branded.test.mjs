import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bin, eslint, exec, fixtures, lint, makeLintProject } from './helpers.mjs';

const withExample = () =>
  makeLintProject({
    'src/branded.ts': '',
  });

const install = (dir, file) => {
  cpSync(join(lint, 'branded.example.ts'), join(dir, 'src', 'branded.ts'));
  cpSync(join(fixtures, 'branded', file), join(dir, 'src', 'use.ts'));
};

test('the branded-type example compiles and a plain string is not accepted as an id', () => {
  const ok = withExample();
  install(ok, 'good.ts');
  const compiled = exec(bin('tsc'), ['--noEmit', '-p', 'tsconfig.json'], { cwd: ok });
  assert.equal(compiled.status, 0, compiled.out);

  const misuse = withExample();
  install(misuse, 'bad.ts');
  const failed = exec(bin('tsc'), ['--noEmit', '-p', 'tsconfig.json'], { cwd: misuse });
  assert.notEqual(failed.status, 0);
  assert.match(failed.out, /TS2345/);
});

test('the example passes the rules it sits beside: casts need a written reason, and it has one', () => {
  const dir = withExample();
  install(dir, 'good.ts');
  const biome = exec(bin('biome'), ['lint', 'src'], { cwd: dir });
  assert.equal(biome.status, 0, biome.out);
  assert.deepEqual(eslint(dir, ['src'], { typed: true }).messages, []);
});
