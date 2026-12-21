import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { makeRepo, makeTools, run, git, write, realLimits, installCheck , unreachable } from './helpers.mjs';

const check = await import(join(dirname(fileURLToPath(import.meta.url)), '..', 'check.mjs'));
const SRC = check.DEFAULT_SOURCE_LIMIT;
const TOTAL = check.DEFAULT_TOTAL_LIMIT;
const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n';
function topic(files = {}) {
  const dir = makeRepo({ 'README.md': 'x\n', ...files });
  git(dir, 'checkout', '-q', '-b', 'topic');
  return dir;
}
const commit = (dir) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a'); };
// Runs a copy of check.mjs with no limits file next to it, so a limits file in the repository is the one under test.
const sa = (dir, extra = [], script = installCheck()) => run(dir, ['--size-alarm', '--base', 'main', ...extra], { bin: makeTools([]).bin, script });
const real = () => JSON.parse(realLimits().text);
// The org file's shape: max_changed_lines is the TOTAL ceiling, max_source_lines the source limit,
// non_source an object of glob lists shaped like exclude (tests, fixtures, snapshots, docs, generated, lockfiles).
const limitsFile = (over = {}) => JSON.stringify({ ...real(), max_changed_lines: 2000, max_source_lines: 400, ...over });
const withLimits = (over) => ({ 'standards/pr-policy/limits.json': limitsFile(over) });

test('the built-in defaults equal the org limits file (the branch, else the committed copy: it is always readable)', () => {
  const j = JSON.parse(realLimits().text);
  assert.deepEqual([...check.DEFAULT_EXCLUDE].sort(), Object.values(j.exclude).flat().sort());
  assert.equal(SRC, j.max_source_lines);
  assert.equal(TOTAL, j.max_changed_lines);
  assert.equal(j.target_source_lines, 300, 'the target keys are documented only');
  assert.deepEqual(check.DEFAULT_NON_SOURCE, j.non_source);
  assert.deepEqual(check.DEFAULT_NON_SOURCE_CODE_GROUPS, j.non_source_code_groups);
  assert.deepEqual(check.DEFAULT_SOURCE_EXTENSIONS, j.source_extensions);
  assert.equal(check.DEFAULT_MAX_CLASSIFY, j.max_classify_bytes);
  assert.equal(check.DEFAULT_MAX_FILES, j.max_changed_files);
  assert.equal(check.DEFAULT_MAX_AGE_DAYS, j.max_branch_age_days);
});

test('the committed limits.json copy equals the real file when the real one is reachable', (t) => {
  const { real: text } = realLimits();
  if (text === null) return unreachable(t, 'limits.json');
  assert.deepEqual(JSON.parse(text), JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'limits.json'), 'utf8')));
});

test('the real limits file has the shape loadLimits reads: an exclude object and a number or null limit', () => {
  const j = real();
  assert.ok(j.max_changed_lines === null || Number.isInteger(j.max_changed_lines));
  assert.equal(typeof j.exclude, 'object');
  assert.ok(!Array.isArray(j.exclude));
});

test('under 75%: one line, ok, exit 0, source and total both shown', () => {
  const dir = topic();
  write(dir, 'a.ts', lines(Math.floor(SRC / 4))); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, new RegExp(`size-alarm: ok ${Math.floor(SRC / 4)}/${SRC} source lines.*${Math.floor(SRC / 4)}/${TOTAL} total`));
});

test('at 75% of the source limit it warns, still one line, still exit 0', () => {
  const dir = topic();
  const n = Math.ceil(SRC * 0.75);
  write(dir, 'a.ts', lines(n)); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, new RegExp(`size-alarm: WARN ${n}/${SRC} source lines`));
});

test('over the source limit still exits 0 and says so', () => {
  const dir = topic();
  write(dir, 'a.ts', lines(SRC + 100)); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.match(r.all, new RegExp(`size-alarm: OVER ${SRC + 100}/${SRC} source lines`));
});

test('non-source files do not count toward the source limit, but do count toward the total', () => {
  const dir = topic(withLimits());
  write(dir, 'docs/guide.md', lines(1000)); write(dir, 'test/a.test.ts', lines(200)); write(dir, 'a.ts', lines(100)); commit(dir);
  const r = sa(dir);
  assert.match(r.all, /size-alarm: ok 100\/400 source lines \(25%\), 1300\/2000 total \(65%\)/);
});

test('a file that matches no non_source glob counts as source, whatever its extension', () => {
  const dir = topic(withLimits());
  write(dir, 'data.weird', lines(30)); write(dir, 'Makefile', lines(20)); write(dir, 'vite.config.ts', lines(5)); commit(dir);
  assert.match(sa(dir).all, /ok 55\/400 source lines.*55\/2000 total/);
});

