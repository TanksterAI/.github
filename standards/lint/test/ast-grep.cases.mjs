// One entry per snippet: every bad one must be caught by its rule and every good one must pass every
// rule. A snippet is source text (saved as case.ts) or [file name, source text].
const lines = (...rows) => `${rows.join('\n')}\n`;
const inTest = (code) => ['case.test.ts', `${code}\n`];
const caught = (body) => lines('try {', '  load();', `} catch (error) ${body}`);
const GLOBALS = ['globalThis', 'window', 'global', 'self'];
const TEST_FILES = [
  ...['test', 'spec'].flatMap((kind) =>
    ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].map((ending) => `a.${kind}.${ending}`),
  ),
  'test/helper.ts',
  'tests/helper.ts',
  '__tests__/helper.ts',
];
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
const fakeTimers = 'vi.useFakeTimers();';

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
        '// see https://github.com/acme/thing/issues/7 about SHA-256\n',
        '// see https://GitHub.com/acme/thing/pull/7\n',
        '// https://linear.app/acme/issue/abc-12/title\n',
        '// https://tracker.example.com/browse/abc-12\n',
      ]),
    good: ['// The first of the two passes, painted #333, wins.\n'],
  },
  'comment-markers': {
    bad: ['TODO', 'FIXME', 'HACK', 'XXX', 'todo:', 'fixme:', 'Hack:', 'todo(me)', 'fixme(me)'].map(
      (word) => `// ${word} tidy this up\n`,
    ),
    good: ['// A todo list is what this renders, and no hack is needed.\n'],
  },
  'comment-ticket-id': {
    bad: ['// Tracked as PROJ-123\n', '// Tracked as RSA-1234\n', '// Tracked as ENG-A12\n'],
    good: [
      '// The key is RSA-2048, the digest SHA-256 and the text UTF-8 or UTF-16.\n',
      '// The flaw was assigned CVE-2024-1234 upstream.\n',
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
    bad: ['upper: boolean', 'upper?: boolean', 'upper = false', 'upper = true'].map(
      (parameter) => `export const render = (text: string, ${parameter}): string => text;\n`,
    ),
    good: [
      'type Options = { upper: boolean };\nexport const render = (options: Options): string => run(options);\n',
      'export const flagged: { on: boolean } = { on: true };\n',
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
    bad: ['export const helper = 2;\nexport default helper;\n'],
    good: [
      "export { default as shout } from './shout.ts';\nexport { other } from './other.ts';\n",
      'export const one = 1;\nexport const two = 2;\n',
      'const main = 1;\nexport default main;\n',
    ],
  },
  'no-double-assertion': {
    bad: [
      ...['unknown', 'never', 'any'].map((type) => `value as ${type} as string`),
      '(value as unknown) as string',
      '((value as never)) as string',
    ].map((cast) => `export const force = ${cast};\n`),
    good: [
      'export const widen = value as number | string;\nexport const list = [1] as const;\n',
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
    ],
    good: [caught("{\n  report(error);\n  return 'fallback';\n}"), caught('{ return cached; }')],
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
      .concat(['task.then(done, () => {});\n', 'task?.catch(noop);\n']),
    good: [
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
  'no-real-clock-or-random-in-tests': {
    bad: [
      ...TEST_FILES.map((file) => [file, 'run(Date.now());\n']),
      ...GLOBALS.flatMap((name) => ['Date.now()', 'performance.now()'].map((c) => `${name}.${c}`)),
      ...GLOBALS.map((name) => `new ${name}.Date()`),
      ...['Date()', 'new Date()', 'new Date', 'process.hrtime()', 'process.hrtime.bigint()'],
      ...['Math.random()', 'Temporal.Now.instant()', 'globalThis.Temporal.Now.instant()'],
      ...['randomUUID()', 'randomBytes(8)', 'randomInt(9)', 'randomFillSync(b)', 'randomFill(b)'],
      ...['crypto.randomUUID()', 'globalThis.crypto.getRandomValues(bytes)'],
      `${fakeTimers}\nrun(Date.now());`,
      `vi.setSystemTime();\nrun(new Date())`,
      `vi.setSystemTime(0);\nvi.useRealTimers();\nrun(new Date())`,
      `jest.setSystemTime(0);\njest.useRealTimers();\nrun(new Date())`,
      `jest.useFakeTimers();\njest.useRealTimers();\nrun(performance.now())`,
      `vi.setSystemTime(0);\nrun(performance.now())`,
      `${fakeTimers}\nvi.useRealTimers();\nrun(performance.now())`,
      `${fakeTimers}\nrun(randomUUID())`,
      `run(new Date());\nvi.setSystemTime(0)`,
    ].map((item) => (typeof item === 'string' ? inTest(item) : item)),
    good: [
      inTest('run(new Date(2026, 0, 1), Date.parse(text), new DateRange());'),
      ['clock.ts', 'export const now = (): number => Date.now();\n'],
      inTest('vi.setSystemTime(0);\nrun(new Date(), Date.now());'),
      inTest('jest.useFakeTimers({ now: 0 });\nit("a", () => run(Date.now()));'),
      inTest('vi.useFakeTimers().setSystemTime(0);\nrun(new Date());'),
      inTest(`beforeEach(() => {\n  ${fakeTimers}\n  vi.setSystemTime(0);\n});\nrun(new Date());`),
      inTest('beforeAll(() => vi.setSystemTime(0));\nrun(new Date());'),
      inTest(`${fakeTimers}\nrun(performance.now());`),
      inTest(`beforeEach(() => {\n  ${fakeTimers}\n});\nrun(process.hrtime());`),
      inTest(`beforeAll(() => jest.useFakeTimers());\nrun(performance.now());`),
    ],
  },
  'no-sleep-in-tests': {
    bad: [
      ...TEST_FILES.map((file) => [file, 'setTimeout(done, 5);\n']),
      ...['setInterval(done, 5)', 'setImmediate(done)', 'await sleep(5)', 'await delay(5)'],
      ...GLOBALS.map((name) => `${name}.setTimeout(done, 5)`),
      ...['Atomics.wait(a, 0, 0, 5)', 'Atomics.waitAsync(a, 0, 0, 5)', 'await scheduler.wait(5)'],
      "import { setTimeout as wait } from 'node:timers/promises'",
      'import * as timers from "timers/promises"',
      "const { setTimeout: wait } = await import('node:timers/promises')",
      "const { setTimeout: wait } = require('timers/promises')",
      `setTimeout(done, 5);\n${fakeTimers}`,
      `${fakeTimers}\nvi.useRealTimers();\nsetTimeout(done, 5)`,
      `jest.useFakeTimers();\njest.useRealTimers();\nsetTimeout(done, 5)`,
      "vi.useFakeTimers({ toFake: ['Date'] });\nsetTimeout(done, 5)",
      `it('fakes', () => {\n  ${fakeTimers}\n});\nit('sleeps', () => {\n  setTimeout(done, 5);\n})`,
    ].map((item) => (typeof item === 'string' ? inTest(item) : item)),
    good: [
      ['wait.ts', 'export const wait = (ms) => new Promise((done) => setTimeout(done, ms));\n'],
      inTest(`${fakeTimers}\nconst done = new Promise((r) => setTimeout(r, 5));`),
      inTest("jest.useFakeTimers({ toFake: ['setTimeout'] });\nsetTimeout(done, 5);"),
      inTest(`beforeEach(() => {\n  ${fakeTimers}\n});\nit('a', () => {\n  setTimeout(done);\n});`),
      inTest('beforeAll(() => vi.useFakeTimers());\nsetInterval(done, 5);'),
    ],
  },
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
      ]),
    good: [
      inTest(
        "it('a', () => {\n  const out = render();\n  expect(out).toMatchSnapshot();\n  expect(out.title).not.toBe('b');\n});",
      ),
      inTest("it('a', () => {\n  expect.soft(render()).toBe(1);\n});"),
      inTest("it('a', () => {\n  assert.equal(render(), 1);\n});"),
      inTest('export const check = (out) => {\n  expect(out).toMatchSnapshot();\n};'),
      inTest(
        "it('a', () => {\n  expect(out).toMatchSnapshot();\n  expect.soft(out.title).toBe('b');\n});",
      ),
    ],
  },
};
