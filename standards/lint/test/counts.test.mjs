// The counts collector must fail loudly when ast-grep cannot run its rules, never count them as zero.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const counts = join(fileURLToPath(new URL('..', import.meta.url)), 'counts.mjs');

/** A scratch repository whose node_modules/.bin/ast-grep is a stand-in with the given behaviour. */
function repoWithAstGrep(script) {
  const cwd = mkdtempSync(join(tmpdir(), 'ts-std-counts-'));
  const bin = join(cwd, 'node_modules', '.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'ast-grep'), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, 'ast-grep'), 0o755);
  return cwd;
}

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
