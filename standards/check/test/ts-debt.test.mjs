// TypeScript's recorded debt is held to the base commit: a pull request cannot raise its own bar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, makeTools, run, git, write, TS_FULL } from './helpers.mjs';

const ALL = ['npm', 'python3', 'python'];
const counts = { 'ast-grep/comment-banner': 2 };
const suppressions = { 'src/a.ts': { 'no-let': { count: 2 } } };

/** A branch off a base that records both baselines, with `change` committed on it, then checked. */
function judged(change, args = ['--enforce']) {
  const dir = makeRepo({ 'package.json': TS_FULL, 'lint-ratchet.json': counts, 'eslint-suppressions.json': suppressions });
  git(dir, 'checkout', '-q', '-b', 'topic');
  change(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'edit', '--allow-empty');
  const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--json', ...args], { bin: makeTools(ALL).bin });
  return { code: r.code, row: JSON.parse(r.out).steps.find((x) => x.step === 'ratchet'), all: r.all };
}

test('unchanged and lowered counts pass', () => {
  assert.equal(judged(() => {}).row.status, 'pass');
  const lowered = judged((dir) => {
    write(dir, 'lint-ratchet.json', {});
    write(dir, 'eslint-suppressions.json', { 'src/a.ts': { 'no-let': { count: 1 } } });
  });
  assert.equal(lowered.row.status, 'pass', lowered.all);
});

test('a moved file is not new debt', () => {
  const moved = judged((dir) => write(dir, 'eslint-suppressions.json', { 'src/b.ts': { 'no-let': { count: 2 } } }));
  assert.equal(moved.row.status, 'pass', moved.all);
});

for (const [name, file, contents, said] of [
  ['a raised count', 'lint-ratchet.json', { 'ast-grep/comment-banner': 3 }, /lint-ratchet\.json was raised: ast-grep\/comment-banner 2 -> 3/],
  ['a new rule', 'lint-ratchet.json', { ...counts, 'biome/x': 1 }, /biome\/x 0 -> 1/],
  ['a raised suppression', 'eslint-suppressions.json', { ...suppressions, 'src/b.ts': { 'no-let': { count: 1 } } }, /no-let 2 -> 3/],
  ['an unreadable baseline', 'eslint-suppressions.json', { 'src/a.ts': { 'no-let': {} } }, /eslint-suppressions\.json is not/],
]) {
  test(`${name} fails the check`, () => {
    const r = judged((dir) => write(dir, file, contents));
    assert.equal(r.code, 1, r.all);
    assert.equal(r.row.status, 'fail');
    assert.match(r.row.detail, said);
  });
}

test('deleting a baseline fails', () => {
  const r = judged((dir) => rmSync(join(dir, 'lint-ratchet.json')));
  assert.match(r.row.detail, /lint-ratchet\.json was deleted/);
  assert.equal(r.code, 1);
});

test('the first baseline is accepted and named for review; a repository without one has no row', () => {
  for (const files of [{ 'lint-ratchet.json': counts }, {}]) {
    const dir = makeRepo({ 'package.json': TS_FULL });
    git(dir, 'checkout', '-q', '-b', 'topic');
    for (const [name, value] of Object.entries(files)) write(dir, name, value);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'edit', '--allow-empty');
    const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--json'], { bin: makeTools(ALL).bin });
    const row = JSON.parse(r.out).steps.find((x) => x.step === 'ratchet');
    if ('lint-ratchet.json' in files) assert.match(row.detail, /sets its numbers/);
    else assert.equal(row, undefined);
  }
});
