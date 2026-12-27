import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as helpers from './helpers.mjs';
const { realSeed, realLimits } = helpers;

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(HERE, '..', '..');
const check = await import(join(HERE, 'check.mjs'));

test('example quality.json validates with the script validator and the schema keys match it', () => {
  const ex = JSON.parse(readFileSync(join(HERE, 'quality.example.json'), 'utf8'));
  assert.deepEqual(check.validateQuality(ex), []);
  const schema = JSON.parse(readFileSync(join(HERE, 'quality.schema.json'), 'utf8'));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties).sort(), check.QUALITY_KEYS.slice().sort());
  assert.deepEqual(Object.keys(schema.properties.floors.properties).sort(), check.FLOOR_KEYS.slice().sort());
  assert.equal(schema.properties.floors.additionalProperties, false);
});

test('validator rejects what the schema forbids', () => {
  assert.ok(check.validateQuality({ version: 2 }).length);
  assert.ok(check.validateQuality({ version: 1, floors: { coverage_lines: 101 } }).length);
  assert.ok(check.validateQuality({ version: 1, skip: ['nope'] }).length);
  assert.ok(check.validateQuality({ version: 1, lint_scope: 'some' }).length);
  assert.ok(check.validateQuality({ version: 1, trunk: 'yes' }).length);
  assert.ok(check.validateQuality({ version: 1, lint_profile: '' }).length);
  assert.deepEqual(check.validateQuality({ version: 1, lint_profile: 'repo', trunk: false }), []);
  assert.deepEqual(check.validateQuality({ version: 1 }), []);
});

test('lefthook.yml calls check.mjs for pre-commit (--fast) and pre-push (--full), and nothing else', () => {
  const y = readFileSync(join(HERE, 'lefthook.yml'), 'utf8');
  assert.match(y, /pre-commit:/);
  assert.match(y, /pre-push:/);
  assert.match(y, /standards\/check\/check\.mjs --fast/);
  assert.match(y, /standards\/check\/check\.mjs --full/);
  assert.doesNotMatch(y, /scripts\/check\.mjs/);
  assert.doesNotMatch(y, /curl|wget|npm (install|ci)/);
});

test('lefthook.yml is accepted by lefthook 2.3.3 (skipped when it cannot be installed offline)', { timeout: 120000 }, (t) => {
  const dir = helpers.tempDir('lh-');
  const inst = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts=false', 'lefthook@2.3.3'], { cwd: dir, encoding: 'utf8', timeout: 90000, killSignal: 'SIGKILL' });
  const bin = join(dir, 'node_modules/.bin/lefthook');
  if (inst.status !== 0 || !existsSync(bin)) return t.skip('lefthook not installable here');
  const repo = helpers.tempDir('lh-repo-');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('cp', [join(HERE, 'lefthook.yml'), join(repo, 'lefthook.yml')]);
  const v = spawnSync(bin, ['validate'], { cwd: repo, encoding: 'utf8' });
  assert.equal(v.status, 0, v.stdout + v.stderr);
});

test('agent-hook.md documents the SessionStart and Stop hooks and writes no settings file', () => {
  const md = readFileSync(join(HERE, 'agent-hook.md'), 'utf8');
  assert.match(md, /SessionStart/);
  assert.match(md, /\bStop\b/);
  assert.match(md, /--preflight/);
  assert.match(md, /--size-alarm/);
  assert.match(md, /PreToolUse/);
  assert.match(md, /standards\/check\/check\.mjs/);
  assert.doesNotMatch(md, /scripts\/check\.mjs/, 'one canonical path');
  const stray = ['.claude/settings.json', '.claude/settings.local.json'].filter((p) => existsSync(join(ROOT, p)));
  assert.deepEqual(stray, [], 'this change must not ship agent settings');
});

test('only the agreed paths exist under standards/check', () => {
  const names = readdirSync(HERE).sort();
  assert.deepEqual(names, ['README.md', 'agent-hook.md', 'check.mjs', 'lefthook.yml', 'observability-releases.json', 'observability.mjs', 'quality.example.json', 'quality.schema.json', 'test']);
});

// ---- the repository template's seed must pass this validator

test('the seeded quality.json from the repository template validates (copy kept in fixtures)', () => {
  const seed = JSON.parse(realSeed().text);
  assert.deepEqual(check.validateQuality(seed), []);
});

test('the seed as it stands in the template branch validates (read from git; skipped when not reachable)', (t) => {
  const { real } = realSeed();
  if (real === null) return unreachable(t, 'template seed');
  assert.deepEqual(check.validateQuality(JSON.parse(real)), []);
  assert.deepEqual(JSON.parse(real), JSON.parse(readFileSync(join(HERE, 'test/fixtures/seed-quality.json'), 'utf8')), 'the fixture copy is stale: refresh it');
});

test('the real seed runs through check.mjs without an invalid-config error', () => {
  const { makeRepo, makeTools, run, TS_PKG } = helpers;
  const dir = makeRepo({ 'package.json': TS_PKG, '.github/quality.json': realSeed().text });
  const r = run(dir, [], { bin: makeTools(['npm']).bin });
  assert.notEqual(r.code, 2, r.all);
  assert.doesNotMatch(r.all, /invalid/);
});

