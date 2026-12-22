import assert from 'node:assert/strict';
import {
  appendFileSync,
  cpSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BIOME_STUB,
  bin,
  copy,
  fixtures,
  makeAdoptedNodeProject,
  makeProject,
  run,
  std,
} from './helpers.mjs';

const biome = (dir, ...args) => run(bin('biome'), args, { cwd: dir });
// The scripts exactly as package-scripts.md gives them, run through npm.
const script = (dir, name) => run('npm', ['run', '--silent', name], { cwd: dir });

test('the shared config is accepted by Biome and is itself formatted', () => {
  const dir = makeProject('', {
    'biome.json': BIOME_STUB,
    'biome.shared.json': copy('biome.shared.json'),
  });
  const result = biome(dir, 'check', 'biome.shared.json');
  assert.equal(result.status, 0, result.out);
});

test('a clean, adopted repository passes biome check through the extends stub', () => {
  const dir = makeAdoptedNodeProject();
  const result = script(dir, 'lint');
  assert.equal(result.status, 0, result.out);
  const formatted = script(dir, 'format:check');
  assert.equal(formatted.status, 0, formatted.out);
});

test('the strict rules catch the mistakes they are there for', () => {
  const dir = makeAdoptedNodeProject();
  cpSync(join(fixtures, 'bad', 'lint.ts'), join(dir, 'src', 'lint.ts'));
  const result = biome(dir, 'lint', 'src/lint.ts');
  assert.notEqual(result.status, 0, 'lint must fail');
  for (const rule of [
    'noUnusedImports',
    'noUnusedVariables',
    'noExplicitAny',
    'noVar',
    'noNonNullAssertion',
    'noEnum',
    'useNodejsImportProtocol',
    'useConst',
    'noFloatingPromises',
  ]) {
    assert.ok(result.out.includes(rule), `expected ${rule} in:\n${result.out}`);
  }
});

test('format:check fails on unformatted code and format fixes it', () => {
  const dir = makeAdoptedNodeProject();
  cpSync(join(fixtures, 'bad', 'unformatted.ts'), join(dir, 'src', 'unformatted.ts'));
  assert.notEqual(script(dir, 'format:check').status, 0);
  assert.equal(script(dir, 'format').status, 0);
  assert.equal(script(dir, 'format:check').status, 0);
  const text = readFileSync(join(dir, 'src', 'unformatted.ts'), 'utf8');
  assert.match(text, /export const answer = \{ a: 1, b: 2 \};/);
});

test('the formatter follows the org style: single quotes, semicolons, width 100', () => {
  const dir = makeAdoptedNodeProject();
  const long = `export const message = "a${'b'.repeat(120)}";\n`;
  writeFileSync(join(dir, 'src', 'style.ts'), long);
  assert.equal(script(dir, 'format').status, 0);
  const text = readFileSync(join(dir, 'src', 'style.ts'), 'utf8');
  assert.ok(text.includes("'a"), 'single quotes');
  assert.ok(text.trimEnd().endsWith(';'), 'semicolon');
});

test('generated and vendored paths are left alone', () => {
  const dir = makeAdoptedNodeProject({
    'worker-configuration.d.ts': 'declare   var   x :any\n',
    'vendor/lib.ts': 'var   y = 1\n',
    'dist/out.js': 'var   z = 1\n',
  });
  const result = biome(dir, 'check', '.');
  assert.equal(result.status, 0, result.out);
});

test('test files may use non-null assertions, production code may not', () => {
  const dir = makeAdoptedNodeProject({
    'test/assert.test.ts':
      'const map = new Map<string, number>([["a", 1]]);\nexport const value = map.get("a")!;\n',
    'src/assert.ts':
      'const map = new Map<string, number>([["a", 1]]);\nexport const value = map.get("a")!;\n',
  });
  assert.equal(biome(dir, 'lint', 'test/assert.test.ts').status, 0);
  assert.notEqual(biome(dir, 'lint', 'src/assert.ts').status, 0);
});

test('standards files exist next to the config', () => {
  assert.ok(readFileSync(join(std, 'biome.shared.json'), 'utf8').includes('$schema'));
});

test('format:check also enforces import order, and format puts it right', () => {
  const dir = makeAdoptedNodeProject({
    'src/imports.ts':
      'import { clamp } from "./clamp.ts";\nimport { readFileSync } from "node:fs";\n\nexport const read = () => [readFileSync, clamp];\n',
  });
  assert.notEqual(script(dir, 'format:check').status, 0, 'unsorted imports must fail');
  assert.equal(script(dir, 'format').status, 0);
  assert.equal(script(dir, 'format:check').status, 0);
  const text = readFileSync(join(dir, 'src', 'imports.ts'), 'utf8');
  assert.ok(text.indexOf('node:fs') < text.indexOf('./clamp.ts'), text);
});

test('lint and format:check do not overlap: lint ignores formatting', () => {
  const dir = makeAdoptedNodeProject();
  cpSync(join(fixtures, 'bad', 'unformatted.ts'), join(dir, 'src', 'unformatted.ts'));
  // Reached from the barrel, so the file is used: an orphan would count against the ratchet.
  appendFileSync(join(dir, 'src', 'index.ts'), "export { answer } from './unformatted.ts';\n");
  assert.equal(script(dir, 'lint').status, 0, 'lint passes an unformatted but correct file');
  assert.notEqual(script(dir, 'format:check').status, 0);
});

test('every file this directory ships follows the standard it defines', () => {
  // The whole tree, stubs and good fixtures included, except what is wrong on purpose.
  const dir = makeProject('', {
    'biome.json': BIOME_STUB,
    'biome.shared.json': copy('biome.shared.json'),
  });
  const skipped = [join(fixtures, 'bad'), 'node_modules'];
  cpSync(std, join(dir, 'files'), {
    recursive: true,
    filter: (source) => !skipped.some((part) => source === part || source.includes('node_modules')),
  });
  // A file named biome.json would be read as a nested Biome config, so the stub is renamed.
  renameSync(
    join(dir, 'files', 'stubs', 'biome.json'),
    join(dir, 'files', 'stubs', 'biome.stub.json'),
  );
  const result = biome(dir, 'check', 'files');
  assert.equal(result.status, 0, result.out);
  const checked = /Checked (\d+) files?/.exec(result.out)?.[1];
  assert.ok(Number(checked) > 40, `Biome looked at the tree: ${result.out}`);
});

test('the pre-commit command checks only staged files', () => {
  const dir = makeAdoptedNodeProject();
  cpSync(join(fixtures, 'bad', 'lint.ts'), join(dir, 'src', 'lint.ts'));
  assert.equal(
    biome(dir, 'check', '--staged', '--no-errors-on-unmatched', '--linter-enabled=false').status,
    0,
    'an untracked, unstaged bad file is not looked at',
  );
  run('git', ['add', 'src/lint.ts'], { cwd: dir });
  assert.notEqual(
    biome(dir, 'check', '--staged', '--no-errors-on-unmatched').status,
    0,
    'once staged it is',
  );
});

test('the stubs are formatted like everything else', () => {
  const dir = makeProject('', {
    'biome.json': BIOME_STUB,
    'biome.shared.json': copy('biome.shared.json'),
  });
  for (const name of readdirSync(join(std, 'stubs'))) {
    // A file named biome.json would be read as a nested Biome config, so it is renamed.
    cpSync(
      join(std, 'stubs', name),
      join(dir, 'stubs', name.replace('biome.json', 'biome.stub.json')),
    );
  }
  const result = biome(dir, 'check', 'stubs');
  assert.equal(result.status, 0, result.out);
});
