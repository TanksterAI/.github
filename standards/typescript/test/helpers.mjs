// Shared helpers for the TypeScript baseline tests.
//
// The tests need real tools (Biome, tsc, Vitest, Stryker, knip) at the exact pinned
// versions. They are installed once into a temporary directory, never into this
// repository, and every fixture gets a symlink to that install.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = dirname(fileURLToPath(import.meta.url));
export const std = dirname(here);
export const fixtures = join(here, 'fixtures');

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export const versions = readJson(join(std, 'versions.json')).tools;

/** Tools every fixture needs, installed once. */
const INSTALLED = [
  '@biomejs/biome',
  'typescript',
  '@types/node',
  'vitest',
  '@vitest/coverage-v8',
  'fast-check',
  '@fast-check/vitest',
  '@stryker-mutator/core',
  '@stryker-mutator/vitest-runner',
  'knip',
  '@cloudflare/vitest-plugin',
  'wrangler',
  '@typescript/native',
  'eslint',
  'typescript-eslint',
  'eslint-plugin-functional',
  'eslint-plugin-sonarjs',
  '@eslint-community/eslint-plugin-eslint-comments',
  '@ast-grep/cli',
  'dependency-cruiser',
];

/**
 * Pins for the shared install. Typed linting needs the previous compiler major as typescript,
 * so every profile aliases it and keeps the native compiler beside it, exactly as the profiles
 * in package-scripts.json do.
 */
function pinned(name) {
  if (name === 'typescript')
    return `npm:@typescript/typescript6@${versions['@typescript/typescript6']}`;
  if (name === '@typescript/native') return `npm:typescript@${versions.typescript}`;
  return versions[name];
}

// biome-ignore lint/complexity/useMaxParams: a command, its arguments and its options, in that order, as spawn takes them
export function run(command, args, options = {}) {
  // A `node --test` started below this process must not think it is a child of our own test
  // runner, so the runner's marker is dropped.
  const { NODE_TEST_CONTEXT: _runnerMarker, ...inherited } = process.env;
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
    env: {
      ...inherited,
      CI: '1',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      ...options.env,
    },
  });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  return { status: result.status, out };
}

/** Directories this process created; removed when it exits. */
const owned = [];
process.on('exit', () => {
  for (const dir of owned) rmSync(dir, { recursive: true, force: true });
});

/** Registers a directory this process created, so it is removed when the process exits. */
export function own(dir) {
  owned.push(dir);
  return dir;
}

/**
 * Installs `dependencies` (exact versions) into a fresh private directory and returns it. The
 * directory comes from mkdtemp (mode 0700, unpredictable name), so another user of a shared
 * machine cannot plant a node_modules for the tests to run.
 */
function installTools(label, dependencies) {
  const dir = mkdtempSync(join(tmpdir(), `tankster-ts-standards-${label}-`));
  owned.push(dir);
  writeFileSync(
    join(dir, 'package.json'),
    `${JSON.stringify({ name: 'tools', private: true, type: 'module', dependencies }, null, 2)}\n`,
  );
  const install = run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: dir,
  });
  if (install.status !== 0) throw new Error(`tool install failed:\n${install.out}`);
  return dir;
}

