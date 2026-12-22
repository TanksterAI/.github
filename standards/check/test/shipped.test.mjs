// The sync copies these files into every Node repository, where they are managed: editing one is drift. So a repository
// that adopts the shipped Biome config must find them clean, or its own lint and format:check fail with no way to fix it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, makeRepo, tempDir, write } from './helpers.mjs';

const STANDARDS = join(import.meta.dirname, '..', '..');
const SHIPPED = ['check/check.mjs', 'check/quality.schema.json', 'typescript/mutate-diff.mjs'];
// Shipped too, by a slice that may not be in this tree yet: checked from the moment it is.
const LATER = ['pr-policy/limits.json'];
const biomeVersion = () => JSON.parse(readFileSync(join(STANDARDS, 'typescript/versions.json'), 'utf8')).tools['@biomejs/biome'];

let tool = null;
function biome(t) {
  if (tool) return tool;
  const dir = tempDir('check-biome-');
  const r = spawnSync('npm', ['install', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', `@biomejs/biome@${biomeVersion()}`], { cwd: dir, encoding: 'utf8' });
  const bin = join(dir, 'node_modules/.bin/biome');
  if (r.status === 0 && existsSync(bin)) return (tool = bin);
  if (process.env.REQUIRE_REAL) throw new Error(`REQUIRE_REAL is set but Biome could not be installed: ${r.stderr}`);
  t.skip('Biome could not be installed (no network)');
  return null;
}

/** A Node repository as the sync leaves it: the shipped config and its stub at the root, the shipped files at their paths. */
function adopted(extra = {}) {
  const dir = makeRepo({ 'package.json': '{\n  "private": true\n}\n' });
  copyFileSync(join(STANDARDS, 'typescript/biome.shared.json'), join(dir, 'biome.shared.json'));
  copyFileSync(join(STANDARDS, 'typescript/stubs/biome.json'), join(dir, 'biome.json'));
  for (const f of [...SHIPPED, ...LATER.filter((x) => existsSync(join(STANDARDS, x)))]) {
    mkdirSync(dirname(join(dir, 'standards', f)), { recursive: true });
    copyFileSync(join(STANDARDS, f), join(dir, 'standards', f));
  }
  for (const [f, text] of Object.entries(extra)) write(dir, f, text);
  git(dir, 'add', '-A');
  return dir;
}
// The two commands of package-scripts.json, with warnings refused too: a warning in a managed file cannot be fixed either.
const COMMANDS = [['lint', '--error-on-warnings', '.'], ['check', '--linter-enabled=false', '.']];
const runBiome = (bin, dir, args) => spawnSync(bin, args, { cwd: dir, encoding: 'utf8' });

test('the files the sync ships pass the lint and format rules it ships', (t) => {
  const bin = biome(t);
  if (!bin) return;
  const dir = adopted();
  for (const args of COMMANDS) {
    const r = runBiome(bin, dir, args);
    assert.equal(r.status, 0, `biome ${args.join(' ')}\n${r.stdout}${r.stderr}`);
  }
});

test('that check can fail: the same rules refuse a shipped file with an unused import or the wrong layout', (t) => {
  const bin = biome(t);
  if (!bin) return;
  const text = readFileSync(join(STANDARDS, 'check/check.mjs'), 'utf8');
  const unused = adopted({ 'standards/check/check.mjs': text.replace('import { spawnSync }', 'import { spawn, spawnSync }') });
  assert.notEqual(runBiome(bin, unused, COMMANDS[0]).status, 0);
  const layout = adopted({ 'standards/check/check.mjs': `${text}\n\n   const   x=1\n` });
  assert.notEqual(runBiome(bin, layout, COMMANDS[1]).status, 0);
});

test('the commands checked here are the ones the shipped package scripts run', () => {
  const { profiles } = JSON.parse(readFileSync(join(STANDARDS, 'typescript/package-scripts.json'), 'utf8'));
  for (const [profile, { scripts }] of Object.entries(profiles)) {
    assert.ok(scripts.lint.startsWith('npm run lint:fast && '), profile);
    assert.ok(scripts['lint:fast'].startsWith('biome lint . && '), profile);
    assert.equal(scripts['format:check'], 'biome check --linter-enabled=false .', profile);
  }
});
