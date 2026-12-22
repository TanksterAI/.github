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
  ...['assert.equal(1, 1);', 'assert.strictEqual(true, true);', "assert.equal(1, 1, 'same');"],
  ...['assert.deepEqual([1], [1]);', 'assert.deepStrictEqual({ a: 1 }, { a: 1 });'],
  ...['assert.notEqual(1, 2);', 'assert.notStrictEqual(1, 2);', 'assert.notDeepEqual([1], [2]);'],
  ...['assert.notDeepStrictEqual([1], [2]);', 'assert.partialDeepStrictEqual([1], [1]);'],
  ...['assert.strict.equal(1, 1);', 'assert.strict.ok(true);', 'assert.equal(out, out);'],
  'assert.deepStrictEqual(out.a, out.a);',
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
    ...['assert.strictEqual(1, run());', 'assert.deepEqual(run(), run());'],
    ...[
      'assert.strictEqual(store.instance, store.instance);',
      'assert.equal(store.instance, store.instance);',
      'assert.throws(() => run(1));',
    ],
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
    // A table hides skip and only from Biome, as do the other modifiers in most orders.
    ...[
      'it.skip.each([1])',
      'describe.skip.each([1])',
      'test.skip.for([1])',
      'it.only.for([1])',
      'it.concurrent.skip.each([1])',
      'it.skip.concurrent.for([1])',
      'it.sequential.only',
      'it.skip.concurrent',
      'it.skip.sequential',
      'it.only.sequential',
      'bench.skip',
      'suite.only',
      'suite.concurrent.only',
      'test.skip.concurrent',
      'it.concurrent.todo',
      'it.sequential.todo',
      'it.todo.each([1])',
      'test.extend(fixtures).skip',
    ].map((call) => `${call}('a', () => { run(); });\n`),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the snippet itself holds the template
    "it.skip.each`\n  a\n  ${1}\n`('a', () => {});\n",
    // The context is the second argument of a test made with for.
    "it.for([1])('a', (n, ctx) => {\n  ctx.skip();\n});\n",
    "it.for([1])('a', (n, { skip }) => {\n  skip();\n});\n",
    "test.concurrent.for([1])('a', (n, ctx) => {\n  ctx.skip();\n});\n",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the snippet itself holds the template
    "it.for`\n  a\n  ${1}\n`('a', (n, ctx) => {\n  ctx.skip();\n});\n",
    // Chosen by a condition, or kept under another name.
    "(slow ? describe : describe.skip)('a', () => {});\n",
    "(slow ? it.skip : it)('a', () => {});\n",
    'const maybe = slow ? describe.only : describe;\n',
    'const later = it.skip;\n',
    'const later = it.todo;\n',
    'const later = slow && test.fails;\n',
    'const later = it.skip.each;\n',
    'const later = it.skip.bind(it);\n',
    'const { skip } = it;\n',
    'const { only: focus } = describe;\n',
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
      // A test made with for gets data first; an object that is only named test is not one.
      "it.for([1])('a', (cursor, ctx) => {\n  cursor.skip(5);\n  run(ctx);\n});\n",
      'rows.map((test) => test.skip);\nfor (const test of rows) run(test.only);\n',
      'const { skip } = options;\nconst { each } = it;\nconst later = it.concurrent;\n',
      'rows.map((test) => {\n  const { skip } = test;\n  return skip;\n});\n',
    ].join(''),
  }));
