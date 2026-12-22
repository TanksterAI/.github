import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bin, exec, makeLintProject, readJson, std, write } from './helpers.mjs';

const config = readJson(join(std, 'biome.shared.json'));
const rules = config.linter.rules;
// biome-ignore lint/complexity/useMaxParams: a path into the config, in its own order
const optionOf = (group, rule, key) => rules[group][rule].options[key];
const levelOf = (group, rule) => {
  const setting = rules[group][rule];
  return typeof setting === 'string' ? setting : setting.level;
};

const biome = (dir, ...args) => exec(bin('biome'), args, { cwd: dir });
const lintFile = (dir, file) => biome(dir, 'lint', '--max-diagnostics=200', file);

/** n lines of harmless statements, to push a function or file over a size limit. */
const lines = (n) => Array.from({ length: n }, (_, i) => `  value += ${i + 10};`).join('\n');

/** Each case: the Biome category that must fire on `bad`, and must not on `good`. */
const cases = [
  {
    category: 'lint/complexity/useMaxParams',
    file: 'src/params.ts',
    bad: 'export const sum = (a: number, b: number, c: number): number => a + b + c;\n',
    good: 'export const sum = (a: number, b: number): number => a + b;\nexport const many = (options: { a: number; b: number; c: number }): number => options.a + options.b + options.c;\n',
  },
  {
    category: 'lint/complexity/noExcessiveCognitiveComplexity',
    file: 'src/complex.ts',
    bad: () => {
      const depth = optionOf(
        'complexity',
        'noExcessiveCognitiveComplexity',
        'maxAllowedComplexity',
      );
      const open = Array.from(
        { length: depth },
        (_, i) => `${'  '.repeat(i + 1)}if (flags[${i}]) {`,
      ).join('\n');
      const close = Array.from({ length: depth }, (_, i) => `${'  '.repeat(depth - i)}}`).join(
        '\n',
      );
      return `export const nested = (flags: readonly boolean[]): number => {\n${open}\n${'  '.repeat(depth + 1)}return 1;\n${close}\n  return 0;\n};\n`;
    },
    good: 'export const simple = (flag: boolean): number => (flag ? 1 : 0);\n',
  },
  {
    category: 'lint/complexity/noExcessiveLinesPerFunction',
    file: 'src/long-function.ts',
    bad: () =>
      `export const long = (): number => {\n  let value = 0;\n${lines(optionOf('complexity', 'noExcessiveLinesPerFunction', 'maxLines') + 2)}\n  return value;\n};\n`,
    good: 'export const short = (): number => 1;\n',
  },
  {
    category: 'lint/style/noExcessiveLinesPerFile',
    file: 'src/long-file.ts',
    bad: () =>
      `export const long = (): number => {\n  let value = 0;\n${lines(optionOf('style', 'noExcessiveLinesPerFile', 'maxLines') + 2)}\n  return value;\n};\n`,
    good: 'export const short = (): number => 1;\n',
  },
  {
    category: 'lint/nursery/noExcessiveNestedBlocks',
    file: 'src/nested.ts',
    bad: () => {
      const depth = optionOf('nursery', 'noExcessiveNestedBlocks', 'max') + 1;
      const open = Array.from(
        { length: depth },
        (_, i) => `${'  '.repeat(i + 1)}if (flags[${i}]) {`,
      ).join('\n');
      const close = Array.from({ length: depth }, (_, i) => `${'  '.repeat(depth - i)}}`).join(
        '\n',
      );
      return `export const nested = (flags: readonly boolean[]): number => {\n${open}\n${'  '.repeat(depth + 1)}return 1;\n${close}\n  return 0;\n};\n`;
    },
    good: 'export const flat = (flag: boolean): number => {\n  if (flag) {\n    return 1;\n  }\n  return 0;\n};\n',
  },
  {
    category: 'lint/style/noMagicNumbers',
    file: 'src/magic.ts',
    bad: 'export const withTax = (price: number): number => price * 1.23;\n',
    good: 'const TAX_RATE = 1.23;\nexport const withTax = (price: number): number => price * TAX_RATE;\n',
  },
  {
    category: 'lint/style/noNestedTernary',
    file: 'src/ternary.ts',
    bad: "export const size = (n: number): string => (n > 10 ? 'big' : n > 5 ? 'mid' : 'small');\n",
    good: "export const size = (n: number): string => (n > 10 ? 'big' : 'small');\n",
  },
  {
    category: 'lint/suspicious/noConsole',
    file: 'src/debug.ts',
    bad: "export const run = (): void => {\n  console.log('here');\n};\n",
    good: 'export const run = (): number => 1;\n',
  },
  {
    category: 'lint/suspicious/noDebugger',
    file: 'src/stop.ts',
    bad: 'export const run = (): void => {\n  debugger;\n};\n',
    good: 'export const run = (): number => 1;\n',
  },
  {
    category: 'lint/suspicious/noEmptyBlockStatements',
    file: 'src/swallow.ts',
    bad: 'export const run = (task: () => void): void => {\n  try {\n    task();\n  } catch {}\n};\n',
    good: 'export const run = (task: () => void, report: (e: unknown) => void): void => {\n  try {\n    task();\n  } catch (error) {\n    report(error);\n  }\n};\n',
  },
  {
    category: 'lint/complexity/noUselessCatch',
    file: 'src/rethrow.ts',
    bad: 'export const run = (task: () => void): void => {\n  try {\n    task();\n  } catch (error) {\n    throw error;\n  }\n};\n',
    good: 'export const run = (task: () => void): void => {\n  try {\n    task();\n  } catch (error) {\n    throw new Error("task failed", { cause: error });\n  }\n};\n',
  },
  {
    category: 'lint/suspicious/noExplicitAny',
    file: 'src/any.ts',
    bad: 'export const risky: any = 1;\n',
    good: 'export const safe: unknown = 1;\n',
  },
  {
    category: 'lint/suspicious/noTsIgnore',
    file: 'src/ignore.ts',
    bad: "// @ts-ignore\nexport const wrong: number = 'x';\n",
    good: "// @ts-expect-error the value is wrong on purpose for the example\nexport const wrong: number = 'x';\n",
  },
  {
    category: 'lint/style/noNonNullAssertion',
    file: 'src/bang.ts',
    bad: "export const first = (items: Map<string, number>): number => items.get('a')!;\n",
    good: "export const first = (items: Map<string, number>): number | undefined => items.get('a');\n",
  },
  {
    category: 'lint/correctness/noUnreachable',
    file: 'src/dead.ts',
    bad: 'export const run = (): number => {\n  return 1;\n  return 2;\n};\n',
    good: 'export const run = (): number => 1;\n',
  },
  {
    category: 'lint/correctness/noConstantCondition',
    file: 'src/constant.ts',
    bad: "export const run = (): string => (true ? 'a' : 'b');\n",
    good: "export const run = (flag: boolean): string => (flag ? 'a' : 'b');\n",
  },
  {
    category: 'lint/complexity/useArrowFunction',
    file: 'src/fn-expression.ts',
    bad: 'export const double = function (n: number): number {\n  return n * 2;\n};\n',
    good: 'export const double = (n: number): number => n * 2;\nexport function triple(n: number): number {\n  return n * 3;\n}\n',
  },
  {
    category: 'lint/complexity/noForEach',
    file: 'src/each.ts',
    bad: 'export const total = (items: number[]): number => {\n  let sum = 0;\n  items.forEach((item) => {\n    sum += item;\n  });\n  return sum;\n};\n',
    good: 'export const total = (items: number[]): number => items.reduce((sum, item) => sum + item, 0);\n',
  },
  {
    category: 'lint/style/noRestrictedImports',
    file: 'src/deep/deeper/deepest/far.ts',
    bad: "import { greet } from '../../../greet/index.ts';\n\nexport const far = greet('x');\n",
    good: "import { greet } from '../../greet/index.ts';\n\nexport const far = greet('x');\n",
  },
  {
    category: 'lint/suspicious/noFocusedTests',
    file: 'test/focused.test.ts',
    bad: "import { expect, it } from 'vitest';\n\nit.only('a', () => {\n  expect(1).toBe(1);\n});\n",
    good: "import { expect, it } from 'vitest';\n\nit('a', () => {\n  expect(1).toBe(1);\n});\n",
  },
  {
    category: 'lint/suspicious/noSkippedTests',
    file: 'test/skipped.test.ts',
    bad: "import { expect, it } from 'vitest';\n\nit.skip('a', () => {\n  expect(1).toBe(1);\n});\n",
    good: "import { expect, it } from 'vitest';\n\nit('a', () => {\n  expect(1).toBe(1);\n});\n",
  },
  {
    category: 'lint/suspicious/useExpect',
    file: 'test/no-assert.test.ts',
    bad: "import { it } from 'vitest';\nimport { greet } from '../src/index.ts';\n\nit('runs', () => {\n  greet('a');\n});\n",
    good: "import { expect, it } from 'vitest';\nimport { greet } from '../src/index.ts';\n\nit('runs', () => {\n  expect(greet('a')).toBe('Hello, a');\n});\n",
  },
];

