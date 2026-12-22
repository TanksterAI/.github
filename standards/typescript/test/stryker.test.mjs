import assert from 'node:assert/strict';

import { join } from 'node:path';
import { test } from 'node:test';
import { bin, copy, makeAdoptedNodeProject, makeProject, readJson, run, std } from './helpers.mjs';

const stryker = (dir, ...args) =>
  run(bin('stryker'), ['run', ...args], { cwd: dir, timeout: 5 * 60_000 });

test('the example config validates and kills the mutants of a well-tested module', () => {
  const dir = makeAdoptedNodeProject();
  const result = stryker(dir);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Mutation score/i);
  assert.doesNotMatch(result.out, /Survived/);
});

test('a weak test suite falls below the break threshold and fails the run', () => {
  const dir = makeAdoptedNodeProject({
    'test/clamp.test.ts': copy('test/fixtures/weak-test/test/clamp.test.ts'),
  });
  const result = stryker(dir);
  assert.notEqual(result.status, 0, 'weak tests must fail the gate');
  assert.match(result.out, /Survived|threshold|break/i);
});

test('the config only mutates source, never tests or generated files', () => {
  const config = readJson(join(std, 'stryker.config.example.json'));
  assert.equal(config.testRunner, 'vitest');
  assert.deepEqual(config.plugins, ['@stryker-mutator/vitest-runner']);
  assert.equal(config.incremental, true);
  assert.ok(config.mutate.includes('src/**/*.ts'));
  for (const excluded of ['!**/*.test.ts', '!**/*.d.ts', '!src/vendor/**']) {
    assert.ok(config.mutate.includes(excluded), `mutate excludes ${excluded}`);
  }
  assert.ok(config.thresholds.break > 0, 'the gate has a break threshold');
  assert.ok(config.thresholds.break <= config.thresholds.low);
  assert.ok(config.thresholds.low <= config.thresholds.high);
});

test('a second run reuses the incremental file instead of starting from nothing', () => {
  const dir = makeAdoptedNodeProject();
  assert.equal(stryker(dir).status, 0);
  const second = stryker(dir);
  assert.equal(second.status, 0, second.out);
  // Stryker logs "N of M mutant result(s) are reused"; a full rerun logs no reuse, or zero.
  const reused = /Result:\s+(\d+) of \d+ mutant result\(s\) (?:is|are) reused/.exec(second.out);
  assert.ok(reused, `the unchanged second run reports reused results:\n${second.out}`);
  assert.ok(Number(reused[1]) > 0, 'a positive number of mutant results is reused');
});

test('node:test repositories can use the command-runner config (slower, no per-test coverage)', () => {
  const config = readJson(join(std, 'stryker.config.command-runner.example.json'));
  assert.equal(config.testRunner, 'command');
  assert.equal(config.commandRunner.command, 'node --test');
  const dir = makeProject('', {
    'package.json': '{ "name": "nodetest", "private": true, "type": "module" }\n',
    'stryker.config.json': copy('stryker.config.command-runner.example.json'),
    'src/clamp.ts': copy('test/fixtures/node-repo/src/clamp.ts'),
    'test/clamp.test.ts': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { clamp } from "../src/clamp.ts";',
      '',
      'test("clamp", () => {',
      '  assert.equal(clamp({ value: 5, min: 0, max: 10 }), 5);',
      '  assert.equal(clamp({ value: -3, min: 0, max: 10 }), 0);',
      '  assert.equal(clamp({ value: 42, min: 0, max: 10 }), 10);',
      '  assert.equal(clamp({ value: 7, min: 3, max: 3 }), 3);',
      '  assert.throws(() => clamp({ value: 1, min: 10, max: 0 }), /min must not exceed max/);',
      '});',
      '',
    ].join('\n'),
  });
  const result = stryker(dir);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Mutation score/i);
});

test('the full mutation script reruns every mutant, even when an incremental file exists', () => {
  const dir = makeAdoptedNodeProject();
  assert.equal(stryker(dir).status, 0);
  const full = run('npm', ['run', 'test:mutation'], { cwd: dir, timeout: 5 * 60_000 });
  assert.equal(full.status, 0, full.out);
  assert.match(full.out, /Mutation score/i);
  assert.doesNotMatch(full.out, /Result:\s+[1-9]\d* of \d+ mutant result\(s\) (?:is|are) reused/);
});
