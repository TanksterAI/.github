// The size alarm counts the way the pull request policy does: comment-only, blank and whitespace-only lines do not
// count as source, tests and docs and the like count to the total only, a repository file may only tighten.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { makeRepo, makeTools, run, git, write, realLimits, installCheck } from './helpers.mjs';

const check = await import(join(dirname(fileURLToPath(import.meta.url)), '..', 'check.mjs'));
const real = () => JSON.parse(realLimits().text);
const limitsFile = (over = {}) => JSON.stringify({ ...real(), ...over });
const withLimits = (over, more = {}) => ({ 'standards/pr-policy/limits.json': limitsFile(over), ...more });
function topic(files = {}) {
  const dir = makeRepo({ 'README.md': 'x\n', ...files });
  git(dir, 'checkout', '-q', '-b', 'topic');
  return dir;
}
const commit = (dir) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a'); };
const sa = (dir, script = installCheck({ commands: null, versions: null })) => run(dir, ['--size-alarm', '--base', 'main'], { bin: makeTools([]).bin, script }).all;

test('the comment syntax table is read from limits.json: the real file knows the common languages', () => {
  const t = check.buildCommentTable(real());
  for (const ext of ['.ts', '.py', '.rs', '.go', '.sh', '.css', '.sql']) assert.ok(t.get(ext), ext);
});

test('comment-only and blank lines are not source; they still count toward the total', () => {
  const dir = topic(withLimits({}, { 'a.ts': 'const a = 1;\n' }));
  write(dir, 'a.ts', ['const a = 1;', '// a comment', '', '/* block', '   still block */', 'const b = 2;', 'const c = 3; // trailing', ''].join('\n'));
  commit(dir);
  const out = sa(dir);
  assert.match(out, /ok 2\/600 source lines.*6\/2000 total/);
  assert.match(out, /3 comment and 1 blank lines not counted/);
});

test('whitespace-only changes are not counted (diff -w)', () => {
  const dir = topic(withLimits({}, { 'a.ts': 'const a = 1;\nconst b = 2;\n' }));
  write(dir, 'a.ts', '  const a = 1;\nconst b =   2;\n');
  commit(dir);
  assert.match(sa(dir), /ok 0\/600 source lines/);
});

test('a changed line inside an unchanged block comment is a comment (state carries across lines)', () => {
  const body = (mid) => `/*\n a\n ${mid}\n c\n*/\nconst x = 1;\n`;
  const dir = topic(withLimits({}, { 'a.ts': body('b') }));
  write(dir, 'a.ts', body('B edited'));
  commit(dir);
  const out = sa(dir);
  assert.match(out, /ok 0\/600 source lines/);
  assert.match(out, /2 comment/);   // one removed, one added
});

test('a Python docstring is a string, so it counts as source; a # comment does not', () => {
  const dir = topic(withLimits());
  write(dir, 'm.py', '"""doc\nstring"""\n# note\nx = 1\n');
  assert.match(sa(dir), /ok 3\/600 source lines.*4\/2000 total/);
});

test('nested block comments count as one comment where the language nests them (Rust)', () => {
  const dir = topic(withLimits());
  write(dir, 'm.rs', '/* a /* b */ still comment */\nfn main() {}\n');
  assert.match(sa(dir), /ok 1\/600 source lines/);
});

test('removed lines are classified in the merge-base file: deleting comments is not source', () => {
  const dir = topic(withLimits({}, { 'a.ts': '// one\n// two\nconst a = 1;\n' }));
  write(dir, 'a.ts', 'const a = 1;\n');
  commit(dir);
  assert.match(sa(dir), /ok 0\/600 source lines.*2\/2000 total/);
});

test('an unknown extension is all source, blank lines aside (the conservative reading)', () => {
  const dir = topic(withLimits());
  write(dir, 'x.weird', '# looks like a comment\n\nstuff\n');
  assert.match(sa(dir), /ok 2\/600 source lines/);
});

test('a file over max_classify_bytes, and one that is not UTF-8, count every non-blank line as source', () => {
  const dir = topic(withLimits({ max_classify_bytes: 50 }));
  write(dir, 'big.ts', '// c\n'.repeat(30));
  assert.match(sa(dir), /ok 30\/600 source lines/);
  const dir2 = topic(withLimits());
  writeFileSync(join(dir2, 'bad.ts'), Buffer.from([0xff, 0xfe, 0x2f, 0x2f, 0x20, 0x78, 0x0a, 0x2f, 0x2f, 0x20, 0x79, 0x0a]));
  assert.match(sa(dir2), /ok 2\/600 source lines/);
});

