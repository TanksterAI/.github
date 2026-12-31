// TypeScript's recorded debt is held to the base commit: a pull request cannot raise its own bar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, makeTools, run, git, write, TS_FULL } from './helpers.mjs';

const ALL = ['npm', 'python3', 'python'];
const counts = { 'ast-grep/comment-banner': 2 };
const suppressions = { 'src/a.ts': { 'no-let': { count: 2 } } };
// A suppression counts only while its file exists.
const SOURCES = { 'src/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n' };

/** A branch off a base that records both baselines, with `change` committed on it, then checked. */
function judged(change, args = ['--enforce']) {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'lint-ratchet.json': counts, 'eslint-suppressions.json': suppressions });
  git(dir, 'checkout', '-q', '-b', 'topic');
  change(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'edit', '--allow-empty');
  const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--json', ...args], { bin: makeTools(ALL).bin });
  return { code: r.code, row: JSON.parse(r.out).steps.find((x) => x.step === 'ratchet'), all: r.all };
}

test('unchanged and lowered counts pass', () => {
  const unchanged = judged(() => {});
  assert.equal(unchanged.row.status, 'pass');
  assert.equal(unchanged.code, 0, unchanged.all);
  const lowered = judged((dir) => {
    write(dir, 'lint-ratchet.json', {});
    write(dir, 'eslint-suppressions.json', { 'src/a.ts': { 'no-let': { count: 1 } } });
  });
  assert.equal(lowered.row.status, 'pass', lowered.all);
  assert.equal(lowered.code, 0, lowered.all);
});

test('a moved file is not new debt', () => {
  const moved = judged((dir) => write(dir, 'eslint-suppressions.json', { 'src/b.ts': { 'no-let': { count: 2 } } }));
  assert.equal(moved.row.status, 'pass', moved.all);
  assert.equal(moved.code, 0, moved.all);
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

/** A base recording `before`, a branch adding `added`, checked with --enforce. */
function adding(before, added) {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, ...before });
  git(dir, 'checkout', '-q', '-b', 'topic');
  for (const [name, value] of Object.entries(added)) write(dir, name, value);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'edit', '--allow-empty');
  const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--json', '--enforce'], { bin: makeTools(ALL).bin });
  return { code: r.code, row: JSON.parse(r.out).steps.find((x) => x.step === 'ratchet'), all: r.all };
}

test('once one baseline is recorded, adding the other cannot set its own counts', () => {
  for (const [before, added, said] of [
    [{ 'lint-ratchet.json': counts }, { 'eslint-suppressions.json': suppressions }, /eslint-suppressions\.json was raised: no-let 0 -> 2/],
    [{ 'eslint-suppressions.json': suppressions }, { 'lint-ratchet.json': counts }, /lint-ratchet\.json was raised: ast-grep\/comment-banner 0 -> 2/],
  ]) {
    const r = adding(before, added);
    assert.equal(r.code, 1, r.all);
    assert.match(r.row.detail, said);
  }
  const empty = adding({ 'lint-ratchet.json': counts }, { 'eslint-suppressions.json': {} });
  assert.equal(empty.code, 0, empty.all);
});

test('the first baselines are accepted and named for review', () => {
  const r = adding({}, { 'lint-ratchet.json': counts, 'eslint-suppressions.json': suppressions });
  assert.equal(r.code, 0, r.all);
  assert.match(r.row.detail, /sets its numbers/);
});

test('a repository without a baseline has no row', () => {
  assert.equal(adding({}, {}).row, undefined);
});

test("a deleted file's suppressions cannot be moved to another", () => {
  // Deleted without pruning: the entry stays behind, on the base and on the branch alike.
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'eslint-suppressions.json': suppressions });
  git(dir, 'rm', '-q', 'src/a.ts');
  git(dir, 'commit', '-qm', 'delete, not pruned');
  const check = () => run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  git(dir, 'checkout', '-q', '-b', 'untouched');
  git(dir, 'commit', '-qm', 'other work', '--allow-empty');
  const untouched = check();
  assert.equal(untouched.code, 0, untouched.all);
  write(dir, 'src/c.ts', 'export {};\n');
  write(dir, 'eslint-suppressions.json', { 'src/c.ts': { 'no-let': { count: 2 } } });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'take over the allowance');
  const taken = check();
  assert.equal(taken.code, 1, taken.all);
  assert.match(taken.all, /no-let 0 -> 2/);
});

