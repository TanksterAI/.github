// One entry per snippet: every bad one must be caught by its rule and every good one must pass every
// rule. A snippet is source text (saved as case.ts) or [file name, source text].
import { timing } from './ast-grep.cases.timing.mjs';

const lines = (...rows) => `${rows.join('\n')}\n`;
const inTest = (code) => ['case.test.ts', `${code}\n`];
const caught = (body) => lines('try {', '  load();', `} catch (error) ${body}`);
const LOADERS = [
  ...['vi', 'jest'].flatMap((tool) =>
    ['mock', 'doMock', 'unmock', 'doUnmock'].map((name) => `${tool}.${name}`),
  ),
  'vi.importActual',
  'vi.importMock',
  'jest.requireActual',
  'jest.requireMock',
  'import',
  'require',
];
const NOTHING = ['undefined', 'null', 'void 0', 'true', 'false', '[]', "''", '""'];
// Further values that say nothing about the failure.
const EMPTY = [
  ...['0', '-1', '1.5', '0n', 'NaN', 'Infinity', '-Infinity'],
  ...['Promise.resolve()', 'Promise.resolve(undefined)', 'Promise.resolve(null)'],
];
const VOIDED = ['void error', 'void error.cause', 'void (error)', 'void 0'];
const predicate = (tried, failed) =>
  lines('try {', '  new URL(text);', `  return ${tried};`, '} catch {', `  return ${failed};`, '}');

