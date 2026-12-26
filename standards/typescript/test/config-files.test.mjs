import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { profileFragment, REQUIRED_SCRIPTS, readJson, std, versions } from './helpers.mjs';

const read = (file) => readFileSync(join(std, file), 'utf8');
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
const spawnFragment = (profile) =>
  spawnSync('node', [join(std, 'package-fragment.mjs'), profile], {
    encoding: 'utf8',
  });
const markdown = () => walk(std).filter((file) => file.endsWith('.md'));

test('every shipped JSON config parses', () => {
  for (const file of walk(std).filter((name) => name.endsWith('.json'))) {
    assert.doesNotThrow(() => readJson(file), file);
  }
});

test('every tool version is an exact version, never a range', () => {
  for (const [name, version] of Object.entries(versions)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} is pinned exactly`);
  }
});

test('config files carry the pinned tool versions', () => {
  assert.ok(
    readJson(join(std, 'biome.shared.json')).$schema.includes(`/${versions['@biomejs/biome']}/`),
    'biome.shared.json schema URL',
  );
  assert.ok(
    readJson(join(std, 'knip.json')).$schema.includes(`@${versions.knip}/`),
    'knip.json schema URL',
  );
});

test('every repo type gets all required scripts', () => {
  assert.equal(REQUIRED_SCRIPTS.length, 8);
  for (const profile of ['node', 'workers', 'astro']) {
    const { scripts } = profileFragment(profile);
    for (const name of REQUIRED_SCRIPTS) {
      assert.equal(typeof scripts[name], 'string', `${profile} has script ${name}`);
    }
  }
});

test('dev dependencies are resolved from versions.json, exact, with the Astro alias', () => {
  for (const profile of ['node', 'workers', 'astro']) {
    const { devDependencies } = profileFragment(profile);
    for (const [name, version] of Object.entries(devDependencies)) {
      assert.match(version, /^(\d+\.\d+\.\d+|npm:@?[\w/-]+@\d+\.\d+\.\d+)$/, `${profile}: ${name}`);
    }
  }
  assert.equal(
    profileFragment('workers').devDependencies['@cloudflare/vitest-plugin'],
    versions['@cloudflare/vitest-plugin'],
  );
  const astro = profileFragment('astro').devDependencies;
  assert.equal(
    astro.typescript,
    `npm:@typescript/typescript6@${versions['@typescript/typescript6']}`,
  );
  assert.equal(astro['@typescript/native'], `npm:typescript@${versions.typescript}`);
  for (const profile of ['node', 'workers']) {
    const { devDependencies } = profileFragment(profile);
    assert.equal(
      devDependencies.typescript,
      `npm:@typescript/typescript6@${versions['@typescript/typescript6']}`,
      `${profile}: typed linting needs the previous major as typescript`,
    );
    assert.equal(devDependencies['@typescript/native'], `npm:typescript@${versions.typescript}`);
  }
});

test('package-fragment.mjs prints the fragment and rejects an unknown repo type', () => {
  const ok = spawnFragment('node');
  assert.deepEqual(JSON.parse(ok.stdout), profileFragment('node'));
  assert.notEqual(spawnFragment('nope').status, 0);
});

test('markdown never repeats a pinned version or a value read from the config files', () => {
  const values = new Map();
  const verified = readJson(join(std, 'versions.json')).verifiedWith;
  for (const [name, version] of [...Object.entries(versions), ...Object.entries(verified)]) {
    values.set(version, `${name} version`);
  }

  const stryker = readJson(join(std, 'stryker.config.example.json')).thresholds;
  for (const [key, value] of Object.entries(stryker)) values.set(String(value), `stryker ${key}`);

  const vitest = read('vitest.config.example.ts');
  const coverage = /thresholds:\s*\{([^}]*)\}/.exec(vitest)?.[1] ?? '';
  for (const [, key, value] of coverage.matchAll(/(\w+):\s*(\d+)/g)) {
    values.set(value, `vitest coverage ${key}`);
  }

  const biome = readJson(join(std, 'biome.shared.json'));
  values.set(String(biome.formatter.lineWidth), 'biome lineWidth');

  assert.ok(values.size >= 14, 'the test reads real values');
  for (const file of markdown()) {
    const text = readFileSync(file, 'utf8');
    for (const [value, source] of values) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.doesNotMatch(
        text,
        new RegExp(`(?<![\\w.@/-])${escaped}(?![\\w-]|\\.\\d)`),
        `${file} repeats ${value} (${source}); link to the file instead`,
      );
    }
  }
});

/** Names a markdown file must not repeat: lint rules and long compiler options. */
function configuredNames() {
  const biome = readJson(join(std, 'biome.shared.json'));
  const names = new Set();
  for (const group of Object.values(biome.linter.rules)) {
    if (typeof group === 'object') for (const rule of Object.keys(group)) names.add(rule);
  }
  for (const option of Object.keys(readJson(join(std, 'tsconfig.shared.json')).compilerOptions)) {
    if (option.length >= 8) names.add(option);
  }
  return names;
}

/** Script commands a markdown file must not repeat: every command that has a space in it. */
function configuredCommands() {
  const commands = new Set();
  const { profiles } = readJson(join(std, 'package-scripts.json'));
  for (const profile of Object.values(profiles)) {
    for (const command of Object.values(profile.scripts)) {
      if (command.includes(' ')) commands.add(command);
    }
  }
  return commands;
}

test('markdown never repeats a lint rule, compiler option, or script command', () => {
  const names = configuredNames();
  const commands = configuredCommands();
  assert.ok(names.size > 20 && commands.size > 5);
  for (const file of markdown()) {
    const text = readFileSync(file, 'utf8');
    for (const name of names) {
      assert.ok(!text.includes(name), `${file} lists ${name}; link to the config instead`);
    }
    for (const command of commands) {
      assert.ok(!text.includes(command), `${file} repeats the command "${command}"`);
    }
  }
});

test('shipped files hold no ticket IDs, secrets or private names', () => {
  const ticket = /\b(?:TAN|TANK|ENG|LIN|PROJ)-\d+\b/;
  const secret = /(ghp_|github_pat_|sk-[A-Za-z0-9]{20}|AKIA[0-9A-Z]{16}|-----BEGIN)/;
  for (const file of walk(std).filter((name) => !name.endsWith('config-files.test.mjs'))) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, ticket, `${file}: ticket ID`);
    assert.doesNotMatch(text, secret, `${file}: secret-looking text`);
  }
});

test('every stub extends the managed files', () => {
  for (const name of readdirSync(join(std, 'stubs'))) {
    const stub = readJson(join(std, 'stubs', name));
    const extended = [stub.extends].flat().join(' ');
    assert.match(extended, /\.shared\.|astro\//, name);
  }
});

const expand = (scripts, name) => {
  const command = scripts[name];
  assert.equal(typeof command, 'string', `script ${name} exists`);
  return command.split('&&').flatMap((part) => {
    const step = /^\s*npm run ([\w:-]+)\s*$/.exec(part)?.[1];
    return step ? [step, ...expand(scripts, step)] : [`$ ${part.trim()}`];
  });
};
const steps = (scripts, name) =>
  scripts[name].split('&&').map((part) => /^\s*npm run ([\w:-]+)/.exec(part)?.[1] ?? part.trim());

test('check is the fast gate: lint, format:check, typecheck, test, in that order', () => {
  for (const profile of ['node', 'workers', 'astro']) {
    const { scripts } = profileFragment(profile);
    assert.deepEqual(
      steps(scripts, 'check'),
      ['lint', 'format:check', 'typecheck', 'test'],
      profile,
    );
  }
});

test('check:full adds knip, coverage and the diff mutation run, and runs the tests once', () => {
  for (const profile of ['node', 'workers', 'astro']) {
    const { scripts } = profileFragment(profile);
    const all = expand(scripts, 'check:full');
    const testRuns = all.filter((step) => step === 'test' || step === 'test:coverage');
    assert.deepEqual(testRuns, ['test:coverage'], `${profile}: tests run once, with coverage`);
    for (const wanted of ['lint', 'format:check', 'typecheck', 'knip', 'test:mutation:diff']) {
      assert.ok(all.includes(wanted), `${profile}: check:full runs ${wanted}`);
    }
    assert.ok(!all.includes('test:mutation'), `${profile}: not the slow full mutation run`);
  }
});

test('check and check:full are in the same order for the steps they share', () => {
  const { scripts } = profileFragment('node');
  const fast = steps(scripts, 'check').filter((step) => step !== 'test');
  const full = expand(scripts, 'check:full');
  assert.deepEqual(
    full.filter((step) => fast.includes(step)),
    fast,
  );
});

test('an unknown repo type, even an inherited property name, is a usage error', () => {
  for (const name of ['constructor', '__proto__', 'toString']) {
    const result = spawnFragment(name);
    assert.equal(result.status, 2, name);
    assert.match(result.stderr, /unknown repo type/, name);
  }
});

test('the two Stryker examples carry the same thresholds', () => {
  assert.deepEqual(
    readJson(join(std, 'stryker.config.command-runner.example.json')).thresholds,
    readJson(join(std, 'stryker.config.example.json')).thresholds,
  );
});

test('the shipped Biome rules are read from overrides too', () => {
  const biome = readJson(join(std, 'biome.shared.json'));
  const names = overrideRuleNames(biome);
  assert.ok(names.size >= 3, [...names].join());
  for (const file of markdown()) {
    const text = readFileSync(file, 'utf8');
    for (const name of names) assert.ok(!text.includes(name), `${file} lists ${name}`);
  }
});

function overrideRuleNames(biome) {
  const names = new Set();
  for (const override of biome.overrides ?? []) {
    for (const group of Object.values(override.linter?.rules ?? {})) {
      if (typeof group === 'object') for (const rule of Object.keys(group)) names.add(rule);
    }
  }
  return names;
}

const NUMBER_WORDS =
  'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|twenty|\\d+';
const TOOLS =
  'TypeScript|Vitest|Biome|Stryker|StrykerJS|knip|Astro|Wrangler|workerd|fast-check|lefthook|Node(?:\\.js)?';
const COMMAND_WORDS =
  '(?:npx(?: --no-install)?|biome|lefthook|stryker|vitest|knip|tsc|wrangler|astro)';

/** Everything the owner's rule covers: markdown and the comments in shipped config files. */
const documents = () =>
  walk(std).filter(
    (file) =>
      !file.includes(`${join(std, 'test')}/`) &&
      !file.endsWith('versions.json') &&
      /\.(md|ts|mjs|json)$/.test(file),
  );

test('no document states a count of the contract scripts', () => {
  const pattern = new RegExp(
    `\\b(?:${NUMBER_WORDS})\\b(?:\\s+[\\w:-]+){0,2}\\s+script(?:s| names?)\\b`,
    'i',
  );
  for (const file of documents()) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), pattern, `${file} states a script count`);
  }
});

test('no document names a tool with a version, major-only included', () => {
  const pattern = new RegExp(`\\b(?:${TOOLS})\\s+v?\\d+(?:\\.\\d+)*\\b`);
  for (const file of documents()) {
    const match = pattern.exec(readFileSync(file, 'utf8'));
    assert.equal(match, null, `${file} states a version: ${match?.[0]}`);
  }
});

test('markdown holds no tool command lines or install sizes', () => {
  const command = new RegExp(
    `\\b${COMMAND_WORDS}\\s+(?:check|lint|format|install|run|test|--[\\w-]+)`,
  );
  const size = /(?:\d+|hundred|thousand)\s*(?:MB|GB)\b/i;
  for (const file of markdown()) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, command, `${file} holds a tool command`);
    assert.doesNotMatch(text, size, `${file} states a size`);
  }
});

test('markdown never spells a threshold as a decimal or a word', () => {
  const words = new Map([
    [60, 'sixty'],
    [80, 'eighty'],
    [90, 'ninety'],
  ]);
  const thresholds = Object.values(readJson(join(std, 'stryker.config.example.json')).thresholds);
  assert.ok(thresholds.length >= 3);
  for (const file of markdown()) {
    const text = readFileSync(file, 'utf8');
    for (const value of thresholds) {
      assert.ok(!new RegExp(`\\b${value / 100}\\b`).test(text), `${file} has ${value / 100}`);
      const word = words.get(value);
      if (word) assert.ok(!new RegExp(`\\b${word}\\b`, 'i').test(text), `${file} has ${word}`);
    }
  }
});

test('versions.json does not describe the markdown it no longer feeds', () => {
  const text = readFileSync(join(std, 'versions.json'), 'utf8');
  assert.doesNotMatch(text, /README/);
});

test('any ticket-shaped token in the shipped tree is flagged, whatever the team key', () => {
  const ticket = /\b[A-Z]{2,6}-\d+\b/;
  const allowed = /\b(?:UTF|SHA|ES|ISO|RFC|HTTP|TLS|AES|CVE)-\d+\b/;
  for (const file of walk(std).filter((name) => !name.endsWith('config-files.test.mjs'))) {
    if (file.includes('node_modules')) continue;
    const text = readFileSync(file, 'utf8').replace(new RegExp(allowed, 'g'), '');
    assert.doesNotMatch(text, ticket, `${file}: ticket-shaped token`);
  }
});

test('no stub holds a repository to an older language library than the shared config', () => {
  const year = (file) =>
    readFileSync(join(import.meta.dirname, '..', file), 'utf8').match(/"ES(\d{4})"/)?.[1];
  const shared = year('tsconfig.shared.json');
  for (const name of readdirSync(join(import.meta.dirname, '..', 'stubs')).filter((file) =>
    file.startsWith('tsconfig'),
  )) {
    const own = year(join('stubs', name));
    if (own !== undefined) assert.equal(own, shared, name);
  }
});