test('suppressions are matched to their files when the project has moved', () => {
  const dir = makeRepo({
    'app/.github/quality.json': { version: 1 },
    'app/package.json': TS_FULL,
    'app/src/a.ts': 'export {};\n',
    'app/eslint-suppressions.json': suppressions,
  });
  git(dir, 'checkout', '-q', '-b', 'topic');
  git(dir, 'mv', 'app', 'moved');
  symlinkSync('moved', join(dir, 'app'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'move');
  const check = () =>
    run(join(dir, 'moved'), ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  const same = check();
  assert.equal(same.code, 0, same.all);
  write(dir, 'moved/eslint-suppressions.json', { 'src/a.ts': { 'no-let': { count: 3 } } });
  git(dir, 'commit', '-qam', 'raise');
  const raised = check();
  assert.equal(raised.code, 1, raised.all);
  assert.match(raised.all, /no-let 2 -> 3/);
});

test("a moved project with no quality.json is still held to its old directory's counts", () => {
  for (const [file, contents, raised] of [
    ['lint-ratchet.json', counts, { 'ast-grep/comment-banner': 3 }],
    ['eslint-suppressions.json', suppressions, { 'src/a.ts': { 'no-let': { count: 3 } } }],
  ]) {
    const dir = makeRepo({ 'app/package.json': TS_FULL, 'app/src/a.ts': 'export {};\n', [`app/${file}`]: contents });
    git(dir, 'checkout', '-q', '-b', 'topic');
    git(dir, 'mv', 'app', 'moved');
    symlinkSync('moved', join(dir, 'app'));
    write(dir, `moved/${file}`, raised);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'move and raise');
    const r = run(join(dir, 'moved'), ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
    assert.equal(r.code, 1, r.all);
    assert.match(r.all, /was raised: \S+ 2 -> 3/);
  }
});

test('files that cannot be listed leave the debt unknown, not zero', () => {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'eslint-suppressions.json': suppressions });
  write(dir, 'eslint-suppressions.json', { 'src/a.ts': { 'no-let': { count: 3 } } });
  write(dir, '.git/index', 'broken');
  const broken = run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  assert.equal(broken.code, 1, broken.all);
  assert.match(broken.all, /could not be listed/);
});

test("a base tip whose files cannot be listed is not read as having lowered the counts", () => {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'eslint-suppressions.json': suppressions });
  git(dir, 'checkout', '-q', '-b', 'topic');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'other/x.ts', 'export {};\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'advance');
  const tree = git(dir, 'rev-parse', 'main:other');
  git(dir, 'checkout', '-q', 'topic');
  rmSync(join(dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)));
  const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(r.all, /since lowered/);
});

test("an ignored file's suppressions count, and a generated file does not wedge the check", () => {
  const generated = { 'generated/a.ts': { 'no-let': { count: 3 } } };
  const raised = judged((dir) => {
    write(dir, '.gitignore', 'generated/\n');
    write(dir, 'generated/a.ts', 'export {};\n');
    write(dir, 'eslint-suppressions.json', generated);
  });
  assert.equal(raised.code, 1, raised.all);
  assert.match(raised.row.detail, /no-let 2 -> 3/);
  const dir = makeRepo({ 'package.json': TS_FULL, '.gitignore': 'generated/\n', 'eslint-suppressions.json': generated });
  write(dir, 'generated/a.ts', 'export {};\n');
  const same = run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  assert.equal(same.code, 0, same.all);
});

test('a suppression file that is not rules per file fails, not counts as no debt', () => {
  for (const contents of [0, [], null, { 'src/a.ts': 0 }, { 'src/a.ts': [] }, { 'src/a.ts': null }]) {
    const r = judged((dir) => write(dir, 'eslint-suppressions.json', JSON.stringify(contents)));
    assert.equal(r.code, 1, `${JSON.stringify(contents)}\n${r.all}`);
    assert.match(r.row.detail, /eslint-suppressions\.json is not/);
  }
  const empty = judged((dir) => write(dir, 'eslint-suppressions.json', {}));
  assert.equal(empty.code, 0, empty.all);
});

