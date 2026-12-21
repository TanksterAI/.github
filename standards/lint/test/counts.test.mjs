// The counts collector must fail loudly when ast-grep cannot run its rules, never count them as zero.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { own } from './helpers.mjs';

const counts = join(fileURLToPath(new URL('..', import.meta.url)), 'counts.mjs');

/** A scratch repository whose node_modules/.bin holds stand-ins with the given behaviour. */
function repoWithTools(tools) {
  const cwd = own(mkdtempSync(join(tmpdir(), 'ts-std-counts-')));
  const bin = join(cwd, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  for (const [name, script] of Object.entries(tools)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return cwd;
}

const repoWithAstGrep = (script) => repoWithTools({ 'ast-grep': script });

test('a broken ast-grep run fails the count with its own message, not a zero count', () => {
  const cwd = repoWithAstGrep('echo "invalid rule file: no-such-rule.yml" >&2; exit 2');
  const result = spawnSync(process.execPath, [counts], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /ast-grep did not run its rules \(exit 2\)/);
  assert.match(result.stderr, /invalid rule file/);
});

test('ast-grep exiting 1 with no output is treated as a failed run, not as no findings', () => {
  const cwd = repoWithAstGrep('exit 1');
  const result = spawnSync(process.execPath, [counts], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /did not run its rules \(exit 1\)/);
});

test('a source file Biome cannot read fails the count and names the file, never counts as clean', () => {
  const report = JSON.stringify({
    diagnostics: [{ severity: 'error', category: 'parse', location: { path: 'src/broken.ts' } }],
  });
  const cwd = repoWithTools({ 'ast-grep': 'exit 0', biome: `echo '${report}'; exit 1` });
  const result = spawnSync(process.execPath, [counts], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /biome could not read src\/broken\.ts \(parse\)/);
});

const CRASH = 'echo "bad configuration" >&2; exit 1';
const EMPTY_BIOME = `echo '{"diagnostics":[]}'`;

for (const [name, tools] of [
  ['biome', { 'ast-grep': 'exit 0', biome: CRASH }],
  ['depcruise', { 'ast-grep': 'exit 0', biome: EMPTY_BIOME, depcruise: CRASH }],
]) {
  test(`${name} printing no report fails the count and says why`, () => {
    const cwd = repoWithTools(tools);
    const result = spawnSync(process.execPath, [counts], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      new RegExp(`${name} printed no report \\(exit 1\\): bad configuration`),
    );
    assert.equal(result.stdout, 'counting failed\n');
  });
}