test('the total ceiling is checked even when the source count is small', () => {
  const dir = topic(withLimits());
  write(dir, 'docs/big.md', lines(2100)); write(dir, 'a.ts', lines(3)); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, /size-alarm: OVER 3\/400 source lines \(1%\), 2103\/2000 total \(105%\)/);
});

test('75% of the total ceiling warns too', () => {
  const dir = topic(withLimits());
  write(dir, 'docs/big.md', lines(1500)); commit(dir);
  assert.match(sa(dir).all, /size-alarm: WARN 0\/400 source lines \(0%\), 1500\/2000 total \(75%\)/);
});

test('an older limits file with a flat non_source list is still read', () => {
  const dir = topic(withLimits({ non_source: ['*.d.ts'] }));
  write(dir, 'types.d.ts', lines(500)); write(dir, 'a.ts', lines(10)); commit(dir);
  assert.match(sa(dir).all, /ok 10\/400 source lines.*510\/2000 total/);
});

test('a file matching a non_source glob counts to the total only, one per group of the real file', () => {
  const dir = topic(withLimits());
  const groups = Object.keys(real().non_source);
  assert.deepEqual(groups.sort(), ['docs', 'fixtures', 'generated', 'lockfiles', 'snapshots', 'tests']);
  write(dir, 'tests/t.ts', lines(5)); write(dir, 'fixtures/f.json', lines(5)); write(dir, 'a.snapshot', lines(5));
  write(dir, 'NOTES.md', lines(5)); write(dir, 'api.gen.ts', `// @generated\n${lines(5)}`); write(dir, 'src/real.ts', lines(7)); commit(dir);
  // A generated file (name and marker) counts for neither limit.
  assert.match(sa(dir).all, /ok 7\/400 source lines.*27\/2000 total/);
});

test('counts uncommitted and untracked work too (the running diff)', () => {
  const dir = topic({ 'b.ts': lines(10) });
  write(dir, 'b.ts', lines(10).replace('line 1\n', 'changed\n'));   // 1 added 1 deleted
  write(dir, 'new.ts', lines(40));                                   // untracked
  assert.match(sa(dir).all, new RegExp(`size-alarm: ok 42/${SRC} source lines`));
});

test('every exclude group of the real limits file is honoured in both counts (lockfiles, generated, vendored)', () => {
  const dir = topic(withLimits());
  const j = real();
  write(dir, 'package-lock.json', lines(5000));      // lockfiles
  write(dir, 'coverage/lcov.info', lines(5000));     // generated
  write(dir, 'app.js.map', lines(5000));             // generated
  write(dir, 'third_party/x/lib.c', lines(5000));    // vendored
  write(dir, 'src.ts', lines(5));
  assert.ok(Array.isArray(j.exclude.lockfiles) && Array.isArray(j.exclude.generated) && Array.isArray(j.exclude.vendored));
  commit(dir);
  assert.match(sa(dir).all, /ok 5\/400 source lines.*5\/2000 total/);
});

test('max_source_lines and max_changed_lines from the org file are used', () => {
  const dir = topic(withLimits({ max_source_lines: 100, max_changed_lines: 300 }));
  write(dir, 'a.ts', lines(80)); write(dir, 'x.bin.map', lines(900)); commit(dir);
  assert.match(sa(dir).all, /size-alarm: WARN 80\/100 source lines \(80%\), 80\/300 total \(27%\)/);
});

test('a key missing from an older limits file falls back to the built-in default', () => {
  const old = JSON.stringify({ exclude: real().exclude });
  const dir = topic({ 'standards/pr-policy/limits.json': old });
  write(dir, 'a.ts', lines(10)); write(dir, 'NOTES.md', lines(10)); commit(dir);
  assert.match(sa(dir).all, new RegExp(`ok 10/${SRC} source lines.*20/${TOTAL} total`), 'built-in non_source applies too');
});

test('a null max_source_lines means no source limit, the total is still checked', () => {
  const dir = topic(withLimits({ max_source_lines: null }));
  write(dir, 'a.ts', lines(2500)); commit(dir);
  const r = sa(dir);
  assert.match(r.all, /size-alarm: OVER 2500 source lines \(no source limit\), 2500\/2000 total/);
});

