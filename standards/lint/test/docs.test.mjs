import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { lint, makeLintProject, readJson, ruleIds, std, versions, walk } from './helpers.mjs';

const markdown = [...walk(lint), ...walk(std)].filter(
  (file) => file.endsWith('.md') && !file.includes('/fixtures/'),
);
// The configs import the pinned tools, so they load from a scratch project that links them in.
const scratch = makeLintProject();
const eslintConfig = await import(
  pathToFileURL(join(scratch, 'standards', 'lint', 'eslint.shared.mjs')).href
);
const depcruise = await import(
  pathToFileURL(join(scratch, 'standards', 'lint', 'depcruise.shared.mjs')).href
);
const biome = readJson(join(std, 'biome.shared.json'));

const eslintRules = () =>
  new Set(
    [...eslintConfig.untyped, ...eslintConfig.typed].flatMap((entry) =>
      Object.keys(entry.rules ?? {}),
    ),
  );

const numbersIn = (value) => {
  if (typeof value === 'number') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(numbersIn);
  return [];
};

test('the lint README exists and points at files that exist', () => {
  const readme = join(lint, 'README.md');
  assert.ok(existsSync(readme));
  const text = readFileSync(readme, 'utf8');
  const links = [...text.matchAll(/\]\(([^)#]+)\)/g)].map((match) => match[1]);
  assert.ok(links.length >= 8, 'it is a map of files');
  for (const link of links.filter((target) => !target.startsWith('http'))) {
    assert.ok(existsSync(join(dirname(readme), link)), `${link} exists`);
  }
});

test('no markdown repeats an ast-grep rule id', () => {
  const ids = ruleIds().map((rule) => rule.id);
  assert.ok(ids.length >= 17);
  for (const file of markdown) {
    const text = readFileSync(file, 'utf8');
    for (const id of ids) assert.ok(!text.includes(id), `${file} repeats the rule ${id}`);
  }
});

test('no markdown repeats an ESLint rule or a dependency-graph rule name', () => {
  const names = [...eslintRules(), ...depcruise.config().forbidden.map((rule) => rule.name)];
  assert.ok(names.length >= 15);
  for (const file of markdown) {
    const text = readFileSync(file, 'utf8');
    for (const name of names) assert.ok(!text.includes(name), `${file} repeats ${name}`);
  }
});

test('no markdown repeats a Biome rule from the shared config, in any group', () => {
  const names = new Set();
  const collect = (rules) => {
    for (const group of Object.values(rules ?? {})) {
      if (group && typeof group === 'object')
        for (const rule of Object.keys(group)) names.add(rule);
    }
  };
  collect(biome.linter.rules);
  for (const override of biome.overrides ?? []) collect(override.linter?.rules);
  assert.ok(names.size > 40, `${names.size} rules`);
  for (const file of markdown) {
    const text = readFileSync(file, 'utf8');
    for (const name of names) assert.ok(!text.includes(name), `${file} repeats ${name}`);
  }
});

test('no markdown repeats a threshold or a pinned version', () => {
  const thresholds = new Set(numbersIn(biome.linter.rules).filter((value) => value > 2));
  for (const [, value] of Object.entries(versions)) thresholds.add(value);
  assert.ok(thresholds.size > 10);
  for (const file of markdown) {
    const text = readFileSync(file, 'utf8');
    for (const value of thresholds) {
      const escaped = String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.doesNotMatch(
        text,
        new RegExp(`(?<![\\w.@/-])${escaped}(?![\\w-]|\\.\\d)`),
        `${file} repeats ${value}`,
      );
    }
  }
});

test('no markdown holds a tool command line, a regex from a rule, or a tool version', () => {
  const command =
    /\b(?:biome|eslint|ast-grep|depcruise|knip|tsc)\s+(?:lint|check|scan|run|--[\w-]+)/;
  const tools =
    /\b(?:Biome|ESLint|ast-grep|dependency-cruiser|knip|TypeScript)\s+v?\d+(?:\.\d+)*\b/;
  for (const file of markdown) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, command, `${file} holds a tool command`);
    assert.doesNotMatch(text, tools, `${file} states a version`);
  }
});

test('no markdown names a ticket-shaped token or an emoji', () => {
  for (const file of markdown) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\b(?:TAN|TANK|ENG|LIN|PROJ)-\d+\b/, file);
    assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, file);
  }
});

test('the things no tool can check are listed once, in a data file the agent rules point to', () => {
  const file = join(lint, 'agents-only.json');
  const entries = readJson(file);
  assert.ok(Array.isArray(entries) && entries.length >= 4);
  for (const entry of entries) {
    assert.equal(typeof entry.rule, 'string');
    assert.equal(typeof entry.why, 'string');
    assert.equal(typeof entry.nearest, 'string');
  }
  assert.equal(new Set(entries.map((entry) => entry.rule)).size, entries.length);
});

test('every threshold lives in the config that applies it, not in a script or a test name', () => {
  const eslintText = readFileSync(join(lint, 'eslint.shared.mjs'), 'utf8');
  assert.ok(eslintText.includes('threshold'));
  const ratchet = readFileSync(join(lint, 'counts.mjs'), 'utf8');
  assert.doesNotMatch(ratchet, /maxLines|maxAllowedComplexity/);
});
