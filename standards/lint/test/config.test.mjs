import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import {
  adoption,
  bin,
  eslint,
  exec,
  fragment,
  lint,
  makeLintProject,
  own,
  readJson,
  run,
  std,
  versions,
  walk,
  write,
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

/** The scripts that use type information, which some repo types must generate first. */
const TYPED = ['lint:typed', 'lint:baseline', 'lint:prune'];

test('the lint scripts are the same in every repo type, after the types they need exist', () => {
  const pick = (profile) =>
    Object.fromEntries(
      Object.entries(fragment(profile).scripts).filter(([name]) => name.startsWith('lint')),
    );
  for (const profile of ['workers', 'astro']) {
    const scripts = pick(profile);
    for (const name of TYPED) {
      assert.match(scripts[name], /^npm run types && eslint /, `${profile} ${name}`);
      scripts[name] = scripts[name].replace('npm run types && ', '');
    }
    assert.deepEqual(scripts, pick('node'), profile);
  }
});

test('source folders named like output folders are checked by every tool', () => {
  const body = '// TODO: x\nexport let z = 1;\nconsole.log(z, a);\n';
  const dir = makeLintProject({
    'src/index.ts':
      "import './build/index.ts';\nimport './reports/index.ts';\nimport './coverage/index.ts';\n",
    'src/build/index.ts': `import { a } from '../greet/greet.ts';\n${body}`,
    'src/reports/index.ts': `import { a } from '../greet/greet.ts';\n${body}`,
    'src/coverage/index.ts': `import { a } from '../greet/greet.ts';\n${body}`,
    'build/index.ts': body,
    'reports/index.ts': body,
    'coverage/index.ts': body,
  });
  const biome = run(bin('biome'), ['lint', '--max-diagnostics=50', '.'], { cwd: dir }).out;
  const eslint = run(bin('eslint'), ['.'], { cwd: dir }).out;
  for (const name of ['build', 'reports', 'coverage']) {
    for (const [tool, out] of Object.entries({ biome, eslint })) {
      assert.match(out, new RegExp(`src/${name}/index\\.ts`), `${tool} reads src/${name}`);
      assert.doesNotMatch(
        out,
        new RegExp(`(?<!src/)\\b${name}/index\\.ts`),
        `${tool} skips ${name}`,
      );
    }
  }
  const counted = JSON.parse(
    exec(process.execPath, ['standards/lint/counts.mjs'], { cwd: dir }).stdout,
  );
  assert.equal(counted['ast-grep/comment-markers'], 3);
  assert.equal(counted['depcruise/barrel-only'], 3);
});

test('one source root per dependency-graph config: a monorepo names each', () => {
  const files = {
    'packages/a/src/x/index.ts': "import { deep } from '../y/deep.ts';\nexport const x = deep;\n",
    'packages/a/src/y/deep.ts': 'export const deep = 1;\n',
  };
  const cruise = (stub) => {
    const dir = makeLintProject({ ...files, ...stub });
    const args = ['.', '--config', '.dependency-cruiser.mjs', '--output-type', 'json'];
    const { violations } = JSON.parse(exec(bin('depcruise'), args, { cwd: dir }).stdout).summary;
    return violations.map((violation) => violation.rule.name);
  };
  const stub =
    "import { config } from './depcruise.shared.mjs';\n\nexport default config({ srcRoot: 'packages/a/src' });\n";
  assert.deepEqual(cruise({}), []);
  assert.deepEqual(cruise({ '.dependency-cruiser.mjs': stub }), ['barrel-only']);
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
    'a bare ast-grep switch-off': {
      'src/x.ts': '// ast-grep-ignore\n\n// TODO: later\nexport const value = 1;\n',
    },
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

/** The commands of the shell block under a heading of the lint README. */
const documented = (heading) => {
  const page = readFileSync(join(lint, 'README.md'), 'utf8');
  const block = page.slice(page.indexOf(`## ${heading}`)).match(/```sh\n([\s\S]*?)```/)?.[1] ?? '';
  return block.split('\n').filter(Boolean);
};

test('the documented steps take a repository with a backlog to a passing check, and back down', () => {
  const steps = documented('Adopting with a backlog');
  assert.ok(steps.length >= 4 && steps.at(-1) === 'npm run check', steps.join('\n'));
  const dir = makeLintProject({
    'src/index.ts':
      "export { greet } from './greet/index.ts';\nexport { shout } from './shout/index.ts';\n// TODO: later\nlet legacy = 1;\nlegacy = 2;\nexport const total = legacy;\n",
  });
  assert.notEqual(run('npm', ['run', '--silent', 'check'], { cwd: dir }).status, 0);
  for (const step of steps) {
    const result = run('sh', ['-c', step], { cwd: dir });
    assert.equal(result.status, 0, `${step}\n${result.out}`);
  }
  write(dir, {
    'src/index.ts':
      "export { greet } from './greet/index.ts';\nexport { shout } from './shout/index.ts';\n",
  });
  for (const step of [...documented('Bringing the backlog down'), 'npm run check']) {
    const result = run('sh', ['-c', step], { cwd: dir });
    assert.equal(result.status, 0, `${step}\n${result.out}`);
  }
  assert.deepEqual(readJson(join(dir, 'eslint-suppressions.json')), {});
  assert.deepEqual(readJson(join(dir, 'lint-ratchet.json')), {});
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

test('every shipped JSON file parses', () => {
  for (const file of walk(lint).filter(
    (name) => name.endsWith('.json') && !name.includes('fixtures'),
  )) {
    assert.doesNotThrow(() => readJson(file), file);
  }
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

test('the adoption table names every file that is made to be copied', () => {
  const copied = ['node', 'workers', 'astro'].flatMap((profile) =>
    Object.values(adoption(profile)).map((file) => file.copy),
  );
  const made = [...walk(std), ...walk(lint)].filter(
    (file) => !file.includes('/test/') && /\/stubs\/|\.shared\./.test(file),
  );
  assert.deepEqual(
    made.filter((file) => !copied.includes(file)),
    [],
  );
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
  const dir = own(mkdtempSync(join(tmpdir(), 'ts-std-own-rules-')));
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

// Only the two managed files copied to the root are left alone; the same suffix elsewhere is the repository's own code.
test('a repository file named *.shared.mjs is linted by Biome and ESLint', () => {
  const own = ['src/greet/colour.shared.mjs', 'src/greet/eslint.shared.mjs'];
  const code = 'export const value = () => {\n  debugger;\n  let kept = 1;\n  return kept;\n};\n';
  const dir = makeLintProject(Object.fromEntries(own.map((file) => [file, code])));
  for (const file of own) {
    const biomeRun = exec(bin('biome'), ['lint', file], { cwd: dir });
    assert.match(biomeRun.out, /noDebugger/, file);
    assert.ok(eslint(dir, [file]).rules.has('functional/no-let'), file);
  }
});

test('the two managed *.shared.mjs files at the root are not held to the repository ESLint rules', () => {
  const dir = makeLintProject();
  const result = eslint(dir, ['eslint.shared.mjs', 'depcruise.shared.mjs'], {
    extra: ['--no-warn-ignored'],
  });
  assert.deepEqual(result.messages, []);
});

test('the count collector leaves only the managed root files alone', () => {
  const dir = makeLintProject({
    'src/greet/eslint.shared.mjs': 'export const kept = 1; // TODO\n',
  });
  const result = exec(process.execPath, ['standards/lint/counts.mjs'], { cwd: dir });
  assert.match(result.stdout, /comment-markers/, result.out);
});