/** A usable tools directory is one that holds an installed node_modules. */
function isToolsDir(dir) {
  try {
    return statSync(join(dir, 'node_modules')).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The shared tools directory for Node and Workers fixtures. TS_STANDARDS_TOOLS is honoured only
 * when it names a directory with node_modules in it; otherwise the pinned tools are installed.
 */
export function toolsDir() {
  const given = process.env.TS_STANDARDS_TOOLS;
  if (given && isToolsDir(given)) return given;
  const dependencies = Object.fromEntries(INSTALLED.map((name) => [name, pinned(name)]));
  process.env.TS_STANDARDS_TOOLS = installTools('main', dependencies);
  return process.env.TS_STANDARDS_TOOLS;
}

/** The lint slice's packages: the adopted fixtures run its scripts, so every profile needs them. */
const LINT_PACKAGES = [
  '@ast-grep/cli',
  '@eslint-community/eslint-plugin-eslint-comments',
  'dependency-cruiser',
  'eslint',
  'eslint-plugin-functional',
  'eslint-plugin-sonarjs',
  'knip',
  'typescript-eslint',
];

/** Tools for Astro fixtures: the TypeScript 6 alias beside the native compiler, as the profile says. */
export function astroToolsDir() {
  const verified = readJson(join(std, 'versions.json')).verifiedWith;
  return installTools('astro', {
    '@biomejs/biome': versions['@biomejs/biome'],
    '@types/node': versions['@types/node'],
    '@typescript/native': `npm:typescript@${versions.typescript}`,
    '@vitest/coverage-v8': versions['@vitest/coverage-v8'],
    '@astrojs/check': verified['@astrojs/check'],
    astro: verified.astro,
    typescript: `npm:@typescript/typescript6@${versions['@typescript/typescript6']}`,
    vitest: versions.vitest,
    ...Object.fromEntries(LINT_PACKAGES.map((name) => [name, versions[name]])),
  });
}

/**
 * A scratch project: the named fixture directory, then `extra` files (path -> content or a
 * path to copy from), with node_modules linked to the shared tools and a git repository so
 * Biome's ignore-file handling is exercised.
 */
// biome-ignore lint/complexity/useMaxParams: a fixture name, its extra files and the tools it links, in that order
export function makeProject(name, extra = {}, tools = toolsDir()) {
  const dir = mkdtempSync(join(tmpdir(), `ts-std-${name}-`));
  owned.push(dir);
  if (name) cpSync(join(fixtures, name), dir, { recursive: true });
  for (const [target, source] of Object.entries(extra)) {
    const destination = join(dir, target);
    mkdirSync(dirname(destination), { recursive: true });
    if (typeof source === 'string') writeFileSync(destination, source);
    else cpSync(source.copy, destination, { recursive: true, filter: source.filter });
  }
  symlinkSync(join(tools, 'node_modules'), join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, '.gitignore'), 'node_modules\ncoverage\nreports\n.stryker-tmp\n');
  run('git', ['init', '-q'], { cwd: dir });
  run('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: dir });
  return dir;
}

export const copy = (file) => ({ copy: join(std, file) });

export function bin(name) {
  return join(toolsDir(), 'node_modules', '.bin', name);
}

import { fragment } from '../package-fragment.mjs';

export const profileFragment = fragment;

export const REQUIRED_SCRIPTS = readJson(join(std, 'package-scripts.json')).required;

const stub = (name) => readFileSync(join(std, 'stubs', name), 'utf8');
export const BIOME_STUB = stub('biome.json');
export const TSCONFIG_STUB = stub('tsconfig.node.json');
export const WORKERS_TSCONFIG_STUB = stub('tsconfig.workers.json');
export const ASTRO_TSCONFIG_STUB = stub('tsconfig.astro.json');

/**
 * The lint slice as a repository gets it: the managed files at the root, the thin stubs that extend
 * them, and the shared folder the count collector and the ratchet read from.
 */
const LINT = join(std, '..', 'lint');
export const lintSlice = () => ({
  'eslint.shared.mjs': { copy: join(LINT, 'eslint.shared.mjs') },
  'depcruise.shared.mjs': { copy: join(LINT, 'depcruise.shared.mjs') },
  'eslint.config.mjs': { copy: join(LINT, 'stubs', 'eslint.config.mjs') },
  'eslint.typed.config.mjs': { copy: join(LINT, 'stubs', 'eslint.typed.config.mjs') },
  '.dependency-cruiser.mjs': { copy: join(LINT, 'stubs', '.dependency-cruiser.mjs') },
  'standards/lint': { copy: LINT, filter: (path) => !path.startsWith(join(LINT, 'test')) },
});

/**
 * A Node repository adopted the way README.md says: the managed `*.shared.*` files at the root,
 * thin stubs that extend them, and the scripts from package-scripts.md.
 */
export function makeAdoptedNodeProject(extra = {}) {
  const fragment = profileFragment('node');
  return makeProject('node-repo', {
    'biome.shared.json': copy('biome.shared.json'),
    'tsconfig.shared.json': copy('tsconfig.shared.json'),
    'biome.json': BIOME_STUB,
    'tsconfig.json': TSCONFIG_STUB,
    'vitest.config.ts': copy('vitest.config.example.ts'),
    'stryker.config.json': copy('stryker.config.example.json'),
    'knip.json': copy('knip.json'),
    'package.json': `${JSON.stringify({ name: 'adopted', private: true, type: 'module', ...fragment }, null, 2)}\n`,
    ...lintSlice(),
    ...extra,
  });
}

/** A Cloudflare Workers repository adopted the same way: bundler tsconfig and the Workers config. */
export function makeAdoptedWorkerProject(extra = {}) {
  return makeProject('worker-repo', {
    'biome.shared.json': copy('biome.shared.json'),
    'tsconfig.shared.json': copy('tsconfig.shared.json'),
    'tsconfig.bundler.shared.json': copy('tsconfig.bundler.shared.json'),
    'biome.json': BIOME_STUB,
    'tsconfig.json': WORKERS_TSCONFIG_STUB,
    // Generated by wrangler types before typecheck: present here as it is after that step.
    'worker-configuration.d.ts':
      '// Generated by Wrangler by running `wrangler types`\n\nexport {};\n',
    'vitest.config.ts': copy('vitest.config.workers.example.ts'),
    'stryker.config.json': copy('stryker.config.example.json'),
    'knip.json': copy('knip.json'),
    'package.json': packageJson('adopted-worker', 'workers'),
    ...lintSlice(),
    ...extra,
  });
}

/** The Astro version the astro profile is verified with (a real Astro repository lists it). */
const verifiedAstro = () => readJson(join(std, 'versions.json')).verifiedWith.astro;
const verifiedCheck = () => readJson(join(std, 'versions.json')).verifiedWith['@astrojs/check'];

/** An Astro repository adopted the same way, on the TypeScript 6 alias. */
export function makeAdoptedAstroProject(extra = {}) {
  return makeProject(
    'astro-repo',
    {
      'biome.shared.json': copy('biome.shared.json'),
      'tsconfig.shared.json': copy('tsconfig.shared.json'),
      'tsconfig.bundler.shared.json': copy('tsconfig.bundler.shared.json'),
      'biome.json': BIOME_STUB,
      'tsconfig.json': ASTRO_TSCONFIG_STUB,
      'vitest.config.ts': copy('vitest.config.example.ts'),
      'package.json': packageJson('adopted-astro', 'astro', {
        astro: verifiedAstro(),
        '@astrojs/check': verifiedCheck(),
      }),
      'knip.json': copy('knip.json'),
      ...lintSlice(),
      ...extra,
    },
    astroToolsDir(),
  );
}

// biome-ignore lint/complexity/useMaxParams: a package name, its profile and its extra dependencies, in that order
function packageJson(name, profile, dependencies = {}) {
  const body = {
    name,
    private: true,
    type: 'module',
    ...profileFragment(profile),
    ...(Object.keys(dependencies).length > 0 ? { dependencies } : {}),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}
