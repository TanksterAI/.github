import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRepo, makeTools, run, git, write } from './helpers.mjs';

const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n';
function topic(files = {}) {
  const dir = makeRepo({ 'README.md': 'x\n', ...files });
  git(dir, 'checkout', '-q', '-b', 'topic');
  return dir;
}
const sa = (dir, extra = []) => run(dir, ['--size-alarm', '--base', 'main', ...extra], { bin: makeTools([]).bin });

test('under 75% of the default 400: one line, ok, exit 0', () => {
  const dir = topic();
  write(dir, 'a.txt', lines(100)); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a');
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, /size-alarm: ok 100\/400/);
});

test('at 75% it warns, still one line, still exit 0', () => {
  const dir = topic();
  write(dir, 'a.txt', lines(300)); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a');
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, /size-alarm: WARN 300\/400 \(75%\)/);
});

test('over the limit still exits 0 and says so', () => {
  const dir = topic();
  write(dir, 'a.txt', lines(500)); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a');
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.match(r.all, /size-alarm: OVER 500\/400/);
});

test('counts uncommitted and untracked work too (the running diff)', () => {
  const dir = topic({ 'b.txt': lines(10) });
  write(dir, 'b.txt', lines(10).replace('line 1\n', 'changed\n'));   // 1 added 1 deleted
  write(dir, 'new.txt', lines(40));                                   // untracked
  const r = sa(dir);
  assert.match(r.all, /size-alarm: ok 42\/400/);
});

test('lockfiles and the limits file excludes are not counted', () => {
  const dir = topic();
  write(dir, 'package-lock.json', lines(5000)); write(dir, 'src.txt', lines(5));
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a');
  assert.match(sa(dir).all, /ok 5\/400/);
});

test('reads standards/pr-policy/limits.json when present', () => {
  const dir = topic({ 'standards/pr-policy/limits.json': { max_changed_lines: 100, exclude: ['*.gen.ts'] } });
  write(dir, 'a.txt', lines(80)); write(dir, 'x.gen.ts', lines(900));
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a');
  const r = sa(dir);
  assert.match(r.all, /size-alarm: WARN 80\/100 \(80%\)/);
});

test('a malformed limits file falls back to 400 and says so on the same line', () => {
  const dir = topic({ 'standards/pr-policy/limits.json': '{ nope' });
  write(dir, 'a.txt', lines(10)); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a');
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, /ok 10\/400.*default/);
});

test('outside a git repo or with no base: one line, exit 0', () => {
  const dir = makeRepo({ 'a.txt': lines(3) });
  const r = run(dir, ['--size-alarm', '--base', 'does-not-exist'], { bin: makeTools([]).bin });
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, /size-alarm:/);
});
