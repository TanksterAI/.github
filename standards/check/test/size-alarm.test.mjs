import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo, makeTools, run, git, write, realLimits } from './helpers.mjs';

const check = await import(join(dirname(fileURLToPath(import.meta.url)), '..', 'check.mjs'));
const LIMIT = check.DEFAULT_LIMIT;
const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n';
function topic(files = {}) {
  const dir = makeRepo({ 'README.md': 'x\n', ...files });
  git(dir, 'checkout', '-q', '-b', 'topic');
  return dir;
}
const commit = (dir) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a'); };
const sa = (dir, extra = []) => run(dir, ['--size-alarm', '--base', 'main', ...extra], { bin: makeTools([]).bin });
const real = () => JSON.parse(realLimits().text);
const withLimit = (n, over = {}) => JSON.stringify({ ...real(), max_changed_lines: n, ...over });

test('the built-in defaults equal the org limits file when that file can be read', () => {
  const { real: text } = realLimits();
  if (text === null) return;   // owned by another branch and not reachable from this checkout
  const j = JSON.parse(text);
  assert.equal(LIMIT, j.max_changed_lines);
  assert.deepEqual([...check.DEFAULT_EXCLUDE].sort(), Object.values(j.exclude).flat().sort());
});

test('the real limits file has the shape loadLimits reads: a number and an exclude object', () => {
  const j = real();
  assert.ok(Number.isInteger(j.max_changed_lines));
  assert.equal(typeof j.exclude, 'object');
  assert.ok(!Array.isArray(j.exclude));
});

test('under 75%: one line, ok, exit 0', () => {
  const dir = topic();
  write(dir, 'a.txt', lines(Math.floor(LIMIT / 4))); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, new RegExp(`size-alarm: ok ${Math.floor(LIMIT / 4)}/${LIMIT}`));
});

test('at 75% it warns, still one line, still exit 0', () => {
  const dir = topic();
  const n = Math.ceil(LIMIT * 0.75);
  write(dir, 'a.txt', lines(n)); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, new RegExp(`size-alarm: WARN ${n}/${LIMIT}`));
});

test('over the limit still exits 0 and says so', () => {
  const dir = topic();
  write(dir, 'a.txt', lines(LIMIT + 100)); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.match(r.all, new RegExp(`size-alarm: OVER ${LIMIT + 100}/${LIMIT}`));
});

test('counts uncommitted and untracked work too (the running diff)', () => {
  const dir = topic({ 'b.txt': lines(10) });
  write(dir, 'b.txt', lines(10).replace('line 1\n', 'changed\n'));   // 1 added 1 deleted
  write(dir, 'new.txt', lines(40));                                   // untracked
  assert.match(sa(dir).all, new RegExp(`size-alarm: ok 42/${LIMIT}`));
});

test('every exclude group of the real limits file is honoured (lockfiles, generated, vendored)', () => {
  const dir = topic({ 'standards/pr-policy/limits.json': realLimits().text });
  const j = real();
  // one concrete path per group, built from patterns the real file lists
  write(dir, 'package-lock.json', lines(5000));      // lockfiles
  write(dir, 'coverage/lcov.info', lines(5000));     // generated
  write(dir, 'app.js.map', lines(5000));             // generated
  write(dir, 'third_party/x/lib.c', lines(5000));    // vendored
  write(dir, 'src.txt', lines(5));
  assert.ok(Array.isArray(j.exclude.lockfiles) && Array.isArray(j.exclude.generated) && Array.isArray(j.exclude.vendored));
  commit(dir);
  assert.match(sa(dir).all, new RegExp(`ok 5/${j.max_changed_lines}`));
});

test('max_changed_lines from the org file is used', () => {
  const dir = topic({ 'standards/pr-policy/limits.json': withLimit(100) });
  write(dir, 'a.txt', lines(80)); write(dir, 'x.bin.map', lines(900)); commit(dir);
  assert.match(sa(dir).all, /size-alarm: WARN 80\/100 \(80%\)/);
});

test('a null max_changed_lines means no limit, said plainly, not "unreadable"', () => {
  const dir = topic({ 'standards/pr-policy/limits.json': withLimit(null) });
  write(dir, 'a.txt', lines(10)); commit(dir);
  const r = sa(dir);
  assert.match(r.all, /size-alarm: no limit configured, 10 changed lines/);
  assert.doesNotMatch(r.all, /unreadable/);
});

test('the repository override .github/pr-policy.json applies, read from the BASE commit', () => {
  const dir = makeRepo({ 'standards/pr-policy/limits.json': withLimit(1000), '.github/pr-policy.json': JSON.stringify({ max_changed_lines: 50, extra_exclude: ['gen/'] }) });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'a.txt', lines(40)); write(dir, 'gen/x.txt', lines(900)); commit(dir);
  assert.match(sa(dir).all, /WARN 40\/50/);
  // a pull request that loosens its own override is still judged by the base's
  write(dir, '.github/pr-policy.json', JSON.stringify({ max_changed_lines: 100000 })); commit(dir);
  assert.match(sa(dir).all, /\/50\b/);
});

test('an unreadable override is ignored, and the line says so', () => {
  const dir = makeRepo({ '.github/pr-policy.json': '{ nope' });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'a.txt', lines(3)); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.match(r.all, new RegExp(`ok 3/${LIMIT}.*pr-policy\\.json unreadable`));
});

test('a malformed limits file falls back to the default and says so on the same line', () => {
  const dir = topic({ 'standards/pr-policy/limits.json': '{ nope' });
  write(dir, 'a.txt', lines(10)); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, new RegExp(`ok 10/${LIMIT}.*default`));
});

test('glob rules match the pull request policy: dir/ anywhere, slash anchors, * stays in a segment', () => {
  const m = (g, p) => check.globToRe(g).test(p);
  assert.ok(m('coverage/', 'a/b/coverage/x.txt'));
  assert.ok(m('/dist/', 'dist/x.js'));
  assert.ok(!m('/dist/', 'src/dist/x.js'));
  assert.ok(m('*.map', 'a/b/app.js.map'));
  assert.ok(m('*.generated.*', 'x/api.generated.ts'));
  assert.ok(!m('src/*.txt', 'src/a/b.txt'));
});

test('outside a git repo or with no base: one line, exit 0', () => {
  const dir = makeRepo({ 'a.txt': lines(3) });
  const r = run(dir, ['--size-alarm', '--base', 'does-not-exist'], { bin: makeTools([]).bin });
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, /size-alarm:/);
});
