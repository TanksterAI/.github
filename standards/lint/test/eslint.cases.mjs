// The cases of the two rules every test file is held to.
/** What a test must not do, each beside what it should do instead. */
const inTest = (body) => `it('a', (ctx) => {\n  ${body}\n});\n`;
export const hollow = [
  ...['expect(run());', 'expect(run()).toBe;', 'expect(run()).not;', 'await expect(run());'],
  ...['expect.soft(run());', 'ctx.expect(run());', 'expect(run()).resolves;'],
  ...['expect(true).toBe(true);', 'expect(1 + 1).toEqual(2);', 'expect(!0).toBeTruthy();'],
  ...['expect(`a`).toBe("a");', 'expect([1]).toEqual([2]);', 'expect({ a: 1 }).toEqual({ a: 2 });'],
  ...['expect(undefined).toBeUndefined();', 'expect(true as boolean).toBe(true);'],
  ...['expect.soft(true).toBe(true);', 'expect(out).toBe(out);', 'expect(out.a).toEqual(out.a);'],
  ...['expect(out).toEqual(out);', 'expect(out.a).toStrictEqual(out.a);', 'expect.poll(run);'],
  ...['expect(true!).toBe(true);', 'expect(true satisfies boolean).toBe(true);'],
  ...['expect(NaN).toBeNaN();', 'expect(Infinity).toBeGreaterThan(1);'],
  ...['assert(true);', 'assert.ok(true);', "assert(1, 'reached');", 'assert(!0);', 'assert({});'],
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
    ...['expect(store.instance).toBe(store.instance);', 'expect(run())!.toBe(1);'],
    ...['(expect(run()) satisfies Assertion).toBe(1);', 'assert(run());', 'assert.ok(run());'],
    ...["assert(false, 'unreachable');", 'assert(0);', 'assert.equal(run(), 1);'],
  ]
    .map(inTest)
    .join(''),
}));
export const unrun = [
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
    ...['beforeAll', 'afterAll', 'afterEach'].map(
      (hook) => `${hook}((context) => context.skip());\n`,
    ),
    "it['skip']('a', () => {});\n",
    "test['only']('a', () => {});\n",
    "describe['skip']('a', () => {});\n",
    "it['skip'].each([1])('a', () => {});\n",
    "it.concurrent['only']('a', () => {});\n",
    ...['it', 'test', 'describe', 'suite', 'bench', 'it.concurrent', 'it.sequential'].map(
      (call) => `${call}('a');\n`,
    ),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the snippet itself holds the template
    'test(`adds ${left}`);\n',
    "it.each([1])('adds %s');\n",
    "it.for([1])('adds %s');\n",
    "describe.shuffle('a');\n",
    "it.prop([fc.nat()])('a');\n",
    "it.prop([fc.nat(), fc.nat()])('a', (left, right, ctx) => {\n  ctx.skip();\n});\n",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the snippet itself holds the template
    "it.fails.each`\n  a\n  ${1}\n`('a', () => {});\n",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the snippet itself holds the template
    "it.each`\n  a\n  ${1}\n`('a', { skip: true }, () => {});\n",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the snippet itself holds the template
    "it.each`\n  a\n  ${1}\n`('adds');\n",
    "it.prop([fc.nat()])('a', (value, ctx) => {\n  ctx.skip();\n});\n",
    "it.prop({ value: fc.nat() })('a', (values, ctx) => {\n  ctx.skip();\n});\n",
    "it.prop([fc.nat()])('a', () => {}, { skip: true });\n",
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
      // Property-test arbitraries may have any name.
      "it.prop({ skip: fc.nat() })('a', ({ skip }) => {\n  run(skip);\n});\n",
      "test.prop({ only: fc.func(fc.nat()), skip: fc.nat() }, { numRuns: 5 })('a', ({ only }) => {\n  only();\n});\n",
      "it['each']([1])('a', () => {});\nit('a', handler);\n",
      "pattern.test('abc');\ntest.use({ locale: 'en' });\ntest.setTimeout(5);\n",
      "test.extend(fixtures)('label');\n",
    ].join(''),
  }));
