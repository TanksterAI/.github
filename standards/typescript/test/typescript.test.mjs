import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bin, copy, fixtures, makeAdoptedNodeProject, own, run, versions } from './helpers.mjs';

const tsc = (dir, ...args) => run(bin('tsc'), ['--noEmit', ...args], { cwd: dir });

test('the pinned native TypeScript is the compiler under test', () => {
  const result = run(bin('tsc'), ['-v']);
  assert.ok(result.out.includes(versions.typescript), result.out);
});

test('the base tsconfig compiles a clean fixture', () => {
  const dir = makeAdoptedNodeProject();
  const result = tsc(dir, '-p', 'tsconfig.json');
  assert.equal(result.status, 0, result.out);
});

const rejected = [
  ['erasable.ts', 'TS1294', 'enums are not erasable syntax'],
  ['indexed.ts', 'TS2532', 'indexed access is not assumed to exist'],
  ['exact-optional.ts', 'TS2375', 'optional properties do not accept explicit undefined'],
  ['type-import.ts', 'TS1484', 'type-only imports must say so'],
  ['implicit-return.ts', 'TS7030', 'every code path returns'],
  ['extensionless.ts', 'TS2834', 'relative imports carry their .ts extension'],
];

for (const [file, code, why] of rejected) {
  test(`strict flags reject ${file}: ${why}`, () => {
    const dir = makeAdoptedNodeProject();
    cpSync(join(fixtures, 'bad', file), join(dir, 'src', file));
    // type-import.ts imports its type from options.ts.
    if (file === 'type-import.ts') {
      cpSync(join(fixtures, 'bad', 'options.ts'), join(dir, 'src', 'options.ts'));
    }
    const result = tsc(dir, '-p', 'tsconfig.json');
    assert.notEqual(result.status, 0, 'typecheck must fail');
    assert.ok(result.out.includes(code), `expected ${code} in:\n${result.out}`);
  });
}

test('the bundler variant (Workers, Astro, Vite) compiles the fixture and allows extensionless imports', () => {
  const dir = makeAdoptedNodeProject({
    'tsconfig.bundler.shared.json': copy('tsconfig.bundler.shared.json'),
    'tsconfig.json': JSON.stringify({
      extends: './tsconfig.bundler.shared.json',
      compilerOptions: { types: ['node'] },
      include: ['src', 'test'],
    }),
    'src/bundled.ts':
      'import { clamp } from "./clamp";\nexport const bounded = clamp({ value: 1, min: 0, max: 2 });\n',
  });
  const result = tsc(dir, '-p', 'tsconfig.json');
  assert.equal(result.status, 0, result.out);
});

test('the same config compiles under the TypeScript 6 alias Astro repos use', () => {
  // Astro repos keep `typescript` on the 6.x line and run the native compiler as `tsc`.
  const alias = own(mkdtempSync(join(tmpdir(), 'ts-std-alias-')));
  writeFileSync(
    join(alias, 'package.json'),
    JSON.stringify({
      name: 'alias',
      private: true,
      type: 'module',
      devDependencies: {
        typescript: `npm:@typescript/typescript6@${versions['@typescript/typescript6']}`,
        '@typescript/native': `npm:typescript@${versions.typescript}`,
        '@types/node': versions['@types/node'],
      },
    }),
  );
  const install = run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: alias,
  });
  assert.equal(install.status, 0, install.out);

  const api = run('node', ['-e', "console.log(require('typescript').version)"], { cwd: alias });
  assert.match(api.out.trim(), /^6\.0\./, 'the TS API stays on 6.x');
  const native = run(join(alias, 'node_modules', '.bin', 'tsc'), ['-v'], {
    cwd: alias,
  });
  assert.ok(native.out.includes(versions.typescript), `tsc is the native one: ${native.out}`);
  const six = run(join(alias, 'node_modules', '.bin', 'tsc6'), ['-v'], {
    cwd: alias,
  });
  assert.match(six.out, /Version 6\.0\./, six.out);

  cpSync(join(fixtures, 'node-repo', 'src'), join(alias, 'src'), {
    recursive: true,
  });
  writeFileSync(
    join(alias, 'tsconfig.json'),
    JSON.stringify({
      extends: './tsconfig.shared.json',
      compilerOptions: { types: ['node'] },
      include: ['src'],
    }),
  );
  cpSync(copy('tsconfig.shared.json').copy, join(alias, 'tsconfig.shared.json'));
  cpSync(copy('tsconfig.bundler.shared.json').copy, join(alias, 'tsconfig.bundler.shared.json'));
  writeFileSync(
    join(alias, 'tsconfig.bundler.json'),
    JSON.stringify({
      extends: './tsconfig.bundler.shared.json',
      compilerOptions: { types: ['node'] },
      include: ['src'],
    }),
  );
  for (const [compiler, project] of [
    ['tsc', 'tsconfig.json'],
    ['tsc6', 'tsconfig.json'],
    ['tsc', 'tsconfig.bundler.json'],
    ['tsc6', 'tsconfig.bundler.json'],
  ]) {
    const result = run(join(alias, 'node_modules', '.bin', compiler), ['--noEmit', '-p', project], {
      cwd: alias,
    });
    assert.equal(result.status, 0, `${compiler} ${project}\n${result.out}`);
  }
});
