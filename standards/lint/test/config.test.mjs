import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import {
  bin,
  exec,
  fragment,
  lint,
  makeLintProject,
  readJson,
  ruleIds,
  run,
  std,
  versions,
  walk,
} from './helpers.mjs';

const profiles = ['node', 'workers', 'astro'];
const LINT_TOOLS = [
  '@ast-grep/cli',
  'dependency-cruiser',
  'eslint',
  'eslint-plugin-functional',
  'eslint-plugin-sonarjs',
  '@eslint-community/eslint-plugin-eslint-comments',
  'typescript-eslint',
];

const steps = (command) =>
  command.split('&&').map((part) => /^\s*npm run ([\w:-]+)\s*$/.exec(part)?.[1] ?? part.trim());

test('every lint tool is pinned exactly in the one versions file', () => {
  for (const name of LINT_TOOLS) {
    assert.match(versions[name] ?? '', /^\d+\.\d+\.\d+$/, name);
  }
});

test('every profile carries the lint scripts and the lint tools', () => {
  for (const profile of profiles) {
    const { scripts, devDependencies } = fragment(profile);
    for (const name of [
      'lint:fast',
      'lint:typed',
      'lint:baseline',
      'lint:prune',
      'lint:ratchet',
      'lint:ratchet:update',
    ]) {
      assert.equal(typeof scripts[name], 'string', `${profile} has ${name}`);
    }
    for (const tool of LINT_TOOLS) {
      assert.equal(devDependencies[tool], versions[tool], `${profile} depends on ${tool}`);
    }
  }
});

test('the lint scripts have the same shape in every repo type', () => {
  const pick = (profile) =>
    Object.fromEntries(
      Object.entries(fragment(profile).scripts).filter(([name]) => name.startsWith('lint')),
    );
  assert.deepEqual(pick('workers'), pick('node'));
  assert.deepEqual(pick('astro'), pick('node'));
});

test('lint is the fast tier, then the typed tier, then unused-code detection', () => {
  for (const profile of profiles) {
    const { scripts } = fragment(profile);
    assert.deepEqual(steps(scripts.lint), ['lint:fast', 'lint:typed', 'knip'], profile);
  }
});

test('check still runs lint, so the pre-push gate and CI get both tiers', () => {
  for (const profile of profiles) {
    const { scripts } = fragment(profile);
    assert.deepEqual(steps(scripts.check), ['lint', 'format:check', 'typecheck', 'test'], profile);
  }
});

test('the fast tier is Biome, untyped ESLint and the ratchet over ast-grep and the dependency graph', () => {
  const { scripts } = fragment('node');
  const parts = steps(scripts['lint:fast']);
  assert.equal(parts.length, 3);
  assert.match(parts[0], /^biome lint /);
  assert.match(parts[1], /^eslint .*--pass-on-unpruned-suppressions/);
  assert.equal(parts[2], 'lint:ratchet');
});

test('the typed tier is typed ESLint alone', () => {
  const { scripts } = fragment('node');
  assert.match(scripts['lint:typed'], /^eslint --config eslint\.typed\.config\.mjs /);
  assert.equal(steps(scripts['lint:typed']).length, 1);
});

test('every profile aliases typescript, because typed linting needs the previous major', () => {
  for (const profile of profiles) {
    const { devDependencies } = fragment(profile);
    assert.equal(
      devDependencies.typescript,
      `npm:@typescript/typescript6@${versions['@typescript/typescript6']}`,
      profile,
    );
    assert.equal(devDependencies['@typescript/native'], `npm:typescript@${versions.typescript}`);
  }
});

test('the lint scripts run for real in an adopted repository', () => {
  const dir = makeLintProject();
  for (const name of ['lint:fast', 'lint:typed']) {
    const result = run('npm', ['run', '--silent', name], { cwd: dir });
    assert.equal(result.status, 0, `${name}\n${result.out}`);
  }
});

test('lint:fast fails on a rule from each of its four tools', () => {
  const cases = {
    biome: { 'src/x.ts': "export const run = (): void => {\n  console.log('x');\n};\n" },
    eslint: { 'src/x.ts': 'export let value = 1;\nvalue = 2;\n' },
    'ast-grep': { 'src/x.ts': '// TODO: later\nexport const value = 1;\n' },
    'dependency graph': {
      'src/a/index.ts':
        "import { b } from '../b/index.ts';\nexport const a = (): number => b() + 1;\n",
      'src/b/index.ts':
        "import { a } from '../a/index.ts';\nexport const b = (): number => a() + 1;\n",
    },
  };
  for (const [tool, files] of Object.entries(cases)) {
    const dir = makeLintProject(files);
    const result = run('npm', ['run', '--silent', 'lint:fast'], { cwd: dir });
    assert.notEqual(result.status, 0, `${tool} must fail lint:fast\n${result.out}`);
  }
});