test('a malformed first baseline is not adopted', () => {
  for (const added of [
    { 'lint-ratchet.json': '{' },
    { 'lint-ratchet.json': '[]' },
    { 'lint-ratchet.json': { banner: -1 } },
    { 'eslint-suppressions.json': '{"src/a.ts":0}' },
    { 'lint-ratchet.json': counts, 'eslint-suppressions.json': '{' },
  ]) {
    const r = adding({}, added);
    assert.equal(r.code, 1, `${JSON.stringify(added)}\n${r.all}`);
    assert.match(r.row.detail, /is not an object of rule to count/);
  }
});

test('a baseline that is a link is refused, whether or not it leads anywhere', () => {
  for (const file of ['lint-ratchet.json', 'eslint-suppressions.json']) {
    // Opening a pipe nothing writes to never returns, so it shows the link is refused before anything reads it.
    const pipe = join(makeRepo({}), 'pipe');
    execFileSync('mkfifo', [pipe]);
    for (const target of ['nowhere.json', 'real.json', pipe]) {
      const dir = makeRepo({ 'package.json': TS_FULL, 'real.json': {} });
      git(dir, 'checkout', '-q', '-b', 'topic');
      symlinkSync(target, join(dir, file));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'link');
      const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin, timeout: 60_000 });
      assert.equal(r.code, 1, r.all);
      assert.match(r.all, /must be a regular file, not a link/);
    }
  }
  const swapped = judged((dir) => {
    write(dir, 'counts.json', counts);
    rmSync(join(dir, 'lint-ratchet.json'));
    symlinkSync('counts.json', join(dir, 'lint-ratchet.json'));
  });
  assert.equal(swapped.code, 1, swapped.all);
  assert.match(swapped.row.detail, /must be a regular file/);
});

test('a count too large to compare exactly is refused', () => {
  const r = adding({}, { 'lint-ratchet.json': '{"banner":9007199254740993}' });
  assert.equal(r.code, 1, r.all);
  assert.match(r.row.detail, /is not an object of rule to count/);
});

test('a baseline that cannot be read at the base fails even when the change deletes it', () => {
  const r = judged((dir) => {
    const blob = git(dir, 'rev-parse', 'main:lint-ratchet.json').trim();
    git(dir, 'rm', '-q', 'lint-ratchet.json');
    rmSync(join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  });
  assert.equal(r.code, 1, r.all);
  assert.match(r.row.detail, /lint-ratchet\.json could not be read/);
});

test("another directory's higher counts cannot be borrowed by linking it to this one", () => {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'lint-ratchet.json': { r: 1 }, 'examples/lint-ratchet.json': { r: 100 } });
  git(dir, 'checkout', '-q', '-b', 'topic');
  rmSync(join(dir, 'examples'), { recursive: true });
  symlinkSync('.', join(dir, 'examples'));
  write(dir, 'lint-ratchet.json', { r: 50 });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'borrow');
  const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /r 1 -> 50/);
});

test('a directory link cannot bring a gone path back into the bar', () => {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'eslint-suppressions.json': { 'old/a.ts': { 'no-let': { count: 5 } } } });
  git(dir, 'checkout', '-q', '-b', 'topic');
  symlinkSync('src', join(dir, 'old'));
  write(dir, 'eslint-suppressions.json', { 'src/b.ts': { 'no-let': { count: 5 } } });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'revive');
  const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /no-let 0 -> 5/);
});

test('an entry reached through a directory link is refused by name, not reported as a rise', () => {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'eslint-suppressions.json': { 'old/a.ts': { 'no-let': { count: 2 } } } });
  symlinkSync('src', join(dir, 'old'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'link');
  git(dir, 'checkout', '-q', '-b', 'topic');
  const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /names old\/a\.ts through a directory link/);
  assert.doesNotMatch(r.all, /was raised/);
});