test('a binary file (a NUL near the start, not UTF-8) counts nothing, committed or untracked', () => {
  const dir = topic(withLimits());
  writeFileSync(join(dir, 'blob.dat'), Buffer.from([0xff, 0, 0x62, 0x0a, 0x63, 0x0a]));
  commit(dir);
  writeFileSync(join(dir, 'new.dat'), Buffer.from([0xff, 0, 0x62, 0x0a]));
  assert.match(sa(dir), /ok 0\/600 source lines.*0\/2000 total/);
});

test('a NUL byte does not make a source file or a text file binary', () => {
  const dir = topic(withLimits());
  writeFileSync(join(dir, 'a.ts'), 'const a = "\0";\nconst b = 2;\n');
  writeFileSync(join(dir, 'b.dat'), 'x\0\ny\n');
  commit(dir);
  writeFileSync(join(dir, 'c.ts'), Buffer.from([0xff, 0, 0x0a]));
  assert.match(sa(dir), /ok 5\/600 source lines.*5\/2000 total/);
});

test('no comment table in the limits file: every non-blank line is source', () => {
  const j = real(); delete j.comment_syntax;
  const dir = topic({ 'standards/pr-policy/limits.json': JSON.stringify(j) });
  write(dir, 'a.ts', '// c\nconst a = 1;\n');
  assert.match(sa(dir), /ok 2\/600 source lines/);
});

test('code groups (tests, snapshots, generated, lockfiles) apply to any file; docs and fixtures only to non-code', () => {
  const dir = topic(withLimits());
  write(dir, 'tests/t.ts', 'a\nb\n');            // test: total only
  write(dir, 'src/gen.generated.ts', '// Code generated by x. DO NOT EDIT.\nb\n');  // name and marker: excluded
  write(dir, 'src/hand.generated.json', '{}\n'); // no marker: counted like any file
  write(dir, 'docs/handler.ts', 'a\nb\nc\n');    // docs is not a code group: this is code, so source
  write(dir, 'fixtures/f.ts', 'a\n');            // fixtures likewise
  write(dir, 'docs/guide.md', 'a\nb\n');         // not code: docs applies
  write(dir, 'fixtures/f.json', 'a\n');
  assert.match(sa(dir), /ok 5\/600 source lines.*10\/2000 total/);
});

test('is_test: a markdown file under tests/ is a doc, not a test; a *_test.go is a test', () => {
  assert.equal(check.isTest('tests/README.md'), false);
  assert.equal(check.isTest('pkg/a_test.go'), true);
  assert.equal(check.isTest('src/app.test.ts'), true);
  assert.equal(check.isTest('tests/x.ts'), true);
  assert.equal(check.isTest('src/testing/x.ts'), false);
  assert.equal(check.isTest('src/tests/prod.ts'), false);
  assert.equal(check.isTest('src/latest/x.ts'), false);
});

test('max_changed_files from the org file is checked against the kept files', () => {
  const dir = topic(withLimits({ max_changed_files: 2 }));
  write(dir, 'a.ts', 'a\n'); write(dir, 'b.ts', 'a\n'); write(dir, 'c.ts', 'a\n');
  assert.match(sa(dir), /OVER .*3\/2 files/);
});

// ---- the repository file: tighten only, read from the base commit, typed like the org's

const policy = (o) => ({ '.github/pr-policy.json': JSON.stringify(o) });
const alarm = (over, files = {}) => {
  const dir = makeRepo({ 'README.md': 'x\n', ...withLimits({}), ...policy(over) });
  git(dir, 'checkout', '-q', '-b', 'topic');
  for (const [k, v] of Object.entries(files)) write(dir, k, v);
  return sa(dir);
};

test('a repository file tightens max_source_lines, max_changed_lines and max_changed_files', () => {
  assert.match(alarm({ max_source_lines: 10 }, { 'a.ts': 'x\n'.repeat(11) }), /OVER 11\/10 source lines/);
  assert.match(alarm({ max_changed_lines: 12 }, { 'a.md': 'x\n'.repeat(13) }), /OVER .*13\/12 total/);
  assert.match(alarm({ max_changed_files: 1 }, { 'a.ts': 'x\n', 'b.ts': 'x\n' }), /OVER .*2\/1 files/);
});