for (const { category, file, bad, good } of cases) {
  const source = (value) => (typeof value === 'function' ? value() : value);
  test(`${category} fires on bad code and stays quiet on good code`, () => {
    const dir = makeLintProject({ [file]: source(bad) });
    const flagged = lintFile(dir, file);
    assert.ok(flagged.out.includes(category), `expected ${category} in:\n${flagged.out}`);
    write(dir, { [file]: source(good) });
    const clean = lintFile(dir, file);
    assert.ok(!clean.out.includes(category), `unexpected ${category} in:\n${clean.out}`);
  });
}

test('the clean repository passes every Biome rule, formatting included', () => {
  const dir = makeLintProject();
  const checked = biome(dir, 'check', '.');
  assert.equal(checked.status, 0, checked.out);
});

test('formatting uses single quotes', () => {
  const dir = makeLintProject({ 'src/quotes.ts': 'export const a = "x";\n' });
  assert.notEqual(biome(dir, 'check', 'src/quotes.ts').status, 0);
  assert.equal(biome(dir, 'check', '--write', 'src/quotes.ts').status, 0);
  assert.match(readFileSync(join(dir, 'src', 'quotes.ts'), 'utf8'), /'x'/);
});

test('the size and magic-number rules warn, so the ratchet counts them', () => {
  for (const [group, rule] of [
    ['style', 'noMagicNumbers'],
    ['style', 'noExcessiveLinesPerFile'],
    ['complexity', 'noExcessiveLinesPerFunction'],
    ['complexity', 'noExcessiveCognitiveComplexity'],
    ['nursery', 'noExcessiveNestedBlocks'],
  ]) {
    assert.equal(levelOf(group, rule), 'warn', rule);
  }
});

