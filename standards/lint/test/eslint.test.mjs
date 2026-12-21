import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bin, eslint, exec, makeLintProject, write } from './helpers.mjs';

/** Untyped rules run in the fast tier. Each case: a rule id, a bad file and a good one. */
const untyped = [
  {
    rule: 'functional/no-let',
    bad: 'export const count = (): number => {\n  let total = 0;\n  total = 5;\n  return total;\n};\n',
    good: 'export const count = (): number => 5;\n',
  },
  {
    rule: 'functional/no-loop-statements',
    bad: 'export const sum = (items: readonly number[]): number => {\n  const parts: number[] = [];\n  for (const item of items) {\n    parts.push(item);\n  }\n  return parts.length;\n};\n',
    good: 'export const sum = (items: readonly number[]): number => items.length;\n',
  },
  {
    rule: '@typescript-eslint/ban-ts-comment',
    bad: "// @ts-ignore\nexport const wrong: number = 'x';\n",
    good: "// @ts-expect-error the value is wrong on purpose for the example\nexport const wrong: number = 'x';\n",
  },
  {
    rule: '@typescript-eslint/ban-ts-comment',
    bad: "// @ts-expect-error\nexport const wrong: number = 'x';\n",
    good: "// @ts-expect-error the value is wrong on purpose for the example\nexport const wrong: number = 'x';\n",
  },
  {
    rule: 'sonarjs/no-commented-code',
    bad: 'export const a = 1;\n// const old = compute(1);\nexport const b = 2;\n',
    good: 'export const a = 1;\n// The old computation was removed because it double counted.\nexport const b = 2;\n',
  },
  {
    rule: 'sonarjs/no-duplicate-string',
    bad: "export const names = ['the same long string', 'the same long string', 'the same long string'];\n",
    good: "const LABEL = 'the same long string';\nexport const names = [LABEL, LABEL, LABEL];\n",
  },
  {
    rule: 'eslint-comments/require-description',
    bad: '// eslint-disable-next-line sonarjs/no-commented-code\n// const old = compute(1);\nexport const a = 1;\n',
    good: '// eslint-disable-next-line sonarjs/no-commented-code -- the example shows the old call on purpose\n// const old = compute(1);\nexport const a = 1;\n',
  },
  {
    rule: 'house/ticket-id-beside-standard',
    bad: '// The key is RSA-2048, rotated as ABC-123 asked.\nexport const a = 1;\n',
    good: '// The key is RSA-2048 and the digest is SHA-256.\nexport const a = 1;\n',
  },
  {
    rule: 'house/ticket-id-beside-standard',
    bad: '/* TLS-1.2 only, see RSA-1234. */\nexport const a = 1;\n',
    good: '/* TLS-1.2 only. */\nexport const a = 1;\n',
  },
];

for (const { rule, bad, good } of untyped) {
  test(`untyped tier: ${rule} fires on bad code and stays quiet on good code`, () => {
    const dir = makeLintProject({ 'src/case.ts': bad });
    const flagged = eslint(dir, ['src/case.ts']);
    assert.ok(flagged.rules.has(rule), `${rule} missing in ${[...flagged.rules].join()}`);
    write(dir, { 'src/case.ts': good });
    const clean = eslint(dir, ['src/case.ts']);
    assert.ok(!clean.rules.has(rule), clean.messages.map((message) => message.message).join('\n'));
  });
}

const typed = [
  {
    rule: '@typescript-eslint/switch-exhaustiveness-check',
    bad: "type Mode = 'a' | 'b';\nexport const pick = (mode: Mode): number => {\n  switch (mode) {\n    case 'a':\n      return 1;\n  }\n  return 0;\n};\n",
    good: "type Mode = 'a' | 'b';\nexport const pick = (mode: Mode): number => {\n  switch (mode) {\n    case 'a':\n      return 1;\n    case 'b':\n      return 2;\n  }\n};\n",
  },
  {
    rule: '@typescript-eslint/no-unnecessary-condition',
    bad: "export const label = (text: string): string => (text ? 'set' : 'empty') && text;\nexport const always = (n: number): number => (n ?? 1);\n",
    good: "export const label = (text: string | undefined): string => (text ? 'set' : 'empty');\n",
  },
  {
    rule: '@typescript-eslint/no-unsafe-type-assertion',
    bad: "export const parsed = JSON.parse('1') as number;\n",
    good: "export const parsed = Number(JSON.parse('1'));\n",
  },
  {
    rule: 'functional/immutable-data',
    bad: 'export const build = (): number[] => {\n  const items: number[] = [];\n  items.push(1);\n  return items;\n};\n',
    good: 'export const build = (): readonly number[] => [1];\n',
  },
  {
    rule: 'functional/no-mixed-types',
    bad: 'export type Mixed = { name: string; run(): void };\n',
    good: 'export type Data = { name: string };\nexport type Behaviour = { run(): void };\n',
  },
];

for (const { rule, bad, good } of typed) {
  test(`typed tier: ${rule} fires on bad code and stays quiet on good code`, () => {
    const dir = makeLintProject({ 'src/case.ts': bad });
    const flagged = eslint(dir, ['src/case.ts'], { typed: true });
    assert.ok(flagged.rules.has(rule), `${rule} missing in ${[...flagged.rules].join()}`);
    write(dir, { 'src/case.ts': good });
    const clean = eslint(dir, ['src/case.ts'], { typed: true });
    assert.ok(!clean.rules.has(rule), clean.messages.map((message) => message.message).join('\n'));
  });
}

