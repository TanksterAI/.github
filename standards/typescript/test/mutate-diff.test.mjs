import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { copy, makeAdoptedNodeProject, run } from './helpers.mjs';

const git = (dir, ...args) =>
  run('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: dir,
  });

/** An adopted project with main committed (plus `extra` files) and a feature branch checked out. */
function branchedProject(extra = {}) {
  const dir = makeAdoptedNodeProject({
    'standards/typescript/mutate-diff.mjs': copy('mutate-diff.mjs'),
    ...extra,
  });
  git(dir, 'add', '.');
  assert.equal(git(dir, 'commit', '-q', '-m', 'chore: baseline').status, 0);
  git(dir, 'checkout', '-q', '-b', 'feature');
  return dir;
}

const print = (dir, ...args) =>
  run('node', ['standards/typescript/mutate-diff.mjs', '--base', 'main', '--print', ...args], {
    cwd: dir,
  });

test('lists only changed files that the stryker config mutates', () => {
  const dir = branchedProject();
  appendFileSync(join(dir, 'src', 'clamp.ts'), '// touched\n');
  appendFileSync(join(dir, 'test', 'clamp.test.ts'), '// touched\n');
  appendFileSync(join(dir, 'package.json'), '\n');
  const result = print(dir);
  assert.equal(result.status, 0, result.out);
  assert.equal(result.out.trim(), 'src/clamp.ts');
});

test('includes committed, uncommitted and new files', () => {
  const dir = branchedProject();
  appendFileSync(join(dir, 'src', 'clamp.ts'), '// committed\n');
  git(dir, 'commit', '-qam', 'feat: change');
  writeFileSync(join(dir, 'src', 'added.ts'), 'export const added = 1;\n');
  appendFileSync(join(dir, 'src', 'index.ts'), '// dirty\n');
  const result = print(dir);
  assert.deepEqual(result.out.trim().split(','), ['src/added.ts', 'src/clamp.ts', 'src/index.ts']);
});

test('prints nothing and succeeds when no mutable file changed', () => {
  const dir = branchedProject();
  appendFileSync(join(dir, 'README.md'), 'docs\n');
  const result = print(dir);
  assert.equal(result.status, 0, result.out);
  assert.equal(result.out.trim(), '');
});

test('--lines narrows each file to its changed line ranges', () => {
  const dir = branchedProject();
  const file = join(dir, 'src', 'clamp.ts');
  const before = readFileSync(file, 'utf8');
  const line = '  return Math.min(Math.max(value, min), max);';
  assert.ok(before.includes(line), 'the fixture line this test changes is still there');
  writeFileSync(file, before.replace(line, '  return Math.max(Math.min(value, max), min);'));
  appendFileSync(file, 'export const extra = 1;\n');
  const total = readFileSync(file, 'utf8').trimEnd().split('\n').length;
  const middle =
    readFileSync(file, 'utf8')
      .split('\n')
      .indexOf('  return Math.max(Math.min(value, max), min);') + 1;
  const result = print(dir, '--lines');
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(result.out.trim().split(','), [
    `src/clamp.ts:${middle}-${middle}`,
    `src/clamp.ts:${total}-${total}`,
  ]);
});

test('stops with a clear message where path.matchesGlob is missing', () => {
  const dir = branchedProject();
  const preload = join(dir, 'no-glob.mjs');
  writeFileSync(
    preload,
    'import path from "node:path";\nimport { syncBuiltinESMExports } from "node:module";\ndelete path.matchesGlob;\nsyncBuiltinESMExports();\n',
  );
  const result = run(
    process.execPath,
    ['--import', preload, 'standards/typescript/mutate-diff.mjs', '--print'],
    { cwd: dir },
  );
  assert.equal(result.status, 2, result.out);
  assert.match(result.out, /path\.matchesGlob/);
});