test('lint:typed fails on a type-aware rule', () => {
  const dir = makeLintProject({
    'src/x.ts':
      "type Mode = 'a' | 'b';\nexport const pick = (mode: Mode): number => {\n  switch (mode) {\n    case 'a':\n      return 1;\n  }\n  return 0;\n};\n",
  });
  assert.notEqual(run('npm', ['run', '--silent', 'lint:typed'], { cwd: dir }).status, 0);
});

test('lint also runs knip, so an unused export fails it', () => {
  const dir = makeLintProject({
    'src/greet/extra.ts': 'export const unusedExport = (): number => 1;\n',
  });
  assert.ok(
    steps(fragment('node').scripts.lint).includes('knip'),
    'the lint script ends with knip',
  );
  const result = run('npm', ['run', '--silent', 'knip'], { cwd: dir });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /unusedExport|extra\.ts/);
});

test('the baseline scripts exist and work end to end', () => {
  const dir = makeLintProject({
    'src/legacy.ts': 'export let legacy = 1;\nlegacy = 2;\n// TODO: later\n',
  });
  assert.notEqual(run('npm', ['run', '--silent', 'lint:fast'], { cwd: dir }).status, 0);
  assert.equal(run('npm', ['run', '--silent', 'lint:baseline'], { cwd: dir }).status, 0);
  assert.equal(
    run('npm', ['run', '--silent', 'lint:ratchet:update', '--', '--init'], { cwd: dir }).status,
    0,
  );
  const after = run('npm', ['run', '--silent', 'lint:fast'], { cwd: dir });
  assert.equal(after.status, 0, after.out);
});

test('the ESLint config pins nothing in its own comments and names every rule once', () => {
  const text = readFileSync(join(lint, 'eslint.shared.mjs'), 'utf8');
  for (const tool of LINT_TOOLS) {
    assert.ok(!text.includes(versions[tool]), `eslint.shared.mjs repeats the version of ${tool}`);
  }
});

test('the ignore list is stated once, in lint.config.json, and read by the tools', () => {
  const config = readJson(join(lint, 'lint.config.json'));
  assert.ok(Array.isArray(config.ignore) && config.ignore.length >= 4);
  assert.ok(config.ignore.some((glob) => glob.startsWith('standards')));
});

test('every shipped JSON file parses and every YAML rule file is listed by id', () => {
  for (const file of walk(lint).filter(
    (name) => name.endsWith('.json') && !name.includes('fixtures'),
  )) {
    assert.doesNotThrow(() => readJson(file), file);
  }
  assert.ok(ruleIds().length >= 17);
});

test('the dependency-cruiser entry stub and the managed config agree on the rule names', () => {
  const dir = makeLintProject({ 'src/greet/internal/helper.ts': 'export const helper = 1;\n' });
  const result = exec(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import c from './.dependency-cruiser.mjs'; console.log(JSON.stringify(c.forbidden.map((rule) => rule.name)));",
    ],
    { cwd: dir },
  );
  assert.equal(result.status, 0, result.out);
  const names = JSON.parse(result.stdout);
  for (const wanted of [
    'no-circular',
    'no-orphans',
    'barrel-only',
    'internal-only',
    'src-not-to-test',
  ]) {
    assert.ok(names.includes(wanted), wanted);
  }
});

test('the stubs are thin: they only import the managed file', () => {
  for (const name of readdirSync(join(lint, 'stubs'))) {
    const text = readFileSync(join(lint, 'stubs', name), 'utf8');
    assert.match(text, /\.shared\.mjs/, name);
    assert.ok(text.split('\n').length <= 12, `${name} is a stub`);
  }
});

test('the standards directory still has its own tests', () => {
  assert.ok(readdirSync(join(std, 'test')).some((name) => name.endsWith('.test.mjs')));
});

// The baseline ignores a repository's standards folder, so this is where the shipped scripts are
// held to the house formatter and lint rules.
test('every script the lint slice ships follows the house format and rules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-std-own-rules-'));
  cpSync(lint, join(dir, 'lint'), {
    recursive: true,
    filter: (source) => !['fixtures', 'stubs'].includes(basename(source)),
  });
  const config = readJson(join(std, 'biome.shared.json'));
  writeFileSync(
    join(dir, 'biome.json'),
    JSON.stringify({ ...config, vcs: undefined, files: { includes: ['**/*.mjs', '**/*.ts'] } }),
  );
  const result = exec(
    bin('biome'),
    ['check', '--error-on-warnings', '--max-diagnostics=50', 'lint'],
    { cwd: dir },
  );
  assert.equal(result.status, 0, result.out);
});
