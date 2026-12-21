import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { bin, eslint, exec, makeLintProject, write } from './helpers.mjs';

/** Untyped rules run in the fast tier. Each case: a rule id, a bad file and a good one. */
const untyped = [
  {
    rule: 'functional/no-let',
    bad: 'export const count = (): number => {\n  let total = 0;\n  total = 5;\n  return total;\n};\n',
    good: 'export const count = (): number => 5;\n',
  },
  {
    rule: '@typescript-eslint/ban-ts-comment',
    bad: '// @ts-nocheck the whole file came from a vendor\nexport const a = 1;\n',
    good: '// This file came from a vendor.\nexport const a = 1;\n',
  },
  {
    rule: '@typescript-eslint/ban-ts-comment',
    bad: "// @ts-expect-error too short\nexport const wrong: number = 'x';\n",
    good: "// @ts-expect-error the value is wrong on purpose for the example\nexport const wrong: number = 'x';\n",
  },
  {
    rule: 'eslint-comments/no-unlimited-disable',
    bad: '/* eslint-disable -- the whole file came from a vendor */\nexport let a = 1;\na = 2;\n',
    good: '/* eslint-disable functional/no-let -- the whole file came from a vendor */\nexport let a = 1;\na = 2;\n',
  },
  ...[
    'for (let at = 0; at < 9; at += 1) run(at);',
    'for (const key in table) run(key);',
    'while (run(1)) run(2);',
    'do run(1); while (run(2));',
  ].map((loop) => ({
    rule: 'house/for-of-only',
    bad: `${loop}\n`,
    good: 'for (const item of items) run(item);\nfor await (const item of items) run(item);\n',
  })),
  ...[
    '// ast-grep-ignore',
    '/* ast-grep-ignore */',
    '// kept for now, ast-grep-ignore',
    '// ast-grep-ignore: no-double-assertion',
    '// ast-grep-ignore: no-double-assertion -- x',
    '// ast-grep-ignore no-double-assertion -- the vendor type is wrong upstream',
    '// eslint-disable-next-line functional/no-let -- .',
    '/* eslint-disable functional/no-let -- because */',
    '// biome-ignore lint/suspicious/noExplicitAny: .',
    '// biome-ignore-all lint/suspicious/noExplicitAny: x',
    '// biome-ignore-start lint/suspicious/noExplicitAny: ok ok',
    '// @ts-expect-error xxxxxxxxxxxxxx',
  ].map((comment) => ({
    rule: 'house/suppression-reason',
    bad: `const a = 1;\n${comment}\n\nexport const b = a;\n`,
    good: [
      '// ast-grep-ignore: no-double-assertion, comment-banner -- the vendor type is wrong upstream',
      '/* eslint-disable functional/no-let -- the parser keeps its position here */',
      '/* eslint-enable functional/no-let */',
      '// biome-ignore lint/suspicious/noExplicitAny: the vendor type is any and cannot change',
      '// biome-ignore-end lint/suspicious/noExplicitAny: x',
      '// @ts-expect-error the value is wrong on purpose for the example',
      'export const a = 1;\n',
    ].join('\n'),
  })),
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

/** What a test must not do, each beside what it should do instead. */
const inTest = (body) => `it('a', (ctx) => {\n  ${body}\n});\n`;
const hollow = [
  ...['expect(run());', 'expect(run()).toBe;', 'expect(run()).not;', 'await expect(run());'],
  ...['expect.soft(run());', 'ctx.expect(run());', 'expect(run()).resolves;'],
  ...['expect(true).toBe(true);', 'expect(1 + 1).toEqual(2);', 'expect(!0).toBeTruthy();'],
  ...['expect(`a`).toBe("a");', 'expect([1]).toEqual([2]);', 'expect({ a: 1 }).toEqual({ a: 2 });'],
  ...['expect(undefined).toBeUndefined();', 'expect(true as boolean).toBe(true);'],
  ...['expect.soft(true).toBe(true);', 'expect(out).toBe(out);', 'expect(out.a).toEqual(out.a);'],
].map((body) => ({
  rule: 'house/real-assertion',
  file: 'case.test.ts',
  bad: inTest(body),
  good: [
    ...[
      'expect(run()).toBe(1);',
      'await expect(run()).resolves.toBe(1);',
      'expect.poll(run).toBe(1);',
    ],
    ...['expect(1).toBe(run());', 'expect(run()).toBe(run());', 'expect(out).to.be.ok;'],
    ...[
      'expect.assertions(1);',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the snippet itself holds the template
      'expect(`a${run()}`).toBe("a1");',
      'expect(() => run(1)).toThrow();',
    ],
  ]
    .map(inTest)
    .join(''),
}));
const unrun = [
  ...['it.skipIf(slow)', 'it.runIf(slow)', 'describe.skipIf(slow)', 'test.fails', 'it.failing'],
  ...['test.concurrent.runIf(slow)', 'suite.skipIf(slow)', 'it.fails.each([1])'],
]
  .map((call) => `${call}('a', () => { run(); });\n`)
  .concat([
    "it.todo('a');\n",
    "bench.todo('a');\n",
    ...['skip', 'only', 'todo', 'fails'].map((key) => `it('a', { ${key}: true }, () => {});\n`),
    "describe('a', { skip: process.env.CI === undefined }, () => {});\n",
    "it('a', { skip }, () => {});\n",
    "it.concurrent('a', () => {}, { 'skip': true });\n",
    inTest('ctx.skip();'),
    inTest('if (slow) ctx.skip();'),
    inTest('run(() => ctx.todo());'),
    "it('a', ({ skip }) => {\n  skip();\n});\n",
    "it('a', function (t) {\n  t.skip();\n});\n",
    'beforeEach((context) => context.skip());\n',
  ])
  .map((bad) => ({
    rule: 'house/tests-run',
    file: 'case.test.ts',
    bad,
    good: [
      "it.each([{ skip: true }])('a', () => {});\nit.concurrent('a', () => {});\n",
      "it('a', { retry: 2, skip: false }, () => {\n  cursor.skip(5);\n  skip(5);\n});\n",
      "// eslint-disable-next-line house/tests-run -- needs a container runtime, which laptops lack\nit.skipIf(slow)('a', () => {});\n",
      "register('a', { skip: true });\nstream.on('data', (chunk) => chunk.skip());\n",
    ].join(''),
  }));

/** Lints every case in one project, so the tool starts once, and returns the rules per file. */
const judge = (table, tier) => {
  const dir = makeLintProject();
  const name = (index, kind) => `src/${kind}-${index}/${table[index].file ?? 'case.ts'}`;
  const files = table.flatMap((entry, index) => [
    [name(index, 'bad'), entry.bad],
    [name(index, 'good'), entry.good],
  ]);
  write(dir, Object.fromEntries(files));
  const { messages } = eslint(dir, ['src'], tier);
  return (index, kind) =>
    messages.filter((message) => message.file === join(realpathSync(dir), name(index, kind)));
};

const provenIn = (tier, table) => {
  test(`${tier} tier: each rule fires on its bad code and stays quiet on its good code`, () => {
    const found = judge(table, { typed: tier === 'typed' });
    const wrong = table.flatMap(({ rule, bad, good }, index) => {
      const has = (kind) => found(index, kind).some((message) => message.ruleId === rule);
      const broken = ['bad', 'good'].flatMap((kind) =>
        found(index, kind).filter((message) => message.fatal),
      );
      return [
        ...(has('bad') ? [] : [`${rule} missed: ${bad}`]),
        ...(has('good') ? [`${rule} fired on: ${good}`] : []),
        ...broken.map((message) => `${rule} case does not parse: ${message.message}`),
      ];
    });
    assert.deepEqual(wrong, []);
  });
};
provenIn('untyped', [...untyped, ...hollow, ...unrun]);

test('every configured rule has a case, so none can be switched off unnoticed', async () => {
  const dir = makeLintProject();
  const config = await import(pathToFileURL(join(dir, 'eslint.shared.mjs')).href);
  const on = config.typed.flatMap((entry) =>
    Object.entries(entry.rules ?? {})
      .filter(([, level]) => level !== 'off')
      .map(([rule]) => rule),
  );
  const proven = [...untyped, ...hollow, ...unrun, ...typed].map((entry) => entry.rule);
  assert.deepEqual([...new Set(on)].sort(), [...new Set(proven)].sort());
});

test('the test rules cover every spelling of a test file, and only those', () => {
  const body = "it.todo('a');\n";
  const names = ['test', 'spec']
    .flatMap((kind) =>
      ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].map((e) => `src/a.${kind}.${e}`),
    )
    .concat(['test/helper.ts', 'src/tests/helper.ts', 'src/__tests__/helper.ts']);
  const dir = makeLintProject(Object.fromEntries([...names, 'src/plain.ts'].map((n) => [n, body])));
  const { messages } = eslint(dir, ['src', 'test']);
  const hit = messages.filter((message) => message.ruleId === 'house/tests-run');
  const root = realpathSync(dir);
  assert.deepEqual(hit.map((m) => m.file.slice(root.length + 1)).sort(), names.sort());
});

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
    rule: '@typescript-eslint/no-unnecessary-type-assertion',
    bad: "const text: string = 'a';\nexport const same = text as string;\n",
    good: "const text: unknown = 'a';\nexport const same = String(text);\n",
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

provenIn('typed', typed);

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

test('tests may use let and any loop; the other rules still apply to them', () => {
  const dir = makeLintProject({
    'test/loop.test.ts':
      "import { expect, it } from 'vitest';\n\nit('loops', () => {\n  let total = 0;\n  while (total < 3) {\n    total += 1;\n  }\n  expect(total).toBe(3);\n});\n",
  });
  const result = eslint(dir, ['test/loop.test.ts']);
  assert.ok(!result.rules.has('functional/no-let'));
  assert.ok(!result.rules.has('house/for-of-only'));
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