test('the clean repository passes both tiers', () => {
  const dir = makeLintProject();
  assert.deepEqual(eslint(dir, ['.']).messages, []);
  assert.deepEqual(eslint(dir, ['.'], { typed: true }).messages, []);
});

test('the fast tier needs no type information, so it stays fast', () => {
  const dir = makeLintProject();
  const config = exec(bin('eslint'), ['--print-config', 'src/index.ts'], { cwd: dir });
  assert.equal(config.status, 0, config.out);
  const printed = JSON.parse(config.stdout);
  assert.equal(printed.languageOptions.parserOptions.projectService, undefined);
  for (const typedRule of typed.map((entry) => entry.rule)) {
    assert.equal(printed.rules[typedRule], undefined, `${typedRule} is not in the fast tier`);
  }
});

test('the typed tier is the fast tier plus the type-aware rules', () => {
  const dir = makeLintProject();
  const config = exec(
    bin('eslint'),
    ['--config', 'eslint.typed.config.mjs', '--print-config', 'src/index.ts'],
    { cwd: dir },
  );
  const printed = JSON.parse(config.stdout);
  for (const rule of [...untyped, ...typed].map((entry) => entry.rule)) {
    assert.ok(printed.rules[rule], `${rule} is in the typed tier`);
  }
  assert.ok(printed.languageOptions.parserOptions.projectService);
});

test('an unused disable directive is reported where every rule runs', () => {
  const dir = makeLintProject({
    'src/unused.ts':
      '// eslint-disable-next-line functional/no-let -- nothing here needs it\nexport const a = 1;\n',
  });
  const result = eslint(dir, ['src/unused.ts'], { typed: true });
  assert.ok(
    result.messages.some((message) => /Unused eslint-disable/.test(message.message)),
    JSON.stringify(result.messages),
  );
});

test('a directive for a type-aware rule is not called unused by the fast tier', () => {
  const dir = makeLintProject({
    'src/typed-directive.ts':
      "export const label = (text: string): string =>\n  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- the input is untrusted at runtime\n  text === undefined ? 'a' : 'b';\n",
  });
  assert.deepEqual(eslint(dir, ['src/typed-directive.ts']).messages, []);
  assert.deepEqual(eslint(dir, ['src/typed-directive.ts'], { typed: true }).messages, []);
});

test('tests may use let and loops; the other rules still apply to them', () => {
  const dir = makeLintProject({
    'test/loop.test.ts':
      "import { expect, it } from 'vitest';\n\nit('loops', () => {\n  let total = 0;\n  for (const n of [1, 2]) {\n    total += n;\n  }\n  expect(total).toBe(3);\n});\n",
  });
  const result = eslint(dir, ['test/loop.test.ts']);
  assert.ok(!result.rules.has('functional/no-let'));
  assert.ok(!result.rules.has('functional/no-loop-statements'));
});

test('a baseline suppresses what exists and fails on anything new', () => {
  const dir = makeLintProject({ 'src/legacy.ts': 'export let legacy = 1;\nlegacy = 2;\n' });
  assert.notEqual(eslint(dir, ['src/legacy.ts']).status, 0);
  const baseline = exec(
    bin('eslint'),
    ['--config', 'eslint.typed.config.mjs', '--suppress-all', 'src/legacy.ts'],
    { cwd: dir },
  );
  assert.equal(baseline.status, 0, baseline.out);
  assert.ok(existsSync(join(dir, 'eslint-suppressions.json')));
  assert.equal(
    eslint(dir, ['src/legacy.ts'], { extra: ['--pass-on-unpruned-suppressions'] }).status,
    0,
  );
  write(dir, { 'src/legacy.ts': 'export let legacy = 1;\nlegacy = 2;\nexport let extra = 3;\n' });
  assert.notEqual(
    eslint(dir, ['src/legacy.ts'], { extra: ['--pass-on-unpruned-suppressions'] }).status,
    0,
  );
});

test('pruning removes suppressions that no longer match', () => {
  const dir = makeLintProject({ 'src/legacy.ts': 'export let legacy = 1;\nlegacy = 2;\n' });
  exec(bin('eslint'), ['--config', 'eslint.typed.config.mjs', '--suppress-all', 'src/legacy.ts'], {
    cwd: dir,
  });
  write(dir, { 'src/legacy.ts': 'export const legacy = 1;\n' });
  const pruned = exec(
    bin('eslint'),
    ['--config', 'eslint.typed.config.mjs', '--prune-suppressions', 'src/legacy.ts'],
    { cwd: dir },
  );
  assert.equal(pruned.status, 0, pruned.out);
  const remaining = JSON.parse(readFileSync(join(dir, 'eslint-suppressions.json'), 'utf8'));
  assert.deepEqual(remaining, {});
});

test('vendored standards and generated folders are not linted', () => {
  const dir = makeLintProject({ 'dist/out.ts': 'export let bad = 1;\nbad = 2;\n' });
  const result = eslint(dir, ['.']);
  assert.deepEqual(
    result.messages.filter((message) => /standards|dist/.test(message.file)),
    [],
  );
});
