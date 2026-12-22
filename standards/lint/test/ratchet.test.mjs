import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { exec, makeLintProject, readJson, run, write } from './helpers.mjs';

const counts = (dir) =>
  exec(process.execPath, [join(dir, 'standards', 'lint', 'counts.mjs')], { cwd: dir });

/** The collector piped into the shared ratchet script, as the package script does it. */
const ratchet = (dir, ...args) => {
  const measured = counts(dir);
  assert.equal(measured.status, 0, measured.out);
  return exec(
    'python3',
    [
      '-I',
      join(dir, 'standards', 'lint', 'ratchet.py'),
      '--format',
      'counts',
      '--baseline',
      'lint-ratchet.json',
      ...args,
    ],
    { cwd: dir, input: measured.stdout },
  );
};
const baselineOf = (dir) => readJson(join(dir, 'lint-ratchet.json'));
const MARKER = { 'src/marker.ts': '// TODO: later\nexport const marker = 1;\n' };

test('counts runs the real tools and counts findings per rule', () => {
  const dir = makeLintProject({
    ...MARKER,
    'src/magic.ts': 'export const withTax = (price: number): number => price * 1.23;\n',
    'src/a/index.ts':
      "import { b } from '../b/index.ts';\nexport const a = (): number => b() + 1;\n",
    'src/b/index.ts':
      "import { a } from '../a/index.ts';\nexport const b = (): number => a() + 1;\n",
  });
  const result = counts(dir);
  assert.equal(result.status, 0, result.out);
  const found = JSON.parse(result.stdout);
  assert.equal(found['ast-grep/comment-markers'], 1);
  assert.equal(found['biome/lint/style/noMagicNumbers'], 1);
  assert.ok(found['depcruise/no-circular'] >= 1, JSON.stringify(found));
});

test('a clean repository counts nothing', () => {
  assert.deepEqual(JSON.parse(counts(makeLintProject()).stdout), {});
});

test('findings in vendored standards, fixtures and generated folders are not counted', () => {
  const dir = makeLintProject({
    'standards/typescript/example.ts': '// TODO: not ours\nexport const a = 1;\n',
    'src/fixtures/sample.ts': '// TODO: sample\nexport const a = 1;\n',
    'dist/out.js': '// TODO: built\n',
    'build/out.js': '// TODO: built\n',
    'reports/out.js': '// TODO: built\n',
  });
  assert.equal(JSON.parse(counts(dir).stdout)['ast-grep/comment-markers'], undefined);
});

test('a syntax error leaves the baseline alone', () => {
  const dir = makeLintProject(MARKER);
  ratchet(dir, '--update', '--init');
  const before = readFileSync(join(dir, 'lint-ratchet.json'), 'utf8');
  write(dir, { 'src/marker.ts': 'export const = ;\n' });
  const result = run('npm', ['run', '--silent', 'lint:ratchet:update'], { cwd: dir });
  assert.notEqual(result.status, 0, result.out);
  assert.equal(readFileSync(join(dir, 'lint-ratchet.json'), 'utf8'), before);
});

test('a tool that cannot run fails the pipe instead of counting nothing', () => {
  const dir = makeLintProject();
  writeFileSync(join(dir, 'lint-ratchet.json'), '{}\n');
  unlinkSync(join(dir, 'node_modules'));
  const counted = counts(dir);
  assert.equal(counted.status, 2, counted.out);
  assert.match(counted.stderr, /could not run ast-grep: .*ENOENT/);
  // The ratchet is the last command of the pipe, so its status is the one the shell reports.
  const piped = exec(
    'sh',
    [
      '-c',
      'node standards/lint/counts.mjs | python3 -I standards/lint/ratchet.py --format counts --baseline lint-ratchet.json --update',
    ],
    { cwd: dir },
  );
  assert.equal(piped.status, 2, piped.out);
  assert.match(piped.stderr, /could not run ast-grep/);
  assert.match(piped.stderr, /ratchet: cannot read input/);
  assert.equal(readFileSync(join(dir, 'lint-ratchet.json'), 'utf8'), '{}\n');
});

test('with no baseline the ratchet asks for one; --init records what is there once', () => {
  const dir = makeLintProject(MARKER);
  assert.equal(ratchet(dir).status, 2);
  assert.equal(ratchet(dir, '--update', '--init').status, 0);
  assert.equal(baselineOf(dir)['ast-grep/comment-markers'], 1);
  assert.equal(ratchet(dir).status, 0);
});

test('a count that rises fails and names the rule', () => {
  const dir = makeLintProject(MARKER);
  ratchet(dir, '--update', '--init');
  write(dir, { 'src/more.ts': '// FIXME: also later\nexport const more = 1;\n' });
  const result = ratchet(dir);
  assert.equal(result.status, 1, result.out);
  assert.match(result.out, /ast-grep\/comment-markers/);
});

test('a count that falls passes and is locked in by --update', () => {
  const dir = makeLintProject({
    'src/marker.ts': '// TODO: later\n// FIXME: sooner\nexport const marker = 1;\n',
  });
  ratchet(dir, '--update', '--init');
  write(dir, { 'src/marker.ts': '// TODO: later\nexport const marker = 1;\n' });
  const fell = ratchet(dir);
  assert.equal(fell.status, 0, fell.out);
  assert.match(fell.out, /--update/);
  assert.equal(ratchet(dir, '--update').status, 0);
  assert.equal(baselineOf(dir)['ast-grep/comment-markers'], 1);
  write(dir, { 'src/marker.ts': 'export const marker = 1;\n' });
  ratchet(dir, '--update');
  assert.equal(baselineOf(dir)['ast-grep/comment-markers'], undefined);
});

test('--update refuses to raise a count and leaves the baseline alone', () => {
  const dir = makeLintProject(MARKER);
  ratchet(dir, '--update', '--init');
  const before = readFileSync(join(dir, 'lint-ratchet.json'), 'utf8');
  write(dir, { 'src/more.ts': '// FIXME: also later\nexport const more = 1;\n' });
  assert.equal(ratchet(dir, '--update').status, 1);
  assert.equal(readFileSync(join(dir, 'lint-ratchet.json'), 'utf8'), before);
});

test('a baseline that is not valid is a usage error, not a pass', () => {
  const dir = makeLintProject();
  writeFileSync(join(dir, 'lint-ratchet.json'), '[]');
  assert.equal(ratchet(dir).status, 2);
});