test('both limits null: no limit configured, said plainly, not "unreadable"', () => {
  const dir = topic(withLimits({ max_source_lines: null, max_changed_lines: null }));
  write(dir, 'a.ts', lines(10)); commit(dir);
  const r = sa(dir);
  assert.match(r.all, /size-alarm: no limit configured, 10 source lines, 10 total changed lines/);
  assert.doesNotMatch(r.all, /unreadable/);
});

test('the repository override .github/pr-policy.json applies, read from the BASE commit', () => {
  const dir = makeRepo({ ...withLimits(), '.github/pr-policy.json': JSON.stringify({ max_source_lines: 50, extra_exclude: ['gen/'] }) });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'a.ts', lines(40)); write(dir, 'gen/x.txt', lines(900)); commit(dir);
  assert.match(sa(dir).all, /WARN 40\/50 source lines/);
  // a pull request that loosens its own override is still judged by the base's
  write(dir, '.github/pr-policy.json', JSON.stringify({ max_source_lines: 100000 })); commit(dir);
  assert.match(sa(dir).all, /\/50 source lines/);
});

test('an override may only tighten: a value above the org limit is ignored', () => {
  const dir = makeRepo({ ...withLimits(), '.github/pr-policy.json': JSON.stringify({ max_source_lines: 900, max_changed_lines: 5000 }) });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'a.ts', lines(10)); commit(dir);
  assert.match(sa(dir).all, /ok 10\/400 source lines.*10\/2000 total/);
  const tight = makeRepo({ ...withLimits(), '.github/pr-policy.json': JSON.stringify({ max_changed_lines: 100 }) });
  git(tight, 'checkout', '-q', '-b', 'topic');
  write(tight, 'a.ts', lines(10)); commit(tight);
  assert.match(sa(tight).all, /10\/100 total/);
});

test('an unreadable override is ignored, and the line says so', () => {
  const dir = makeRepo({ '.github/pr-policy.json': '{ nope' });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'a.ts', lines(3)); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.match(r.all, new RegExp(`ok 3/${SRC} source lines.*pr-policy\\.json unreadable`));
});

test('a malformed limits file falls back to the defaults and says so on the same line', () => {
  const dir = topic({ 'standards/pr-policy/limits.json': '{ nope' });
  write(dir, 'a.ts', lines(10)); commit(dir);
  const r = sa(dir);
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, new RegExp(`ok 10/${SRC} source lines.*default`));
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
  const dir = makeRepo({ 'a.ts': lines(3) });
  const r = run(dir, ['--size-alarm', '--base', 'does-not-exist'], { bin: makeTools([]).bin });
  assert.equal(r.code, 0);
  assert.equal(r.all.trim().split('\n').length, 1);
  assert.match(r.all, /size-alarm:/);
});

// ---- where the org limits come from: next to the script, or the base commit; never the working tree

test('a limits file edited in the working tree or on the branch cannot loosen the bar (limit 99999999)', () => {
  const dir = topic(withLimits());
  write(dir, 'a.ts', lines(500)); commit(dir);
  write(dir, 'standards/pr-policy/limits.json', limitsFile({ max_source_lines: 99999999, max_changed_lines: 99999999 }));   // uncommitted
  assert.match(sa(dir).all, /OVER \d+\/400 source lines/);
  commit(dir);                                                                                                           // committed on the branch
  assert.match(sa(dir).all, /OVER \d+\/400 source lines/);
});

test('a limits file a branch adds when the base has none is ignored', () => {
  const dir = topic();
  write(dir, 'a.ts', lines(500)); write(dir, 'standards/pr-policy/limits.json', limitsFile({ max_source_lines: 99999999 })); commit(dir);
  assert.match(sa(dir).all, new RegExp(`OVER \\d+/${SRC} source lines`));
});

test('the managed copy next to check.mjs wins over the repository\'s base copy', () => {
  const dir = topic(withLimits({ max_source_lines: 5000 }));
  write(dir, 'a.ts', lines(150)); commit(dir);
  assert.match(sa(dir, [], installCheck({ limits: limitsFile({ max_source_lines: 100 }) })).all, /OVER \d+\/100 source lines/);
  write(dir, 'standards/pr-policy/limits.json', limitsFile({ max_source_lines: 99999999 })); commit(dir);
  assert.match(sa(dir, [], installCheck({ limits: limitsFile({ max_source_lines: 100 }) })).all, /OVER \d+\/100 source lines/);
});

test('a wrong-typed limit is an unreadable file, not "no limit"', () => {
  const dir = topic(withLimits({ max_source_lines: '400' }));
  write(dir, 'a.ts', lines(10)); commit(dir);
  assert.match(sa(dir).all, new RegExp(`ok 10/${SRC} source lines.*limits\\.json unreadable`));
});