test('files that cannot be listed do not hide a deleted baseline, or invent a row for none', () => {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'eslint-suppressions.json': suppressions });
  rmSync(join(dir, 'eslint-suppressions.json'));
  write(dir, '.git/index', 'broken');
  const gone = run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  assert.equal(gone.code, 1, gone.all);
  assert.match(gone.all, /eslint-suppressions\.json was deleted/);
  const none = makeRepo({ 'package.json': TS_FULL, ...SOURCES });
  write(none, '.git/index', 'broken');
  const bare = run(none, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  assert.doesNotMatch(bare.all, /could not be listed/);
});

// The repository's own commands run before the ratchet step, and in CI its install scripts run before the check.

/** Tools whose `npm run lint` also runs `script`, as a pull request's own lint script could. */
function rewritingTools(script) {
  const { bin } = makeTools(ALL);
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\ncase "$*" in *run*lint*) ${script} ;; esac\nexit 0\n`);
  return bin;
}

/** A branch that commits `change` on a base recording `files`, checked with its lint step ahead of the ratchet. */
function hidden(change, script, files = { 'lint-ratchet.json': counts, 'eslint-suppressions.json': suppressions }) {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, ...files });
  git(dir, 'checkout', '-q', '-b', 'topic');
  change(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'raise', '--allow-empty');
  const r = run(dir, ['--base', 'main', '--only', 'lint,ratchet', '--json', '--enforce'], { bin: rewritingTools(script) });
  return { code: r.code, row: JSON.parse(r.out).steps.find((x) => x.step === 'ratchet'), all: r.all };
}

const raisedCounts = (dir) => write(dir, 'lint-ratchet.json', { 'ast-grep/comment-banner': 50 });
const raisedSuppression = (dir) => write(dir, 'eslint-suppressions.json', { 'src/b.ts': { 'no-let': { count: 50 } } });

for (const [name, change, script, said] of [
  ['a command restores the counts', raisedCounts, 'git show main:lint-ratchet.json > lint-ratchet.json', /ast-grep\/comment-banner 2 -> 50/],
  ['a command restores the suppressions', raisedSuppression, 'git show main:eslint-suppressions.json > eslint-suppressions.json', /no-let 2 -> 50/],
  ['a command removes the suppressed file', raisedSuppression, 'rm src/b.ts', /no-let 2 -> 50/],
  ['a command moves the base branch', raisedCounts, 'git branch -f main HEAD', /ast-grep\/comment-banner 2 -> 50/],
]) {
  test(`a raised baseline stays raised when ${name}`, () => {
    const r = hidden(change, script);
    assert.equal(r.code, 1, r.all);
    assert.equal(r.row.status, 'fail', r.all);
    assert.match(r.row.detail, said);
  });
}

test("one language's command cannot rewrite another's baseline before it is judged", () => {
  const r = hidden(
    (dir) => write(dir, 'ratchet-baseline.json', { E501: 50 }),
    'git show main:ratchet-baseline.json > ratchet-baseline.json',
    { 'pyproject.toml': '', 'ratchet-baseline.json': { E501: 2 } },
  );
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /ratchet-baseline\.json was raised: E501 2 -> 50/);
});

/** A branch that commits `change`; `before` then alters the working tree, as an install script would, and the check runs. */
function rewritten(change, before, files = { 'lint-ratchet.json': counts, 'eslint-suppressions.json': suppressions }) {
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, ...files });
  git(dir, 'checkout', '-q', '-b', 'topic');
  change(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'raise');
  before(dir);
  const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  return { code: r.code, all: r.all };
}

const restore = (file) => (dir) => git(dir, 'checkout', '-q', 'main', '--', file);

test('the copy committed at HEAD is judged, whatever the working tree says by then', () => {
  for (const [change, before, said] of [
    [raisedCounts, restore('lint-ratchet.json'), /2 -> 50 \(as committed at HEAD\)/],
    [raisedSuppression, restore('eslint-suppressions.json'), /no-let 2 -> 50 \(as committed at HEAD\)/],
    [raisedSuppression, (dir) => rmSync(join(dir, 'src/b.ts')), /no-let 2 -> 50/],
    [(dir) => rmSync(join(dir, 'lint-ratchet.json')), restore('lint-ratchet.json'), /lint-ratchet\.json was deleted.*at HEAD/],
    [(dir) => write(dir, 'lint-ratchet.json', '{'), restore('lint-ratchet.json'), /is not an object.*at HEAD/],
  ]) {
    const r = rewritten(change, before);
    assert.equal(r.code, 1, r.all);
    assert.match(r.all, said);
  }
});

test('a baseline committed as a link is refused, even when a regular file has replaced it since', () => {
  for (const [file, extra] of [['lint-ratchet.json', {}], ['ratchet-baseline.json', { 'pyproject.toml': '' }]]) {
    const r = rewritten(
      (dir) => {
        rmSync(join(dir, file));
        // A target that reads as an empty baseline, were the link's own text taken for the contents.
        symlinkSync('{}', join(dir, file));
      },
      (dir) => {
        rmSync(join(dir, file));
        write(dir, file, { a: 1 });
      },
      { ...extra, [file]: { a: 1 } },
    );
    assert.equal(r.code, 1, r.all);
    assert.match(r.all, /must be a regular file, not a link \(as committed at HEAD\)/);
  }
});

test('an uncommitted raise still fails, and a committed one until its fix is committed', () => {
  const dir = makeRepo({ 'package.json': TS_FULL, 'lint-ratchet.json': counts });
  git(dir, 'checkout', '-q', '-b', 'topic');
  const check = () => run(dir, ['--base', 'main', '--only', 'ratchet', '--enforce'], { bin: makeTools(ALL).bin });
  write(dir, 'lint-ratchet.json', { 'ast-grep/comment-banner': 3 });
  assert.equal(check().code, 1);
  git(dir, 'commit', '-qam', 'raise');
  write(dir, 'lint-ratchet.json', counts);
  assert.equal(check().code, 1);
  git(dir, 'commit', '-qam', 'fix');
  const fixed = check();
  assert.equal(fixed.code, 0, fixed.all);
});

// A file a command generates exists only after it has run: the debt is judged again then.
const GENERATED = {
  '.gitignore': 'generated/\n',
  'eslint-suppressions.json': { 'generated/a.ts': { 'no-let': { count: 2 } } },
};
const GENERATE = "mkdir -p generated && echo 'export {};' > generated/a.ts";
const raisedGenerated = (dir) => write(dir, 'eslint-suppressions.json', { 'generated/a.ts': { 'no-let': { count: 3 } } });

for (const [name, script] of [
  ['a command generates its file', GENERATE],
  [
    'the command also restores the counts and commits over HEAD',
    `${GENERATE} && git show main:eslint-suppressions.json > eslint-suppressions.json && git -c user.name=t -c user.email=t@t commit -qam restore`,
  ],
]) {
  test(`a raised suppression is counted when ${name}`, () => {
    const r = hidden(raisedGenerated, script, GENERATED);
    assert.equal(r.code, 1, r.all);
    assert.match(r.row.detail, /no-let 2 -> 3/);
  });
}

test('a generated file with unchanged counts still passes', () => {
  const r = hidden(() => {}, GENERATE, GENERATED);
  assert.equal(r.code, 0, r.all);
  assert.equal(r.row.status, 'pass', r.all);
});

test('a committed copy above a count the base has since lowered is warned, whatever the working tree says', () => {
  const dir = makeRepo({ 'package.json': TS_FULL, 'lint-ratchet.json': counts });
  git(dir, 'checkout', '-q', '-b', 'topic');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'lint-ratchet.json', {});
  git(dir, 'commit', '-qam', 'lower');
  git(dir, 'checkout', '-q', 'topic');
  write(dir, 'lint-ratchet.json', {});
  const r = run(dir, ['--base', 'main', '--only', 'ratchet', '--json', '--enforce'], { bin: makeTools(ALL).bin });
  const row = JSON.parse(r.out).steps.find((x) => x.step === 'ratchet');
  assert.equal(row.status, 'warn', r.all);
  assert.match(row.detail, /main has since lowered lint-ratchet\.json/);
});

// What a command does to Git itself must not change what the second judgement reads.
const RESTORE = 'git show main:eslint-suppressions.json > eslint-suppressions.json';

for (const [name, script] of [
  ['adds the generated file to the index', `${GENERATE} && echo '{}' > eslint-suppressions.json && git add -f generated/a.ts`],
  [
    'replaces the committed object with the old one',
    `${GENERATE} && ${RESTORE} && git replace -f "$(git rev-parse HEAD:eslint-suppressions.json)" "$(git rev-parse main:eslint-suppressions.json)"`,
  ],
]) {
  test(`a raised suppression stays raised when a command ${name}`, () => {
    const r = hidden(raisedGenerated, script, GENERATED);
    assert.equal(r.code, 1, r.all);
    assert.match(r.row.detail, /no-let 2 -> 3/);
  });
}

// Python, Rust and Go: the ratchet command reads only the working tree's copy, so the committed one is read here.
for (const [language, manifest] of [['python', 'pyproject.toml'], ['rust', 'Cargo.toml'], ['go', 'go.mod']]) {
  test(`a first ${language} baseline that cannot be read is not adopted from HEAD`, () => {
    for (const committed of ['{', '[]', '{"r":-1}', '{"r":"2"}']) {
      const r = rewritten(
        (dir) => write(dir, 'ratchet-baseline.json', committed),
        (dir) => write(dir, 'ratchet-baseline.json', {}),
        { [manifest]: '' },
      );
      assert.equal(r.code, 1, `${committed}\n${r.all}`);
      assert.match(r.all, /ratchet-baseline\.json is not an object of rule to count \(as committed at HEAD\)/);
    }
    const good = rewritten((dir) => write(dir, 'ratchet-baseline.json', { r: 2 }), () => {}, { [manifest]: '' });
    assert.doesNotMatch(good.all, /is not an object/);
    // Accepted here, so the run goes on to plan the command (this bare install has none).
    assert.match(good.all, /commands\.toml/);
  });
}

// The copies taken before the commands are judged once the commands have run, when generated files exist.
test('an allowance moved off a generated file is not a raise once the file is made', () => {
  const r = hidden((dir) => write(dir, 'eslint-suppressions.json', { 'src/a.ts': { 'no-let': { count: 2 } } }), GENERATE, GENERATED);
  assert.equal(r.code, 0, r.all);
  assert.equal(r.row.status, 'pass', r.all);
});

test('a file that was there before the commands still counts when a command removes it', () => {
  const made = (dir) => {
    raisedGenerated(dir);
    // Ignored, so in no commit: only the look taken before the commands can say it was there.
    write(dir, 'generated/a.ts', 'export {};\n');
  };
  const r = hidden(made, `rm generated/a.ts && ${RESTORE}`, GENERATED);
  assert.equal(r.code, 1, r.all);
  assert.match(r.row.detail, /no-let 2 -> 3/);
});

test("a command cannot revive a deleted file's allowance by creating it again", () => {
  // Deleted on the base without pruning: the entry stays behind, and another file must not take it over.
  const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'eslint-suppressions.json': suppressions });
  git(dir, 'rm', '-q', 'src/a.ts');
  git(dir, 'commit', '-qm', 'delete, not pruned');
  git(dir, 'checkout', '-q', '-b', 'topic');
  write(dir, 'eslint-suppressions.json', { 'src/b.ts': { 'no-let': { count: 2 } } });
  git(dir, 'commit', '-qam', 'take over the allowance');
  const bin = rewritingTools("echo 'export {};' > src/a.ts");
  const r = run(dir, ['--base', 'main', '--only', 'lint,ratchet', '--enforce'], { bin });
  assert.equal(r.code, 1, r.all);
  assert.match(r.all, /no-let 0 -> 2/);
});

test('a command cannot move a base that shares no history with the branch', () => {
  const dir = makeRepo({ 'package.json': TS_FULL, 'lint-ratchet.json': counts });
  git(dir, 'checkout', '-q', '--orphan', 'topic');
  write(dir, 'lint-ratchet.json', { 'ast-grep/comment-banner': 50 });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'raise');
  const r = run(dir, ['--base', 'main', '--only', 'lint,ratchet', '--enforce'], { bin: rewritingTools('git branch -f main HEAD') });
  // Exit 2: --enforce, and nothing to compare with. The raise is still reported.
  assert.equal(r.code, 2, r.all);
  assert.match(r.all, /2 -> 50/);
});

test("a command cannot silence the warning that the base has since lowered a count", () => {
  const dir = makeRepo({ 'package.json': TS_FULL, 'lint-ratchet.json': counts });
  git(dir, 'checkout', '-q', '-b', 'topic');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'lint-ratchet.json', {});
  git(dir, 'commit', '-qam', 'lower');
  git(dir, 'checkout', '-q', 'topic');
  const bin = rewritingTools('git branch -f main HEAD');
  const r = run(dir, ['--base', 'main', '--only', 'lint,ratchet', '--enforce'], { bin });
  assert.match(r.all, /main has since lowered lint-ratchet\.json/);
});

// Only the base's ignore rules say which files are generated: the branch's own would let it choose.
for (const rules of ['.gitignore', 'src/.gitignore']) {
  test(`a ${rules} the branch adds cannot let a command revive a deleted file's allowance`, () => {
    const dir = makeRepo({ 'package.json': TS_FULL, ...SOURCES, 'eslint-suppressions.json': suppressions });
    git(dir, 'rm', '-q', 'src/a.ts');
    git(dir, 'commit', '-qm', 'delete, not pruned');
    git(dir, 'checkout', '-q', '-b', 'topic');
    write(dir, rules, 'a.ts\n');
    write(dir, 'eslint-suppressions.json', { 'src/b.ts': { 'no-let': { count: 2 } } });
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'ignore it and take over the allowance');
    const bin = rewritingTools("mkdir -p src && echo 'export {};' > src/a.ts");
    const r = run(dir, ['--base', 'main', '--only', 'lint,ratchet', '--enforce'], { bin });
    assert.equal(r.code, 1, r.all);
    assert.match(r.all, /no-let 0 -> 2/);
  });
}