export const cases = {
  'comment-banner': {
    bad: ['// ------------------------------\n', '/*****************\n * Section\n */\n'],
    good: ['const a = 1; // the value is fixed by the protocol\n'],
  },
  'comment-decoration': {
    bad: [
      '// Section two ----------\n',
      '// A box │ drawing\n',
      '/** done ✅ */\n',
      '// Plain text ===== then more\n',
    ],
    good: ['// The name (c) holder © 2026 wrote a plain sentence - with a dash.\n'],
  },
  'comment-issue-reference': {
    bad: [
      ...['fix', 'fixes', 'Fixed', 'close', 'closes', 'Closed', 'resolve', 'resolves', 'Resolved'],
      ...['see', 'issue', 'ticket', 'bug', 'PR', 'GH', 'pull request'],
    ]
      .map((word) => `// ${word} #42\n`)
      .concat([
        '// Retries once (#42)\n',
        '// Retries once (#42).\n',
        '/*\n * Retries once (#42)\n * and then stops.\n */\n',
        '/* Retries once (#42) */\n',
        '// see https://github.com/acme/thing/issues/7 about SHA-256\n',
        '// see https://GitHub.com/acme/thing/pull/7\n',
        '// https://linear.app/acme/issue/abc-12/title\n',
        '// https://tracker.example.com/browse/abc-12\n',
      ]),
    good: [
      '// The first of the two passes, painted #333, wins.\n',
      '// The second pass (#2) wins over the first (#1) every time.\n',
    ],
  },
  'comment-markers': {
    bad: ['TODO', 'FIXME', 'HACK', 'XXX', 'todo:', 'fixme:', 'Hack:', 'todo(me)', 'fixme(me)'].map(
      (word) => `// ${word} tidy this up\n`,
    ),
    good: ['// A todo list is what this renders, and no hack is needed.\n'],
  },
  'comment-ticket-id': {
    bad: [
      '// Tracked as PROJ-123\n',
      '// Tracked as RSA-1234\n',
      '// Tracked as ENG-A12\n',
      '// Tracked as L10-L20.\n',
      '// Tracked as LIN-12 in a.ts#L10-L20\n',
      '// Tracked as ADR-12\n',
      '// Tracked as TEST-NET-4\n',
      // Every language shares one list, and it names no decision record or address block.
      '// Decided in ADR-020.\n',
      '// The address 192.0.2.1 is in TEST-NET-1.\n',
    ],
    good: [
      '// The key is RSA-2048, the digest SHA-256 and the text UTF-8 or UTF-16.\n',
      '// The flaw was assigned CVE-2024-1234 upstream.\n',
      '// Tags follow BCP-47, and RUSTSEC-2024-0001 does not apply here.\n',
      '// Mirrors https://github.com/o/r/blob/main/a.ts#L10-L20 and b.ts#L7\n',
    ],
  },
  'no-alias-reexport': {
    bad: ["export { fresh as stale } from './fresh.ts';\n"],
    good: [
      "export { fresh } from './fresh.ts';\nexport { default as widget } from './widget.ts';\n",
      'const local = 1;\nexport { local as renamed };\n',
    ],
  },
  'no-boolean-flag-params': {
    bad: [
      'upper: boolean',
      'upper?: boolean',
      'upper = false',
      'upper = true',
      'upper?: boolean | undefined',
      'upper: undefined | boolean',
      'upper: boolean | undefined',
      'upper: boolean | null',
      'upper: null | boolean',
    ].map((parameter) => `export const render = (text: string, ${parameter}): string => text;\n`),
    good: [
      'type Options = { upper: boolean };\nexport const render = (options: Options): string => run(options);\n',
      'export const flagged: { on: boolean } = { on: true };\n',
      'export type Store = { set: (value: boolean) => void };\n',
      'export type Make = new (value?: boolean) => Store;\n',
      'export const watch = (listener: (value: boolean) => void): void => listen(listener);\n',
    ],
  },
  'no-compat-shims': {
    bad: [
      ...['@deprecated use next', 'For backward compatibility', 'Backwards-compat only'],
      ...['shim', 'alias', 'layer', 'wrapper'].map((word) => `A compat ${word}`),
      'A compatibility shim',
      ...['alias', 'export', 'shim', 'wrapper'].map((word) => `A legacy ${word}`),
      ...['Kept for compat', 'Kept for backwards reasons'],
    ].map((text) => `/** ${text} */\nexport const old = next;\n`),
    good: ['// The old name is gone; every caller uses next.\nexport const again = next;\n'],
  },
  'no-default-export-with-others': {
    bad: [
      'export const helper = 2;\nexport default helper;\n',
      ...[
        'export const helper = make();',
        'export const LIMIT = read();',
        'export const Config = { retries: 1 };',
        'export const Store = wrap(Base), limit = 2;',
        'export const { Store } = build();',
        'export function Counter() {}',
        "export { helper } from './helper.ts';",
        "export { Counter, helper } from './helper.ts';",
        "export { Counter as helper } from './counter.ts';",
        "export type { Env } from './env.ts';",
        "export { type Env } from './env.ts';",
        "export * from './rooms.ts';",
        'export interface Env {}',
        'export type Env = { name: string };',
      ].map((sibling) => `${sibling}\nexport default worker;\n`),
      'export const helper = 2;\nexport default { fetch };\n',
      'export const helper = 2;\nexport default { fetch } satisfies ExportedHandler<Env>;\n',
      'export interface Env {}\nexport default make({ fetch });\n',
      ['button.test.ts', 'export const Primary = {};\nexport default meta;\n'],
    ],
    good: [
      "export { default as shout } from './shout.ts';\nexport { other } from './other.ts';\n",
      'export const one = 1;\nexport const two = 2;\n',
      'const main = 1;\nexport default main;\n',
      // What the Workers runtime requires beside the default handler.
      ...[
        'export class Counter extends DurableObject {}',
        'export abstract class Room extends DurableObject {}',
        "export { Counter, RoomStore } from './rooms.ts';",
        "export { default as Counter } from './counter.ts';",
        'export { Counter };',
        'export const RelayStore = instrument(options, RelayStoreBase);',
        'export const Room = class extends DurableObject {};',
      ].map((sibling) => `${sibling}\nexport default worker;\n`),
      // A Worker entry declares the types of its bindings beside the handler object.
      ...['export interface Env {}', 'export type Env = { name: string };'].flatMap((sibling) => [
        `${sibling}\nexport default { fetch };\n`,
        `${sibling}\nexport default { fetch } satisfies ExportedHandler<Env>;\n`,
      ]),
      // A story file is a default export of metadata and one named export per story.
      ...['ts', 'tsx', 'mts', 'js', 'jsx', 'mjs'].map((ending) => [
        `button.stories.${ending}`,
        'export default meta;\nexport const primary = {};\n',
      ]),
    ],
  },
  'no-double-assertion': {
    bad: [
      ...['unknown', 'never', 'any'].map((type) => `value as ${type} as string`),
      '(value as unknown) as string',
      '((value as never)) as string',
      '(value as any)! as string',
      '(value as unknown) satisfies object as string',
    ].map((cast) => `export const force = ${cast};\n`),
    good: [
      'export const widen = value as number | string;\nexport const list = [1] as const;\n',
      'export const sure = (value as string | null)! as string;\n',
      '// ast-grep-ignore: no-double-assertion -- the vendor type is wrong upstream\nexport const forced = value as unknown as string;\n',
    ],
  },
  'no-empty-catch': {
    bad: [
      caught('{}'),
      caught('{ ; }'),
      caught('{\n  // ignored\n}'),
      caught('{ /* ignored */ }'),
      caught('{ return; }'),
      ...NOTHING.map((value) => caught(`{ return ${value}; }`)),
      caught('{ return {}; }'),
      ...['break', 'continue'].map((word) => `for (const a of all) ${caught(`{ ${word}; }`)}`),
      ...EMPTY.map((value) => caught(`{ return ${value}; }`)),
      ...VOIDED.map((statement) => caught(`{ ${statement}; }`)),
      predicate('true', 'true'),
      predicate('false', 'false'),
      predicate('load()', 'false'),
      predicate('load()', 'true'),
      predicate('true', 'null'),
    ],
    good: [
      caught("{\n  report(error);\n  return 'fallback';\n}"),
      caught('{ return cached; }'),
      caught('{ void report(error); }'),
      caught('{ return Promise.resolve(cached); }'),
      // The failure is the answer.
      predicate('true', 'false'),
      predicate('false', 'true'),
      predicate('true', 'false; // not an address'),
    ],
  },
  'no-empty-promise-catch': {
    bad: [
      ...NOTHING.map((value) => `() => ${value}`),
      ...NOTHING.map((value) => `() => { return ${value}; }`),
      ...['() => {}', '() => ({})', '() => { return {}; }', '() => { return; }', '() => { ; }'],
      ...['(_error) => undefined', '_error => undefined', '(): null => null', 'async () => {}'],
      ...['(_error) => { /* ignored */ }', '() => {\n  // ignored\n}'],
      ...['function () {}', 'async function skip(_error) {}'],
      ...['noop', '_.noop', 'noOp', 'NOOP', 'doNothing'],
    ]
      .map((handler) => `task.catch(${handler});\n`)
      .concat(['task.then(done, () => {});\n', 'task?.catch(noop);\n'])
      .concat(
        [...EMPTY, ...VOIDED].flatMap((value) => [
          `task.catch((error) => ${value});\n`,
          `task.catch((error) => { return ${value}; });\n`,
        ]),
      )
      .concat(VOIDED.map((statement) => `task.catch((error) => { ${statement}; });\n`))
      .concat([
        'task.map(() => true).catch(() => false);\n',
        'task.map(() => false).catch(() => true);\n',
        'task.then(() => true, () => true);\n',
        'task.then(() => false, () => false);\n',
        'task.then(() => 1, () => false);\n',
        'task.then(() => 1, () => true);\n',
        'task.catch(() => false);\n',
        'task.then(() => true).then(next).catch(() => false);\n',
        'task.then(() => 1).catch(() => false);\n',
        'task.then(() => 1).catch(() => true);\n',
      ]),
    good: [
      'task.catch((error) => void report(error));\n',
      // The failure is the answer.
      'export const ok = task.then(() => true, () => false);\n',
      'export const failed = task.then(() => false, () => true);\n',
      'export const ok = task.then(() => true).catch(() => false);\n',
      'export const failed = task.then(() => false).catch(() => true);\n',
      'task.catch((error) => report(error));\ntask.catch(report);\n',
      'task.then(() => {});\ntask.then(() => null, report);\n',
      "schema.catch('');\ntask.catch(() => cached);\n",
    ],
  },
  'no-internal-path-in-calls': {
    bad: [
      ...LOADERS.map((name) => inTest(`${name}('../feature/internal/store.ts');`)),
      ...[
        "'@/feature/internal'",
        "'internal/a.ts'",
        '"../internal/a.ts"',
        '`../feature/internal/a.ts`',
      ].map((path) => inTest(`vi.mock(${path}, () => ({}));`)),
    ],
    good: [
      inTest(
        "vi.mock('../feature/index.ts');\nvi.mock('./internal/store.ts');\nvi.mock('node:fs');",
      ),
      inTest("export const load = async () => import('../feature/index.ts');"),
      inTest("run('../feature/internal/store.ts');"),
    ],
  },
  'no-jsdoc-types': {
    bad: [
      ...['param', 'return', 'returns', 'type', 'typedef', 'template', 'property', 'prop'],
      ...['callback', 'this', 'throws', 'yield', 'yields', 'satisfies', 'extends', 'augments'],
      ...['implements', 'enum'],
    ]
      .map((tag) => `/** @${tag} {number} the first number */\nexport const a = 1;\n`)
      .concat(['mts', 'cts', 'tsx'].map((ending) => [`a.${ending}`, '/** @type {number} */\n'])),
    good: [
      '/**\n * Adds two numbers.\n * @param left the first number\n * @returns the sum\n */\n',
      ['a.js', '/** @param {number} left JavaScript files keep their types here */\n'],
    ],
  },
  'no-long-relative-in-calls': {
    bad: [
      ...LOADERS.map((name) => inTest(`${name}('../../../src/feature/index.ts');`)),
      inTest('vi.mock(`../../../src/index.ts`, () => ({}));'),
    ],
    good: [
      inTest("vi.mock('../../src/feature/index.ts');\nvi.mock('@/feature/index.ts');"),
      inTest("run('../../../src/feature/index.ts');"),
    ],
  },
  ...timing,
  'no-snapshot-only-tests': {
    bad: [
      ...['toMatchSnapshot', 'toMatchInlineSnapshot', 'toMatchFileSnapshot'],
      ...['toThrowErrorMatchingSnapshot', 'toThrowErrorMatchingInlineSnapshot'],
    ]
      .map((name) => inTest(`it('a', () => {\n  expect(render()).${name}();\n});`))
      .concat([
        inTest("test('a', () => expect(render().toString()).toMatchSnapshot(), 500);"),
        inTest("it.each([1])('a', (n) => {\n  expect(render(n)).toMatchSnapshot();\n});"),
        inTest("test.concurrent('a', () => {\n  expect(render()).toMatchSnapshot();\n});"),
        inTest(
          "it('a', (t) => {\n  expect(render()).toMatchSnapshot();\n  t.assert.snapshot(a);\n});",
        ),
        inTest(
          "it('a', () => {\n  expect(render()).toMatchSnapshot();\n  assert.fileSnapshot(a, b);\n});",
        ),
      ]),
    good: [
      inTest(
        "it('a', () => {\n  const out = render();\n  expect(out).toMatchSnapshot();\n  expect(out.title).not.toBe('b');\n});",
      ),
      inTest("it('a', () => {\n  expect.soft(render()).toBe(1);\n});"),
      inTest("it('a', () => {\n  assert.equal(render(), 1);\n});"),
      // No snapshot: whether it asserts anything is another rule's question.
      inTest("it('a', () => {\n  render();\n});"),
      ...[
        'assert.equal(a, 1);',
        'assert(a);',
        'assert.strict.equal(a, 1);',
        't.assert.strictEqual(a, 1);',
      ].map((check) =>
        inTest(`it('a', (t) => {\n  expect(render()).toMatchSnapshot();\n  ${check}\n});`),
      ),
      inTest('export const check = (out) => {\n  expect(out).toMatchSnapshot();\n};'),
      inTest(
        "it('a', () => {\n  expect(out).toMatchSnapshot();\n  expect.soft(out.title).toBe('b');\n});",
      ),
    ],
  },
};