test('the schema default for advisory equals the code default, so there is one stated value', () => {
  const schema = JSON.parse(readFileSync(join(HERE, 'quality.schema.json'), 'utf8'));
  assert.deepEqual(schema.properties.advisory.default, check.withDefaults({}).advisory);
  assert.deepEqual(schema.properties.skip.default, check.withDefaults({}).skip);
  assert.equal(schema.properties.strict_missing.default, check.withDefaults({}).strict_missing);
  assert.equal(schema.properties.lint_scope.default, check.withDefaults({}).lint_scope);
});

// ---- no hard-coded configuration in markdown (or the action's text)

function configValues() {
  const read = (f) => JSON.parse(readFileSync(join(HERE, f), 'utf8'));
  const example = read('quality.example.json');
  const schema = read('quality.schema.json');
  const limits = JSON.parse(realLimits().text);
  const numbers = new Set([limits.max_changed_lines, limits.max_source_lines, check.DEFAULT_SOURCE_LIMIT, check.DEFAULT_TOTAL_LIMIT, ...Object.values(example.floors || {})].filter((n) => Number.isFinite(n)));
  // list-shaped values: "a", "b" lists of steps, defaults, and the example's own arrays
  const lists = [];
  const add = (a) => { if (Array.isArray(a) && a.length) lists.push(a); };
  add(schema.properties.advisory.items.enum);
  add(schema.properties.advisory.default);
  add(example.advisory);
  add(example.skip);
  for (const g of Object.values(limits.exclude || {})) add(g);
  add(limits.exempt_authors);
  return { numbers, lists };
}

const mdOf = (...files) => files.map((f) => ({ name: f, text: readFileSync(f, 'utf8') }));
const repoTexts = () => [
  ...readdirSync(HERE).filter((f) => f.endsWith('.md')).map((f) => join(HERE, f)),
  join(ROOT, '.github/actions/quality/action.yml'),
  join(HERE, 'lefthook.yml'),
];

function driftIn(name, text, { numbers, lists }) {
  const problems = [];
  for (const n of numbers) if (new RegExp(`(?<![\\w.])${n}(?![\\w.])`).test(text)) problems.push(`${name}: repeats the number ${n}`);
  for (const list of lists) {
    const quoted = list.map((x) => JSON.stringify(x));
    if (list.length >= 2 && quoted.every((q) => text.includes(q))) problems.push(`${name}: repeats the list ${quoted.join(', ')}`);
    if (list.length >= 2 && text.includes(list.join(', '))) problems.push(`${name}: repeats the list ${list.join(', ')}`);
    if (list.length === 1 && text.includes(`[${JSON.stringify(list[0])}]`)) problems.push(`${name}: repeats the default list ["${list[0]}"]`);
  }
  return problems;
}

test('no markdown in standards/check, the action or the lefthook file repeats a value that lives in the config files', () => {
  const values = configValues();
  const problems = mdOf(...repoTexts()).flatMap(({ name, text }) => driftIn(name, text, values));
  assert.deepEqual(problems, []);
});

test('the drift check fails on a planted number and a planted list', () => {
  const values = configValues();
  const n = [...values.numbers][0];
  assert.equal(driftIn('x.md', `The limit is ${n} lines.`, values).length >= 1, true);
  assert.equal(driftIn('x.md', `Steps: ${values.lists[0].join(', ')}.`, values).length >= 1, true);
  assert.deepEqual(driftIn('x.md', 'See the schema for the limits and defaults.', values), []);
});

// ---- the fixtures are copies of files other branches own: they must not drift once those are reachable

import { realRust, fixtureCovers, landed, unreachable } from './helpers.mjs';
test('the limits and Rust fixtures carry every value of the real files', async (t) => {
  const { real } = realLimits();
  if (real === null) return unreachable(t, 'limits.json');
  assert.equal(readFileSync(join(HERE, 'test/fixtures/limits.json'), 'utf8'), real, 'limits.json: refresh the fixture from its branch');
  for (const [name, got] of [['rust-commands.toml', realRust().commands.real], ['rust-versions.toml', realRust().versions.real]]) {
    if (got === null && landed(`standards/rust/${name.slice('rust-'.length)}`)) return unreachable(t, name);
    if (got === null) return t.skip(`${name}: limits.json compared; Rust is not in this tree yet`);
    assert.equal(fixtureCovers(readFileSync(join(HERE, 'test/fixtures', name), 'utf8'), got, check.parseTomlStrings), null, `${name}: refresh the fixture from its branch`);
  }
});

test('the schema step lists equal the steps the script runs, and the docs state the coverage deviation', () => {
  const schema = JSON.parse(readFileSync(join(HERE, 'quality.schema.json'), 'utf8'));
  assert.deepEqual(schema.properties.advisory.items.enum, check.STEPS);
  assert.deepEqual(schema.properties.skip.items.enum, check.STEPS);
  assert.match(schema.properties.advisory.description, /coverage-floor miss, counts as the `test` step/);
  const readme = readFileSync(join(HERE, 'README.md'), 'utf8');
  assert.match(readme, /coverage-floor miss/);
  assert.doesNotMatch(readme, /never reads the limits file from the working tree/, 'a claim the code does not make');
});
