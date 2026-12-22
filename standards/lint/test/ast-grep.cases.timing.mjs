// The clock and sleep snippets, in the shape ast-grep.cases.mjs describes.
export const GLOBALS = ['globalThis', 'window', 'global', 'self'];
const inTest = (code) => ['case.test.ts', `${code}\n`];
const TEST_FILES = [
  ...['test', 'spec'].flatMap((kind) =>
    ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].map((ending) => `a.${kind}.${ending}`),
  ),
  'test/helper.ts',
  'tests/helper.ts',
  '__tests__/helper.ts',
];
const fakeTimers = 'vi.useFakeTimers();';
const WAITS = [
  'setTimeout',
  'setInterval',
  'setImmediate',
  'sleep',
  'delay',
  'scheduler',
  'Atomics',
];
const timed = '(ms) => new Promise((done) => setTimeout(done, ms))';

export const timing = {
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
      `vi.spyOn(Date, 'now');\nrun(Date.now())`,
      `var clock = vi.spyOn(Date, 'now').mockReturnValue(0);\nrun(Date.now())`,
      `vi.spyOn(Date, 'now').mockReturnValue(0);\nrun(new Date())`,
      `vi.spyOn(Date, 'now').mockReturnValue(0);\nvi.restoreAllMocks();\nrun(Date.now())`,
      `jest.spyOn(Date, 'now').mockReturnValue(0);\njest.restoreAllMocks();\nrun(Date.now())`,
      `run(Date.now());\nvi.spyOn(Date, 'now').mockReturnValue(0);`,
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
      inTest("vi.spyOn(Date, 'now').mockReturnValue(0);\nrun(Date.now());"),
      inTest('jest.spyOn(Date, "now").mockImplementation(() => 0);\nrun(Date.now());'),
      inTest("const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(0);\nrun(Date.now());"),
      inTest("let clock = vi.spyOn(Date, 'now').mockReturnValue(0);\nrun(Date.now());"),
      inTest(
        "beforeEach(() => {\n  vi.spyOn(Date, 'now').mockReturnValue(0);\n});\nrun(Date.now());",
      ),
      inTest("beforeAll(() => vi.spyOn(Date, 'now').mockReturnValue(0));\nrun(Date.now());"),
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
      // A helper of one's own that waits is still a wait where it is called.
      ...['delay', 'sleep'].flatMap((name) => [
        `const ${name} = ${timed};\nawait ${name}(5);`,
        `function ${name}(ms) {\n  return new Promise((done) => setTimeout(done, ms));\n}\nawait ${name}(5);`,
        `const ${name} = promisify(setTimeout);\nawait ${name}(5);`,
        `const ${name} = require('${name}');\nawait ${name}(5);`,
        ...WAITS.map((other) => `const ${name} = () => run(${other});\nawait ${name}();`),
        ...WAITS.map(
          (other) => `function ${name}() {\n  return run(${other});\n}\nawait ${name}();`,
        ),
      ]),
      ...['delay', 'sleep'].flatMap((name) => [
        ...GLOBALS.map((global) => `await ${global}.${name}(5);`),
        // Another function that names no timer says nothing about this one.
        `function other() {}\nawait ${name}(5);`,
        `const other = () => 1;\nawait ${name}(5);`,
        // A timer's handle is not a helper, whatever it is called.
        `const ${name} = setTimeout(done, 5);\n${fakeTimers}`,
      ]),
      // Without fake timers anywhere, the helper is judged where it is written.
      `const delay = ${timed};`,
      // The exception is for helpers named for waiting, not for any function.
      `const pause = ${timed};\n${fakeTimers}`,
    ].map((item) => (typeof item === 'string' ? inTest(item) : item)),
    good: [
      ['wait.ts', 'export const wait = (ms) => new Promise((done) => setTimeout(done, ms));\n'],
      inTest(`${fakeTimers}\nconst done = new Promise((r) => setTimeout(r, 5));`),
      inTest("jest.useFakeTimers({ toFake: ['setTimeout'] });\nsetTimeout(done, 5);"),
      inTest(`beforeEach(() => {\n  ${fakeTimers}\n});\nit('a', () => {\n  setTimeout(done);\n});`),
      inTest('beforeAll(() => vi.useFakeTimers());\nsetInterval(done, 5);'),
      ...['delay', 'sleep'].flatMap((name) =>
        [
          `const ${name} = ${timed};\nit('a', async () => {\n  ${fakeTimers}\n  await ${name}(5);\n});`,
          `function ${name}(ms) {\n  return new Promise((done) => setTimeout(done, ms));\n}\nit('a', () => {\n  ${fakeTimers}\n  ${name}(5);\n});`,
          `const ${name} = function (ms) {\n  setImmediate(ms);\n};\nbeforeEach(() => {\n  jest.useFakeTimers();\n});\n${name}(5);`,
          `const ${name} = () => clock.tick();\nawait ${name}();`,
          `function ${name}() {\n  return clock.tick();\n}\nawait ${name}();`,
          `const ${name} = function () {\n  return clock.tick();\n};\nawait ${name}();`,
        ].map(inTest),
      ),
    ],
  },
};