test('a repository value above the org limit is ignored, with a note; a null org limit is tightened', () => {
  const out = alarm({ max_source_lines: 99999999, max_changed_files: 50 }, { 'a.ts': 'x\n' });
  assert.match(out, /ok 1\/600 source lines/);
  assert.match(out, /max_source_lines above the org limit/);
  assert.match(out, /1\/50 files/);
});

test('an unknown key, a wrong type or a boolean makes the file unreadable and it is ignored', () => {
  for (const bad of [{ max_source_lines: 5, surprise: 1 }, { max_source_lines: '5' }, { max_source_lines: true }, { max_source_lines: 1.5 }, { coverage_floor: 'high' }, { coverage_floor: 120 }]) {
    const out = alarm(bad, { 'a.ts': 'x\n'.repeat(20) });
    assert.match(out, /ok 20\/600 source lines/, JSON.stringify(bad));
    assert.match(out, /pr-policy\.json unreadable/, JSON.stringify(bad));
  }
});

test('trunk, require_test_change, tdd_evidence and exempt_authors are read and ignored; coverage_floor and a float age are accepted', () => {
  const out = alarm({ trunk: false, require_test_change: false, tdd_evidence: false, exempt_authors: ['x'], coverage_floor: 80, max_branch_age_days: 1.5, max_source_lines: 10 }, { 'a.ts': 'x\n'.repeat(11) });
  assert.match(out, /OVER 11\/10 source lines/);
  assert.doesNotMatch(out, /unreadable/);
});

test('extra_exclude is ignored, with a note: a repository may not hide files', () => {
  const out = alarm({ extra_exclude: ['*.data', '*.ts'] }, { 'a.data': 'x\n'.repeat(30), 'b.ts': 'x\n'.repeat(5) });
  assert.match(out, /ok 35\/600 source lines.*35\/2000 total/);
  assert.match(out, /extra_exclude is ignored/);
});

test('the repository file is read from the base commit: a pull request cannot loosen it', () => {
  const dir = makeRepo({ 'README.md': 'x\n', ...withLimits({}), ...policy({ max_source_lines: 10 }) });
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, '.github/pr-policy.json', JSON.stringify({ max_source_lines: 300 }));
  write(dir, 'a.ts', 'x\n'.repeat(11));
  assert.match(sa(dir), /OVER \d+\/10 source lines/);
});

// ---- the org file next to the script must not be the pull request's own

test('a limits.json next to a check.mjs inside the repository is the pull request\'s own: the base copy is used', () => {
  const dir = makeRepo({ 'README.md': 'x\n', ...withLimits({ max_source_lines: 50 }) });
  git(dir, 'checkout', '-q', '-b', 'topic');
  const script = installCheck({ commands: null, versions: null });
  const inside = join(dir, 'standards/check/check.mjs');
  write(dir, 'standards/check/.keep', '');
  copyFileSync(script, inside);
  write(dir, 'standards/pr-policy/limits.json', limitsFile({ max_source_lines: 99999999 }));   // the branch loosens it
  write(dir, 'a.ts', 'x\n'.repeat(60));
  const out = run(dir, ['--size-alarm', '--base', 'main'], { bin: makeTools([]).bin, script: inside }).all;
  assert.match(out, /OVER \d+\/50 source lines/, out);
});

test('a limits.json next to a check.mjs OUTSIDE the repository (the pinned action checkout) is trusted', () => {
  const dir = topic(withLimits({ max_source_lines: 50 }));
  write(dir, 'a.ts', 'x\n'.repeat(60));
  const script = installCheck({ commands: null, versions: null, limits: limitsFile({ max_source_lines: 55 }) });
  assert.match(sa(dir, script), /OVER 60\/55 source lines/);
});

// ---- globs, as the policy reads them

test('globs: **/ is zero or more directories, a slash-less pattern matches at any depth, a directory needs something below it', () => {
  const m = (g, p) => check.globToRe(g).test(p);
  assert.ok(m('src/**/x.ts', 'src/x.ts'));
  assert.ok(m('src/**/x.ts', 'src/a/b/x.ts'));
  assert.ok(!m('src/**/x.ts', 'srcx.ts'));
  assert.ok(m('dist/', 'packages/a/dist/x.js'), 'a slash-less directory matches in a monorepo');
  assert.ok(m('*.map', 'packages/a/x.js.map'));
  assert.ok(!m('/dist/', 'packages/a/dist/x.js'), 'a leading slash anchors at the root');
  assert.ok(!m('build/', 'build'), 'a directory pattern does not match a file of that name');
  assert.ok(m('build/', 'build/x'));
});
