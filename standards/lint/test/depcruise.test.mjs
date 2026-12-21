import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bin, exec, makeLintProject } from './helpers.mjs';

/** Runs dependency-cruiser the way the count collector does and returns the names of violated rules. */
const cruise = (dir) => {
  const result = exec(
    bin('depcruise'),
    ['.', '--config', '.dependency-cruiser.mjs', '--output-type', 'json'],
    {
      cwd: dir,
    },
  );
  const report = JSON.parse(result.stdout);
  return {
    ...result,
    violations: report.summary.violations,
    rules: report.summary.violations.map((violation) => violation.rule.name),
  };
};

const modules = (files) => files;

test('the clean repository has no violations', () => {
  const result = cruise(makeLintProject());
  assert.deepEqual(result.rules, [], result.stdout);
  assert.equal(result.status, 0, result.out);
});

test('a cycle between two folders is an error', () => {
  const dir = makeLintProject(
    modules({
      'src/a/index.ts':
        "import { b } from '../b/index.ts';\nexport const a = (): number => b() + 1;\n",
      'src/b/index.ts':
        "import { a } from '../a/index.ts';\nexport const b = (): number => a() + 1;\n",
    }),
  );
  assert.ok(cruise(dir).rules.includes('no-circular'));
});

test('a file nothing uses and that uses nothing is an orphan', () => {
  const dir = makeLintProject({ 'src/lonely/thing.ts': 'export const value = 1;\n' });
  assert.ok(cruise(dir).rules.includes('no-orphans'));
});

test('importing past a folder entry point is an error, from source and from tests', () => {
  const dir = makeLintProject({
    'src/a/index.ts': "export { helper } from './helper.ts';\n",
    'src/a/helper.ts': 'export const helper = (): number => 1;\n',
    'src/b/use.ts':
      "import { helper } from '../a/helper.ts';\nexport const use = (): number => helper();\n",
    'src/b/index.ts': "export { use } from './use.ts';\n",
    'test/deep.test.ts':
      "import { expect, it } from 'vitest';\nimport { helper } from '../src/a/helper.ts';\n\nit('uses the helper', () => {\n  expect(helper()).toBe(1);\n});\n",
  });
  const result = cruise(dir);
  const deep = result.violations.filter((violation) => violation.rule.name === 'barrel-only');
  const from = deep.map((violation) => violation.from).sort();
  assert.deepEqual(from, ['src/b/use.ts', 'test/deep.test.ts']);
});

test('importing a folder through its entry point is fine, from anywhere', () => {
  const dir = makeLintProject({
    'src/a/index.ts': "export { helper } from './helper.ts';\n",
    'src/a/helper.ts': 'export const helper = (): number => 1;\n',
    'src/b/use.ts':
      "import { helper } from '../a/index.ts';\nexport const use = (): number => helper();\n",
    'src/b/index.ts': "export { use } from './use.ts';\n",
    'test/ok.test.ts':
      "import { expect, it } from 'vitest';\nimport { helper } from '../src/a/index.ts';\n\nit('uses the helper', () => {\n  expect(helper()).toBe(1);\n});\n",
  });
  assert.deepEqual(cruise(dir).rules, []);
});

test('a dynamic import() past the entry point is caught too', () => {
  const dir = makeLintProject({
    'src/a/index.ts': "export { helper } from './helper.ts';\n",
    'src/a/helper.ts': 'export const helper = (): number => 1;\n',
    'src/b/index.ts': "export const lazy = async () => import('../a/helper.ts');\n",
  });
  assert.ok(cruise(dir).rules.includes('barrel-only'));
});

test('a file directly under src may not reach into a folder either', () => {
  const dir = makeLintProject({
    'src/a/index.ts': "export { helper } from './helper.ts';\n",
    'src/a/helper.ts': 'export const helper = (): number => 1;\n',
    'src/main.ts':
      "import { helper } from './a/helper.ts';\nexport const main = (): number => helper();\n",
  });
  assert.ok(cruise(dir).rules.includes('barrel-only'));
});

test('an internal folder belongs to the folder that contains it', () => {
  const dir = makeLintProject({
    'src/a/index.ts': "export { store } from './internal/store.ts';\n",
    'src/a/internal/store.ts': 'export const store = (): number => 1;\n',
    'src/a/sub/reader.ts':
      "import { store } from '../internal/store.ts';\nexport const read = (): number => store();\n",
    'src/a/sub/index.ts': "export { read } from './reader.ts';\n",
    'src/b/index.ts':
      "import { store } from '../a/internal/store.ts';\nexport const b = (): number => store();\n",
  });
  const result = cruise(dir);
  const internal = result.violations.filter((violation) => violation.rule.name === 'internal-only');
  assert.deepEqual(
    internal.map((violation) => violation.from),
    ['src/b/index.ts'],
  );
});

test('layers can be declared by folder, lowest first, and a lower layer may not import a higher one', () => {
  const dir = makeLintProject({
    'src/shared/index.ts':
      "import { worker } from '../worker/index.ts';\nexport const shared = (): number => worker();\n",
    'src/worker/index.ts': 'export const worker = (): number => 1;\n',
    '.dependency-cruiser.mjs':
      "import { config } from './depcruise.shared.mjs';\n\nexport default config({ layers: ['shared', 'worker', 'app'] });\n",
  });
  const result = cruise(dir);
  assert.ok(result.rules.includes('layering'), result.stdout);
});

test('a higher layer may import a lower one', () => {
  const dir = makeLintProject({
    'src/shared/index.ts': 'export const shared = (): number => 1;\n',
    'src/worker/index.ts':
      "import { shared } from '../shared/index.ts';\nexport const worker = (): number => shared();\n",
    '.dependency-cruiser.mjs':
      "import { config } from './depcruise.shared.mjs';\n\nexport default config({ layers: ['shared', 'worker', 'app'] });\n",
  });
  assert.deepEqual(cruise(dir).rules, []);
});

test('production code may not import test files', () => {
  const dir = makeLintProject({
    'src/a/index.ts':
      "import { fake } from '../../test/fake.ts';\nexport const a = (): number => fake();\n",
    'test/fake.ts': 'export const fake = (): number => 1;\n',
  });
  assert.ok(cruise(dir).rules.includes('src-not-to-test'));
});

test('vendored standards and generated folders are not crawled', () => {
  const dir = makeLintProject({ 'dist/out.ts': "import '../src/greet/greet.ts';\n" });
  const result = cruise(dir);
  assert.ok(!result.violations.some((violation) => /^(standards|dist)\//.test(violation.from)));
});