test('barrel files are allowed as a folder entry point', () => {
  const dir = makeLintProject();
  const result = lintFile(dir, 'src/index.ts');
  assert.equal(result.status, 0, result.out);
  assert.ok(!result.out.includes('noBarrelFile'));
  assert.ok(!result.out.includes('noReExportAll'));
  write(dir, { 'src/greet/all.ts': "export * from './greet.ts';\n" });
  assert.equal(lintFile(dir, 'src/greet/all.ts').status, 0);
});

test('a default export on its own is allowed here; the ast-grep rule polices the rest', () => {
  const dir = makeLintProject();
  const result = lintFile(dir, 'src/shout/shout.ts');
  assert.equal(result.status, 0, result.out);
  assert.ok(!result.out.includes('noDefaultExport'));
});

test('function declarations stay allowed beside the arrow-function rule', () => {
  const dir = makeLintProject({
    'src/declared.ts': 'export function declared(n: number): number {\n  return n + 1;\n}\n',
  });
  assert.equal(lintFile(dir, 'src/declared.ts').status, 0);
});

test('a function that uses this may stay a function expression', () => {
  const dir = makeLintProject({
    'src/this.ts':
      'export const counter = {\n  total: 1,\n  next: function (this: { total: number }): number {\n    return this.total;\n  },\n};\n',
  });
  const result = lintFile(dir, 'src/this.ts');
  assert.ok(!result.out.includes('useArrowFunction'), result.out);
});

test('console output is allowed in designated command-line files only', () => {
  const body = "export const run = (): void => {\n  console.log('out');\n};\n";
  const dir = makeLintProject({
    'src/service.ts': body,
    'scripts/report.ts': body,
    'src/bin/cli.ts': body,
  });
  assert.ok(lintFile(dir, 'src/service.ts').out.includes('noConsole'));
  assert.ok(!lintFile(dir, 'scripts/report.ts').out.includes('noConsole'));
  assert.ok(!lintFile(dir, 'src/bin/cli.ts').out.includes('noConsole'));
});

test('a repository can designate its own command-line files in its stub', () => {
  const body = "export const run = (): void => {\n  console.log('out');\n};\n";
  const dir = makeLintProject({
    'src/print.ts': body,
    'biome.json': JSON.stringify({
      extends: ['./biome.shared.json'],
      overrides: [
        { includes: ['src/print.ts'], linter: { rules: { suspicious: { noConsole: 'off' } } } },
      ],
    }),
  });
  assert.ok(!lintFile(dir, 'src/print.ts').out.includes('noConsole'));
});

test('a suppression must say why: without a reason it is rejected and the finding stays', () => {
  const dir = makeLintProject({
    'src/unexplained.ts':
      '// biome-ignore lint/suspicious/noExplicitAny\nexport const risky: any = 1;\n',
  });
  const without = lintFile(dir, 'src/unexplained.ts');
  assert.notEqual(without.status, 0, without.out);
  assert.ok(without.out.includes('noExplicitAny'), without.out);
  write(dir, {
    'src/unexplained.ts':
      '// biome-ignore lint/suspicious/noExplicitAny: the vendor type is any and cannot be changed\nexport const risky: any = 1;\n',
  });
  const withReason = lintFile(dir, 'src/unexplained.ts');
  assert.equal(withReason.status, 0, withReason.out);
});

test('tests may be long and may use numbers freely', () => {
  const dir = makeLintProject({
    'test/numbers.test.ts':
      "import { expect, it } from 'vitest';\n\nit('adds', () => {\n  expect(17 + 23).toBe(40);\n});\n",
  });
  const result = lintFile(dir, 'test/numbers.test.ts');
  assert.ok(!result.out.includes('noMagicNumbers'), result.out);
});