// A key git refuses to judge must cost only itself, not every other file's answer.
for (const [name, key, link] of [
  ['reaches outside the repository', '../outside.ts', null],
  ['is empty', '', null],
  ['crosses a directory link', 'old/missing.ts', 'old'],
]) {
  test(`a stale entry that ${name} does not stop generated files counting`, () => {
    const stale = { [key]: { 'no-let': { count: 0 } } };
    const dir = makeRepo({
      'package.json': TS_FULL,
      ...SOURCES,
      ...GENERATED,
      'eslint-suppressions.json': { 'generated/a.ts': { 'no-let': { count: 2 } }, ...stale },
    });
    if (link) {
      symlinkSync('src', join(dir, link));
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'link');
    }
    git(dir, 'checkout', '-q', '-b', 'topic');
    write(dir, 'eslint-suppressions.json', { 'src/a.ts': { 'no-let': { count: 2 } } });
    git(dir, 'commit', '-qam', 'move the allowance');
    const r = run(dir, ['--base', 'main', '--only', 'lint,ratchet', '--enforce'], { bin: rewritingTools(GENERATE) });
    assert.equal(r.code, 0, r.all);
  });
}

// The base's rules are found where the base had them.
for (const [name, root, moved] of [
  ['in a subdirectory', 'app', false],
  ['that has moved', 'app', true],
]) {
  test(`a generated file counts for a project ${name}`, () => {
    const dir = makeRepo({
      [`${root}/.github/quality.json`]: { version: 1 },
      [`${root}/package.json`]: TS_FULL,
      [`${root}/src/a.ts`]: 'export {};\n',
      [`${root}/.gitignore`]: 'generated/\n',
      [`${root}/eslint-suppressions.json`]: { 'generated/a.ts': { 'no-let': { count: 2 } } },
    });
    git(dir, 'checkout', '-q', '-b', 'topic');
    const at = moved ? 'moved' : root;
    if (moved) {
      git(dir, 'mv', root, at);
      symlinkSync(at, join(dir, root));
    }
    write(dir, `${at}/eslint-suppressions.json`, { 'src/a.ts': { 'no-let': { count: 2 } } });
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'move the allowance');
    const r = run(join(dir, at), ['--base', 'main', '--only', 'lint,ratchet', '--enforce'], { bin: rewritingTools(GENERATE) });
    assert.equal(r.code, 0, r.all);
  });
}