test('without --print it runs a diff-scoped, incremental Stryker run', () => {
  const dir = branchedProject();
  const file = join(dir, 'src', 'clamp.ts');
  writeFileSync(file, readFileSync(file, 'utf8').replace('Math.min(', 'Math.min(  '));
  const result = run('node', ['standards/typescript/mutate-diff.mjs', '--base', 'main'], {
    cwd: dir,
    timeout: 5 * 60_000,
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Mutation score/i);
  assert.match(result.out, /clamp\.ts/);
  assert.doesNotMatch(result.out, /index\.ts/);
});

test('without a change it skips Stryker and says so', () => {
  const dir = branchedProject();
  const result = run('node', ['standards/typescript/mutate-diff.mjs', '--base', 'main'], {
    cwd: dir,
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /no .*to mutate/i);
});

test('an unknown base ref is an error, not a silent full run', () => {
  const dir = branchedProject();
  const result = run(
    'node',
    ['standards/typescript/mutate-diff.mjs', '--base', 'does-not-exist', '--print'],
    {
      cwd: dir,
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.out, /does-not-exist/);
});

const script = 'standards/typescript/mutate-diff.mjs';

test('a non-ASCII file name is mutated, never silently skipped', () => {
  const dir = branchedProject();
  writeFileSync(join(dir, 'src', 'é.ts'), 'export const accent = 1;\n');
  const result = print(dir);
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(result.out.trim().split(','), ['src/é.ts']);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'feat: accent');
  assert.deepEqual(print(dir).out.trim().split(','), ['src/é.ts'], 'committed too');
});

test('a changed tracked non-ASCII file is listed with --lines too', () => {
  const dir = branchedProject();
  writeFileSync(join(dir, 'src', 'é.ts'), 'export const accent = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'chore: add accent');
  git(dir, 'checkout', '-q', '-b', 'next');
  appendFileSync(join(dir, 'src', 'é.ts'), 'export const more = 2;\n');
  const result = run('node', [script, '--base', 'feature', '--print', '--lines'], { cwd: dir });
  assert.equal(result.out.trim(), 'src/é.ts:2-2', result.out);
});

test('a renamed file is listed under its new name', () => {
  const dir = branchedProject();
  git(dir, 'mv', 'src/clamp.ts', 'src/renamed.ts');
  git(dir, 'commit', '-qm', 'refactor: rename');
  assert.equal(print(dir).out.trim(), 'src/renamed.ts');
});

test('a file whose only change is deleted lines is skipped with a printed reason under --lines', () => {
  const dir = branchedProject();
  const file = join(dir, 'src', 'clamp.ts');
  const lines = readFileSync(file, 'utf8').split('\n');
  writeFileSync(file, `${lines.slice(0, -3).join('\n')}\n`);
  const result = print(dir, '--lines');
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /src\/clamp\.ts/);
  assert.match(result.out, /only deletions/i);
});

test('a file whose only change is its mode is skipped with a printed reason under --lines', () => {
  const dir = branchedProject();
  chmodSync(join(dir, 'src', 'clamp.ts'), 0o755);
  assert.match(print(dir).out, /src\/clamp\.ts/, 'without --lines the file is still listed');
  const result = print(dir, '--lines');
  assert.equal(result.status, 0, result.out);
  assert.match(
    result.out,
    /skipping src\/clamp\.ts: no changed line to mutate \(a mode-only change\)/,
  );
});

test('a base ref that starts with a dash is refused before git sees it', () => {
  const dir = branchedProject();
  for (const base of ['--help', '-h', '--output=/tmp/x']) {
    const result = run('node', [script, '--base', base, '--print'], { cwd: dir });
    assert.equal(result.status, 2, `${base}: ${result.out}`);
    assert.match(result.out, /must not start with/i, base);
    assert.doesNotMatch(result.out, /usage:/i, base);
  }
});

test('it works from a subdirectory and resolves paths from the repository root', () => {
  const dir = branchedProject();
  appendFileSync(join(dir, 'src', 'clamp.ts'), '// tracked change\n');
  writeFileSync(join(dir, 'src', 'added.ts'), 'export const added = 1;\n');
  const result = run('node', [join(dir, script), '--base', 'main', '--print'], {
    cwd: join(dir, 'test'),
  });
  assert.equal(result.status, 0, result.out);
  assert.deepEqual(result.out.trim().split(','), ['src/added.ts', 'src/clamp.ts']);
});

test('a changed file with a comma in its name is refused loudly', () => {
  const dir = branchedProject();
  writeFileSync(join(dir, 'src', 'a,b.ts'), 'export const comma = 1;\n');
  const result = print(dir);
  assert.equal(result.status, 2, result.out);
  assert.match(result.out, /comma/i);
  assert.match(result.out, /a,b\.ts/);
});

test('it fails, not skips, when git cannot read the diff', () => {
  const dir = branchedProject();
  appendFileSync(join(dir, 'src', 'clamp.ts'), '// x\n');
  writeFileSync(join(dir, '.git', 'index'), 'not an index');
  const result = print(dir);
  assert.notEqual(result.status, 0, result.out);
  assert.doesNotMatch(result.out, /no changed source files/);
});

/** A PATH directory whose npx records a call instead of fetching anything. */
function npxTrap() {
  const bin = mkdtempSync(join(tmpdir(), 'npx-trap-'));
  const marker = join(bin, 'called');
  writeFileSync(join(bin, 'npx'), `#!/bin/sh\necho "$@" > "${marker}"\nexit 0\n`);
  chmodSync(join(bin, 'npx'), 0o755);
  return { bin, marker };
}

test('without a local Stryker it fails clearly and never lets npx fetch a package', () => {
  const dir = branchedProject();
  rmSync(join(dir, 'node_modules'));
  mkdirSync(join(dir, 'node_modules'));
  appendFileSync(join(dir, 'src', 'clamp.ts'), '// x\n');
  const { bin, marker } = npxTrap();
  const result = run('node', [script, '--base', 'main'], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(existsSync(marker), false, 'npx was called');
  assert.equal(result.status, 2, result.out);
  assert.match(result.out, /stryker is not installed/i);
});

test('with a local Stryker it never goes through npx', () => {
  const dir = branchedProject();
  appendFileSync(join(dir, 'src', 'clamp.ts'), '// x\n');
  const { bin, marker } = npxTrap();
  const result = run('node', [script, '--base', 'main', '--', '--help'], {
    cwd: dir,
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(existsSync(marker), false, `npx was called: ${result.out}`);
});

// Glob characters in a name are the trap: "[slug].ts" as a glob also selects "s.ts" and "l.ts".
const BRACKET = 'src/pages/[slug].ts';
const PAGE = 'export function slug(value: number): number {\n  return Math.max(value, 0);\n}\n';
const NEIGHBOURS = {
  'src/pages/s.ts': 'export const s = 1;\n',
  'src/pages/l.ts': 'export const l = 1;\n',
};
const SLUG_TEST = [
  'import { expect, it } from "vitest";',
  'import { slug } from "../src/pages/[slug].ts";',
  '',
  'it("keeps the slug", () => {',
  '  expect(slug(3)).toBe(3);',
  '  expect(slug(-2)).toBe(1);',
  '});',
  '',
].join('\n');

/** A branch that changes only the bracketed page; its look-alike neighbours are unchanged. */
function changedBracket() {
  const dir = branchedProject({ [BRACKET]: PAGE, ...NEIGHBOURS, 'test/slug.test.ts': SLUG_TEST });
  writeFileSync(join(dir, BRACKET), PAGE.replace('Math.max(value, 0)', 'Math.max(value, 1)'));
  return dir;
}

test('a bracketed file name is listed as a one-character-class glob that matches only it', () => {
  const dir = changedBracket();
  const result = print(dir);
  assert.equal(result.status, 0, result.out);
  assert.equal(result.out.trim(), 'src/pages/[[]slug[]].ts');
});

test('with --lines a bracketed file name keeps its line range in the same form', () => {
  const dir = changedBracket();
  const result = print(dir, '--lines');
  assert.equal(result.status, 0, result.out);
  assert.equal(result.out.trim(), 'src/pages/[[]slug[]].ts:2-2');
});

test('every glob character in a name is written as a class, not read as a pattern', () => {
  const dir = branchedProject({ 'src/fn(a)*?.ts': 'export const fn = 1;\n' });
  writeFileSync(join(dir, 'src', 'fn(a)*?.ts'), 'export const fn = 2;\n');
  const result = print(dir);
  assert.equal(result.status, 0, result.out);
  assert.equal(result.out.trim(), 'src/fn[(]a[)][*][?].ts');
});

test('a real run mutates only the bracketed file, not its look-alike neighbours', () => {
  const dir = changedBracket();
  const result = run('node', ['standards/typescript/mutate-diff.mjs', '--base', 'main'], {
    cwd: dir,
    timeout: 5 * 60_000,
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Found 1 of \d+ file\(s\) to be mutated/, result.out);
  assert.doesNotMatch(result.out, /Glob pattern .* did not result in any files/, result.out);
});

test('with --lines a real run mutates only the changed lines of the bracketed file', () => {
  const dir = changedBracket();
  const result = run(
    'node',
    ['standards/typescript/mutate-diff.mjs', '--base', 'main', '--lines'],
    { cwd: dir, timeout: 5 * 60_000 },
  );
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Found 1 of \d+ file\(s\) to be mutated/, result.out);
});

test('a file name Stryker cannot take literally is refused, never dropped', () => {
  const dir = branchedProject();
  writeFileSync(join(dir, 'src', 'odd:1-2.ts'), 'export const odd = 1;\n');
  const result = print(dir);
  assert.equal(result.status, 2, result.out);
  assert.match(result.out, /odd:1-2\.ts/);
});

test('a file name with spaces and pass-through arguments reach Stryker unchanged', () => {
  const dir = branchedProject({
    'src/my file.ts': 'export const spaced = (value: number): number => value * 2;\n',
    'test/my file.test.ts': [
      'import { expect, it } from "vitest";',
      'import { spaced } from "../src/my file.ts";',
      '',
      'it("doubles", () => {',
      '  expect(spaced(4)).toBe(8);',
      '});',
      '',
    ].join('\n'),
  });
  writeFileSync(
    join(dir, 'src', 'my file.ts'),
    'export const spaced = (value: number): number => value * 2;\n// touched\n',
  );
  const result = run(
    'node',
    [
      'standards/typescript/mutate-diff.mjs',
      '--base',
      'main',
      '--',
      '--incrementalFile',
      'my incremental.json',
    ],
    { cwd: dir, timeout: 5 * 60_000 },
  );
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /my file\.ts/);
  assert.match(result.out, /Mutation score/i);
  assert.ok(
    existsSync(join(dir, 'my incremental.json')),
    'the spaced pass-through argument was used',
  );
});
