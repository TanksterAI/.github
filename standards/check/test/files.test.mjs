import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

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
  assert.deepEqual(check.validateQuality({ version: 1 }), []);
});

test('lefthook.yml calls check.mjs for pre-commit (--fast) and pre-push (--full), and nothing else', () => {
  const y = readFileSync(join(HERE, 'lefthook.yml'), 'utf8');
  assert.match(y, /pre-commit:/);
  assert.match(y, /pre-push:/);
  assert.match(y, /check\.mjs --fast/);
  assert.match(y, /check\.mjs --full/);
  assert.doesNotMatch(y, /curl|wget|npm (install|ci)/);
});

test('lefthook.yml is accepted by lefthook 2.3.3 (skipped when it cannot be installed offline)', { timeout: 120000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lh-'));
  const inst = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts=false', 'lefthook@2.3.3'], { cwd: dir, encoding: 'utf8' });
  const bin = join(dir, 'node_modules/.bin/lefthook');
  if (inst.status !== 0 || !existsSync(bin)) return t.skip('lefthook not installable here');
  const repo = mkdtempSync(join(tmpdir(), 'lh-repo-'));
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
  const stray = ['.claude/settings.json', '.claude/settings.local.json'].filter((p) => existsSync(join(ROOT, p)));
  assert.deepEqual(stray, [], 'this change must not ship agent settings');
});

test('only the agreed paths exist under standards/check', () => {
  const names = readdirSync(HERE).sort();
  assert.deepEqual(names, ['agent-hook.md', 'check.mjs', 'lefthook.yml', 'quality.example.json', 'quality.schema.json', 'test']);
});
